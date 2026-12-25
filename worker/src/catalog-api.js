// Endpoints HTTP del catálogo en R2 (ADR-0052). Lectura pública con ETag; escritura autenticada con AUTH_PASSWORD +
// candado optimista (if_match contra la versión actual + lock de 15 s) + snapshot pre-versión + append al historial.
//
// Rutas:
//   GET  /api/catalogo/latest           → el catálogo actual con ETag W/"v<version>" y Cache-Control: no-store.
//   POST /api/catalogo/edit             → aplica una acción declarativa (rename, move, delete, set_*, create_folder).
//   POST /api/buzon/publish             → añade al catálogo las canciones publicadas por el buzón.
//   POST /api/catalogo/rollback         → vuelve a una versión anterior (lee snapshots/by-version/v<N>.json).
//   GET  /api/catalogo/historial        → últimas N líneas de history/latest.jsonl (por defecto 100).
//   GET  /api/catalogo/snapshot/latest  → descarga del catálogo actual como backup (Content-Disposition).
//   GET  /api/catalogo/snapshot/v<N>    → descarga de una versión arbitraria (inmutable, cacheable 1 año).
//   GET  /api/catalogo/feed.atom        → feed Atom 1.0 con las últimas 50 ediciones (consumible desde Feedly, etc.).

import { isAuthorized } from './auth.js';
import { CATALOG_KEY, emptyCatalog, readCatalog, readVersion, writeCatalog } from './catalog.js';
import { ActionError, addBuzonSongs, applyAction } from './catalog-actions.js';
import { acquireLock, releaseLock } from './catalog-lock.js';
import { appendEvent, readLatest } from './history.js';
import { ensureDailySnapshot, ensureVersionSnapshot, readVersionSnapshot, VERSION_SNAPSHOT_PREFIX } from './snapshots.js';

const jsonResponse = (status, payload, extraHeaders = {}) => new Response(JSON.stringify(payload), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
});

function catalogBucketMissing() {
  return jsonResponse(500, { ok: false, error: 'El catálogo no está configurado en el servidor (falta PUBLIC_BUCKET).' });
}

function catalogNotMigrated() {
  return jsonResponse(503, { ok: false, error: 'El catálogo aún no se ha migrado a R2.' });
}

async function parseJsonBody(request) {
  const text = await request.text();
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new ActionError(400, 'El cuerpo debe ser JSON válido.'); }
}

function actorOf(request) {
  const header = request.headers.get('x-actor');
  if (typeof header === 'string' && header.trim()) return header.trim().slice(0, 64);
  const agent = request.headers.get('user-agent') ?? '';
  return (agent.split(/\s+/)[0] ?? 'anon').slice(0, 64) || 'anon';
}

/** GET /api/catalogo/latest */
export async function handleCatalogLatest(request, env) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse(405, { ok: false, error: 'Solo se admite GET.' });
  }
  if (!env?.PUBLIC_BUCKET) return catalogBucketMissing();
  const catalog = await readCatalog(env.PUBLIC_BUCKET);
  if (!catalog) return catalogNotMigrated();
  const etag = `W/"v${catalog.version}"`;
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'no-store' } });
  }
  const body = request.method === 'HEAD' ? null : JSON.stringify(catalog);
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ETag: etag },
  });
}

/** GET /api/catalogo/public.json — lectura pública del catálogo con cache edge de 10 s. A diferencia de /latest,
 *  esta ruta NO expone ETag ni soporta If-None-Match: su contrato es «última versión conocida, pero puede ir hasta
 *  10 segundos por detrás». Pensada para integraciones externas (widgets, feeds secundarios) que quieran ahorrar
 *  invocaciones del Worker apoyándose en el edge cache de Cloudflare. La web y la APK siguen usando /latest. */
export async function handleCatalogPublic(request, env) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse(405, { ok: false, error: 'Solo se admite GET.' });
  }
  if (!env?.PUBLIC_BUCKET) return catalogBucketMissing();
  const catalog = await readCatalog(env.PUBLIC_BUCKET);
  if (!catalog) return catalogNotMigrated();
  const body = request.method === 'HEAD' ? null : JSON.stringify(catalog);
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      // 10 s de cache en el edge + el cliente: ganancias de CPU del Worker a cambio de hasta 10 s de latencia
      // en cambios. No pensado para la UI oficial (que exige ver sus propias ediciones al instante).
      'Cache-Control': 'public, max-age=10, must-revalidate',
    },
  });
}

/** Núcleo común: autoriza, coge lock, lee catálogo, delega al mutator y escribe. */
async function withLockedWrite(request, env, mutate) {
  if (!env?.PUBLIC_BUCKET) return catalogBucketMissing();
  if (!isAuthorized(request, env)) {
    return jsonResponse(401, { ok: false, error: 'Falta o no coincide X-Auth.' });
  }
  let body;
  try { body = await parseJsonBody(request); } catch (error) {
    return jsonResponse(error.status, { ok: false, error: error.message });
  }
  const current = (await readCatalog(env.PUBLIC_BUCKET)) ?? emptyCatalog();
  const expected = body.if_match;
  if (expected !== undefined && expected !== null && expected !== current.version) {
    return jsonResponse(412, { ok: false, error: `if_match no coincide (esperado ${expected}, actual ${current.version}).`, current_version: current.version });
  }
  const lock = await acquireLock(env.PUBLIC_BUCKET, actorOf(request));
  if (!lock.ok) {
    return jsonResponse(423, { ok: false, error: 'El catálogo lo está escribiendo otro ahora mismo; prueba en un momento.' }, {
      'Retry-After': String(Math.max(1, lock.retryAfter ?? 1)),
    });
  }
  try {
    // Releemos tras tomar el lock por si otro acabó justo antes.
    const latest = (await readCatalog(env.PUBLIC_BUCKET)) ?? emptyCatalog();
    if (expected !== undefined && expected !== null && expected !== latest.version) {
      return jsonResponse(412, { ok: false, error: `if_match no coincide (esperado ${expected}, actual ${latest.version}).`, current_version: latest.version });
    }
    let next;
    let event;
    try {
      // 2026-12-23: `await` para admitir mutators async (p. ej. `addBuzonSongs` consulta la base D1 de huellas
      // antes de aceptar una canción nueva, ADR-0048 ampliado). Los mutators sync siguen funcionando igual.
      const applied = await mutate(latest, body);
      next = applied.catalog;
      event = applied.event;
    } catch (error) {
      if (error instanceof ActionError) return jsonResponse(error.status, { ok: false, error: error.message });
      throw error;
    }
    const now = Date.now();
    await ensureVersionSnapshot(env.PUBLIC_BUCKET, latest);
    next.version = latest.version + 1;
    next.updated_at = new Date(now).toISOString();
    // Orden pensado para fallos a medias (ADR-0052, cierre de findings 2026-11-26):
    //  (1) appendEvent PRIMERO con el version_after de la escritura que vamos a hacer:
    //      si el isolate muere aquí, el historial deja una entrada "huérfana" (evento sin writeCatalog hecho)
    //      — detectable con verificación de salud al comparar último evento con catalog.version.
    //  (2) writeCatalog: materializa la versión nueva.
    //  (3) ensureVersionSnapshot(next): garantiza que la versión nueva tenga snapshot propia (sin esto, rollback
    //      a next.version solo existiría tras la SIGUIENTE edición — hueco de O(1) de rollback).
    //  (4) ensureDailySnapshot(next) con la foto más reciente del día.
    // Mal menor elegido: historial con transición registrada pero catálogo rezagado (recuperable al reaplicar),
    // frente al orden antiguo (writeCatalog primero + appendEvent después) que podía dejar versiones sin registro.
    const snapshotKeyDaily = await ensureDailySnapshot(env.PUBLIC_BUCKET, next, { now });
    const { event: stored } = await appendEvent(env.PUBLIC_BUCKET, {
      ...event,
      by: actorOf(request),
      version_before: latest.version,
      version_after: next.version,
      ...(snapshotKeyDaily ? { daily_snapshot: snapshotKeyDaily } : {}),
    }, { now });
    await writeCatalog(env.PUBLIC_BUCKET, next);
    await ensureVersionSnapshot(env.PUBLIC_BUCKET, next);
    return jsonResponse(200, { ok: true, version: next.version, event: stored }, { ETag: `W/"v${next.version}"` });
  } finally {
    await releaseLock(env.PUBLIC_BUCKET, lock.token);
  }
}

/** POST /api/catalogo/edit */
export async function handleCatalogEdit(request, env) {
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'Solo se admite POST.' });
  return withLockedWrite(request, env, (catalog, body) => {
    if (typeof body?.action !== 'string') throw new ActionError(400, 'Falta "action".');
    return applyAction(catalog, body.action, body.params ?? {});
  });
}

/** POST /api/buzon/publish
 *
 *  Historia del move privado→público (ADR-0052 ampliado 2026-12-25):
 *  - Original: la APK subía al PRIVADO (entrada/<uuid>/) por /api/subir o presigned, llamaba aquí para publicar al
 *    catálogo, y NADIE movía el audio al público. El catálogo apuntaba a `audio/<id>.opus` → 404 al reproducir.
 *  - Fix d6a1587 (24-dic): tras publish, iterar TODO el bucket privado, sha256 de cada fichero, matchear y mover.
 *    Problema: con 30+ huérfanas acumuladas (~100 MB) agotaba el CPU del Worker y las 8 subidas APK del 25-dic
 *    por la mañana quedaron con /audio/ 404 aunque el "fix" estaba presente.
 *  - Fix 189c5ab (25-dic): filtro por size antes del sha256. Mitigó pero sigue escaneando la lista completa.
 *  - Fix ACTUAL (25-dic p.m.): dos caminos, elegidos por canción:
 *      1) EXPLÍCITO: si la canción trae `upload_id`, `moveExplicitUploads` va DIRECTO a `entrada/<upload_id>/`,
 *         verifica sha256 y mueve. 1 LIST pequeña + 1 GET + 1 hash + 1 PUT + 1 DELETE por canción. O(1).
 *      2) FALLBACK: para canciones sin `upload_id` (clientes viejos o importación backend), se usa el barrido
 *         size-filter de `matchAndMoveOrphanedUploads`. También recoge huérfanas antiguas si coinciden.
 *
 *  El move va FUERA de withLockedWrite (el lock es solo para el catálogo). */
export async function handleBuzonPublish(request, env) {
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'Solo se admite POST.' });
  // CRÍTICO: clonamos el request ANTES de que withLockedWrite consuma su stream (parseJsonBody lo lee entero).
  // Si clonamos después, request.clone().json() devuelve null y el move privado→público queda inerte — ese era
  // el bug real por el que ni d6a1587 (24-dic) ni 189c5ab (25-dic) funcionaban en producción pese a estar
  // "desplegados". Observado el 25-dic p.m. con wrangler tail: cpuTime=40ms (se saltaba todo el bloque).
  const requestBodyClone = request.clone();
  const response = await withLockedWrite(request, env, (catalog, body) =>
    addBuzonSongs(catalog, body?.songs, { db: env?.RECOGNIZE_DB }));
  if (response.status === 200 && env?.PRIVATE_BUCKET && env?.PUBLIC_BUCKET) {
    let payload;
    try { payload = await response.clone().json(); } catch { payload = null; }
    const added = payload?.event?.added ?? [];
    let body;
    try { body = await requestBodyClone.json(); } catch { body = null; }
    const songsIn = Array.isArray(body?.songs) ? body.songs : [];

    // 1) Explícito: canciones que traen `upload_id` (y opcionalmente `r2_key`). Mapeo directo al fichero.
    //    Camino preferido para clientes modernos: no escanea nada, usa `get` strongly-consistent.
    const explicit = [];
    // 2) Fallback: resto de canciones, sin uploadId. Barrido size+sha contra el bucket privado.
    const bySha = {};
    const sizesWanted = new Set();

    for (let i = 0; i < Math.min(added.length, songsIn.length); i += 1) {
      const song = songsIn[i];
      const songId = added[i].id;
      const sha = typeof song?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(song.sha256) ? song.sha256 : null;
      const upId = typeof song?.upload_id === 'string' && song.upload_id ? song.upload_id : null;
      // r2_key es la key completa (entrada/<uuid>/<filename>). Si viene, va al GET directo (R2 strongly-consistent).
      // Si no, moveExplicitUploads cae a list(), que en R2 es eventually consistent y puede fallar justo tras un PUT.
      const r2Key = typeof song?.r2_key === 'string' && song.r2_key.startsWith('entrada/') ? song.r2_key : null;
      if (upId && sha) {
        explicit.push({ songId, uploadId: upId, expectedSha: sha, r2Key });
        continue;  // explícito gana: no entra al fallback
      }
      if (sha) bySha[sha] = songId;
      const size = song?.size_bytes;
      if (Number.isInteger(size) && size > 0) sizesWanted.add(size);
    }

    // ADR-0058 (2026-12-25): el move EXPLÍCITO (con upload_id) es O(1) y rápido (<2 s), así que va
    // SÍNCRONO antes de devolver la respuesta: el cliente ve 200 solo cuando el audio ya está en
    // /audio/<id>.opus. Si el isolate se reciclara en waitUntil (causa raíz #2 del ADR-0058), el
    // reconciliador periódico lo rescataría en &lt;5 min, pero preferimos no llegar ahí: el flujo
    // moderno no debería dejar huérfanos NUNCA.
    // El fallback por sha256 masivo (bySha) sigue en waitUntil porque puede escanear decenas de
    // objetos y agotar el CPU del isolate si lo bloquea la respuesta. Si falla, el reconciliador
    // también lo recoge.
    if (explicit.length > 0) {
      try { await moveExplicitUploads(env, explicit); }
      catch (error) { console.error('move-explicit (sync):', error?.message ?? error); }
    }
    if (Object.keys(bySha).length > 0) {
      const fallback = matchAndMoveOrphanedUploads(env, bySha, sizesWanted);
      if (typeof env?.ctx?.waitUntil === 'function') env.ctx.waitUntil(fallback);
      else await fallback;
    }
  }
  return response;
}

/** Camino explícito (clientes modernos): para cada {songId, uploadId, expectedSha}, lista entrada/<uploadId>/
 *  (típicamente 1-2 objetos), encuentra el fichero de audio, verifica sha256==expectedSha y mueve a
 *  audio/<songId>.opus. Coste por canción: 1 LIST pequeña + 1 GET + 1 hash + 1 PUT + 1 DELETE.
 *  No escanea el bucket entero. Si el sha256 no coincide, NO mueve (protección: nunca asociamos fichero
 *  incorrecto a un songId por accidente, aunque el cliente mienta sobre uploadId). */
async function moveExplicitUploads(env, items) {
  const sha256Hex = async (bytes) => {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  };
  let ok = 0, mismatch = 0, missing = 0;
  for (const { songId, uploadId, expectedSha, r2Key } of items) {
    try {
      // Preferencia 1: r2_key explícito del cliente → `get` directo (R2 es strongly-consistent para
      //   get/head del mismo objeto tras un put).
      // Preferencia 2: `list({prefix: entrada/<uploadId>/})` → eventually consistent, puede devolver
      //   lista vacía si el PUT fue hace segundos. Lo usamos solo si el cliente no mandó r2_key.
      let targetKey = r2Key;
      let listingObjects = null;
      if (!targetKey) {
        const listing = await env.PRIVATE_BUCKET.list({ prefix: `entrada/${uploadId}/`, limit: 20 });
        listingObjects = listing.objects;
        const target = listingObjects.find((o) => {
          const tail = o.key.split('/').pop() ?? '';
          return tail && tail !== 'manifiesto.json' && tail !== 'combined.opus' && !/^\d+\.part$/.test(tail);
        });
        if (!target) { missing += 1; console.warn(`move-explicit ${uploadId}: no hay fichero de audio.`); continue; }
        targetKey = target.key;
      }
      // Fix 2026-12-25: tras un multipart presigned complete, R2 puede tardar unos cientos de ms en que `get`
      // devuelva el objeto compuesto (aunque es strongly-consistent para get-after-put simple). Reintentamos
      // 3 veces con 500/1000/2000 ms antes de rendirnos — el reconciler periódico ya rescata lo que caiga
      // aquí, pero eso añade hasta 5 min de lag entre publicar canción y audio disponible, y el user ve 404
      // + cooldown de 6 h en la APK. Con los reintentos la ventana baja a <4 s en el 99% de los casos.
      let object = await env.PRIVATE_BUCKET.get(targetKey);
      if (!object) {
        for (const delayMs of [500, 1000, 2000]) {
          await new Promise((r) => setTimeout(r, delayMs));
          object = await env.PRIVATE_BUCKET.get(targetKey);
          if (object) { console.log(`move-explicit ${uploadId}: get rescatado tras ${delayMs}ms`); break; }
        }
      }
      if (!object) { missing += 1; console.warn(`move-explicit ${uploadId}: get ${targetKey} vacío tras 3 reintentos (fallback al reconciler).`); continue; }
      const bytes = await object.arrayBuffer();
      const sha = await sha256Hex(bytes);
      if (sha !== expectedSha) {
        mismatch += 1;
        console.warn(`move-explicit ${uploadId}→${songId}: sha mismatch (${sha.slice(0, 12)}… vs ${expectedSha.slice(0, 12)}…); NO se mueve.`);
        continue;
      }
      // Solo PUT si no existe (preserva rescates manuales previos).
      const existing = await env.PUBLIC_BUCKET.head(`audio/${songId}.opus`);
      if (!existing) {
        await env.PUBLIC_BUCKET.put(`audio/${songId}.opus`, bytes, {
          httpMetadata: { contentType: 'audio/ogg' },
        });
      }
      // Limpia el prefijo privado. Si venía r2Key del cliente, list ahora puede estar al día y nos trae
      // también manifiestos/partes residuales; si no, usamos lo que listamos antes.
      if (!listingObjects) {
        const cleanup = await env.PRIVATE_BUCKET.list({ prefix: `entrada/${uploadId}/`, limit: 20 });
        listingObjects = cleanup.objects;
      }
      await Promise.all(listingObjects.map((o) => env.PRIVATE_BUCKET.delete(o.key)));
      ok += 1;
    } catch (e) {
      console.warn(`move-explicit ${uploadId}:`, e?.message ?? e);
    }
  }
  if (items.length > 0) console.log(`move-explicit: ${ok}/${items.length} ok, ${mismatch} mismatch, ${missing} missing`);
}

/** Busca en `entrada/<uuid>/` del privado los ficheros cuyo sha256 coincida con un song_id recién publicado y
 *  los mueve a `audio/<song_id>.opus` del público. Robusto: no requiere upload_id del cliente. Si el fichero ya
 *  existe en el público (p. ej. el rescate manual lo hizo antes), no sobrescribe — solo limpia el privado.
 *
 *  Fix 2026-12-25: filtramos por `obj.size ∈ sizesWanted` antes de leer el objeto. Sin el filtro, con 30+
 *  huérfanas acumuladas el loop leía ~100 MB y calculaba sha256 de cada uno, reventando el budget de CPU del
 *  Worker; resultado: las 8 subidas APK del 25-dic por la mañana quedaron con catálogo OK pero audio 404.
 *  Con el filtro solo se procesan huérfanas cuyo tamaño es idéntico al del batch recién publicado (normalmente
 *  1-2 candidatas en vez de 30+). */
async function matchAndMoveOrphanedUploads(env, bySha, sizesWanted) {
  const sha256Hex = async (bytes) => {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  };
  try {
    let cursor; const scanned = new Map(); // uploadId → [objetos]
    do {
      const batch = await env.PRIVATE_BUCKET.list({ prefix: 'entrada/', cursor, limit: 1000 });
      for (const obj of batch.objects) {
        const parts = obj.key.split('/');
        if (parts.length < 3) continue;
        const uploadId = parts[1];
        const tail = parts[2];
        if (tail === 'manifiesto.json' || /^\d+\.part$/.test(tail) || tail === 'combined.opus') continue;
        // Filtro por tamaño: solo candidatas cuya `size` coincida con alguna del batch recién publicado.
        // Si el tamaño no coincide, es matemáticamente imposible que su sha256 matchee. Ahorra lectura+hash.
        if (sizesWanted && sizesWanted.size > 0 && Number.isInteger(obj.size) && !sizesWanted.has(obj.size)) continue;
        if (!scanned.has(uploadId)) scanned.set(uploadId, []);
        scanned.get(uploadId).push(obj);
      }
      cursor = batch.truncated ? batch.cursor : undefined;
    } while (cursor);
    for (const [uploadId, objs] of scanned) {
      for (const obj of objs) {
        try {
          const object = await env.PRIVATE_BUCKET.get(obj.key);
          if (!object) continue;
          const bytes = await object.arrayBuffer();
          const sha = await sha256Hex(bytes);
          const songId = bySha[sha];
          if (!songId) continue;
          // Solo PUT si no existe ya (preserva rescates manuales previos).
          const existing = await env.PUBLIC_BUCKET.head(`audio/${songId}.opus`);
          if (!existing) {
            await env.PUBLIC_BUCKET.put(`audio/${songId}.opus`, bytes, {
              httpMetadata: { contentType: 'audio/ogg' },
            });
          }
          // Limpia el prefijo privado tras move/match OK.
          const toDelete = await env.PRIVATE_BUCKET.list({ prefix: `entrada/${uploadId}/`, limit: 20 });
          await Promise.all(toDelete.objects.map((o) => env.PRIVATE_BUCKET.delete(o.key)));
          delete bySha[sha];
          break;
        } catch (e) {
          console.warn(`match-sha256 ${uploadId}/${obj.key}:`, e?.message ?? e);
        }
      }
      if (Object.keys(bySha).length === 0) break;
    }
  } catch (error) {
    console.error('matchAndMoveOrphanedUploads:', error?.message ?? error);
  }
}

/** POST /api/catalogo/rollback */
export async function handleCatalogRollback(request, env) {
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'Solo se admite POST.' });
  if (!env?.PUBLIC_BUCKET) return catalogBucketMissing();
  if (!isAuthorized(request, env)) return jsonResponse(401, { ok: false, error: 'Falta o no coincide X-Auth.' });
  let body;
  try { body = await parseJsonBody(request); } catch (error) {
    return jsonResponse(error.status, { ok: false, error: error.message });
  }
  const toVersion = body?.to_version;
  if (!Number.isInteger(toVersion) || toVersion < 0) {
    return jsonResponse(400, { ok: false, error: 'rollback: falta to_version entero positivo.' });
  }
  const snapshot = await readVersionSnapshot(env.PUBLIC_BUCKET, toVersion);
  if (!snapshot) return jsonResponse(404, { ok: false, error: `No hay snapshot para la versión ${toVersion}.` });
  const lock = await acquireLock(env.PUBLIC_BUCKET, actorOf(request));
  if (!lock.ok) {
    return jsonResponse(423, { ok: false, error: 'El catálogo lo está escribiendo otro ahora mismo; prueba en un momento.' }, {
      'Retry-After': String(Math.max(1, lock.retryAfter ?? 1)),
    });
  }
  try {
    const latest = (await readCatalog(env.PUBLIC_BUCKET)) ?? emptyCatalog();
    if (toVersion === latest.version) return jsonResponse(200, { ok: true, version: latest.version, already_there: true });
    await ensureVersionSnapshot(env.PUBLIC_BUCKET, latest);
    const now = Date.now();
    const restored = {
      ...snapshot,
      version: latest.version + 1,
      updated_at: new Date(now).toISOString(),
    };
    // Mismo orden que withLockedWrite (ADR-0052): appendEvent → writeCatalog → ensureVersionSnapshot(next).
    const snapshotKey = await ensureDailySnapshot(env.PUBLIC_BUCKET, restored, { now });
    const { event } = await appendEvent(env.PUBLIC_BUCKET, {
      kind: 'rollback',
      to_version: toVersion,
      by: actorOf(request),
      version_before: latest.version,
      version_after: restored.version,
      ...(snapshotKey ? { daily_snapshot: snapshotKey } : {}),
    }, { now });
    await writeCatalog(env.PUBLIC_BUCKET, restored);
    await ensureVersionSnapshot(env.PUBLIC_BUCKET, restored);
    return jsonResponse(200, { ok: true, version: restored.version, event }, { ETag: `W/"v${restored.version}"` });
  } finally {
    await releaseLock(env.PUBLIC_BUCKET, lock.token);
  }
}

/** GET /api/catalogo/historial?limit=100 */
export async function handleCatalogHistorial(request, env) {
  if (request.method !== 'GET') return jsonResponse(405, { ok: false, error: 'Solo se admite GET.' });
  if (!env?.PUBLIC_BUCKET) return catalogBucketMissing();
  const url = new URL(request.url);
  const limitRaw = Number(url.searchParams.get('limit') ?? 100);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.floor(limitRaw)), 1000) : 100;
  const events = await readLatest(env.PUBLIC_BUCKET, limit);
  return jsonResponse(200, { ok: true, events, limit });
}

/** GET /api/catalogo/snapshot/latest — descarga el catálogo actual como adjunto (backup). */
export async function handleSnapshotLatest(request, env) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse(405, { ok: false, error: 'Solo se admite GET.' });
  }
  if (!env?.PUBLIC_BUCKET) return catalogBucketMissing();
  const current = await readCatalog(env.PUBLIC_BUCKET);
  if (!current) return jsonResponse(404, { ok: false, error: 'No hay catálogo todavía.' });
  // Preferimos la snapshot by-version si existe (idéntica al catálogo actual pero fijada por versión); si no, servimos
  // el catálogo vivo. En producción la snapshot debería existir siempre tras withLockedWrite.
  const snapshot = await readVersionSnapshot(env.PUBLIC_BUCKET, current.version);
  const body = JSON.stringify(snapshot ?? current);
  const filename = `reminiscencia-catalogo-v${current.version}.json`;
  return new Response(request.method === 'HEAD' ? null : body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      // Idempotente por versión; si cambia la versión cambia el nombre, así que 24h con revalidación es seguro.
      'Cache-Control': 'public, max-age=86400, must-revalidate',
      ETag: `W/"v${current.version}"`,
    },
  });
}

/** GET /api/catalogo/snapshot/v<N> — descarga una versión arbitraria del catálogo (inmutable). */
export async function handleSnapshotByVersion(path, request, env) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse(405, { ok: false, error: 'Solo se admite GET.' });
  }
  if (!env?.PUBLIC_BUCKET) return catalogBucketMissing();
  const match = /^\/api\/catalogo\/snapshot\/v(\d+)$/.exec(path);
  if (!match) return jsonResponse(400, { ok: false, error: 'Ruta no válida: usa /api/catalogo/snapshot/v<N>.' });
  const version = Number(match[1]);
  const snapshot = await readVersionSnapshot(env.PUBLIC_BUCKET, version);
  if (!snapshot) return jsonResponse(404, { ok: false, error: `No hay snapshot para la versión ${version}.` });
  const body = JSON.stringify(snapshot);
  const filename = `reminiscencia-catalogo-v${version}.json`;
  return new Response(request.method === 'HEAD' ? null : body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      // Una versión concreta nunca cambia (clave distinta por N): cacheable para siempre.
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: `"v${version}"`,
    },
  });
}

/** Escapa cuatro caracteres XML sensibles. Suficiente para texto en <title>, <content> y <author>. */
function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Devuelve un título humano corto para un evento del historial. */
function titleForEvent(event) {
  const kind = event?.kind ?? 'cambio';
  switch (kind) {
    case 'rename_song': return `Canción renombrada: ${event.new_title ?? ''}`;
    case 'rename_folder': return `Álbum renombrado: ${event.new_name ?? ''}`;
    case 'move_song': return 'Canción movida de álbum';
    case 'move_folder': return 'Álbum movido';
    case 'set_cover': return 'Portada actualizada';
    case 'set_year': return 'Año actualizado';
    case 'set_artist': return 'Artista actualizado';
    case 'set_tags': return 'Etiquetas actualizadas';
    case 'set_song_fields': return 'Campos de canción actualizados';
    case 'set_track_index': return 'Orden de pista actualizado';
    case 'reorder_folder': return 'Álbum reordenado';
    case 'delete_song': return 'Canción eliminada';
    case 'delete_folder': return 'Álbum eliminado';
    case 'unpublish_song': return 'Canción despublicada';
    case 'create_folder': return `Álbum creado: ${event.name ?? ''}`;
    case 'migration_initial': return `Migración inicial · ${event.songs_count ?? '?'} canciones`;
    case 'resync_clean':
    case 'resync_from_main': return `Resync a ${event.songs_count ?? '?'} canciones`;
    case 'rollback': return `Rollback a la versión ${event.to_version ?? '?'}`;
    case 'buzon_publish': return `Buzón: ${event.count ?? 'canciones'} publicadas`;
    default: return `Cambio: ${kind}`;
  }
}

/** Convierte un evento en HTML para el <content> del feed. */
function contentForEvent(event) {
  const rows = Object.entries(event)
    .filter(([k]) => !['raw'].includes(k))
    .map(([k, v]) => `<tr><th>${escapeXml(k)}</th><td>${escapeXml(typeof v === 'object' ? JSON.stringify(v) : v)}</td></tr>`)
    .join('');
  return `<table>${rows}</table>`;
}

/** GET /api/catalogo/feed.atom — feed Atom 1.0 con las últimas 50 ediciones del catálogo. */
export async function handleFeedAtom(request, env) {
  if (request.method !== 'GET') return jsonResponse(405, { ok: false, error: 'Solo se admite GET.' });
  if (!env?.PUBLIC_BUCKET) return catalogBucketMissing();
  const events = await readLatest(env.PUBLIC_BUCKET, 50);
  const feedUpdated = events[0]?.at ?? new Date().toISOString();
  const selfUrl = 'https://reminiscencia.cometia.es/api/catalogo/feed.atom';
  const siteUrl = 'https://reminiscencia.cometia.es/';
  const entries = events.map((event) => {
    const id = event.id ?? event.at ?? String(Math.random());
    const title = titleForEvent(event);
    const updated = event.at ?? feedUpdated;
    const author = event.by ?? 'anon';
    const content = contentForEvent(event);
    return `  <entry>
    <id>urn:ulid:${escapeXml(id)}</id>
    <title>${escapeXml(title)}</title>
    <updated>${escapeXml(updated)}</updated>
    <author><name>${escapeXml(author)}</name></author>
    <content type="html">${escapeXml(content)}</content>
  </entry>`;
  }).join('\n');
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${selfUrl}</id>
  <title>Reminiscencia · Cambios en el catálogo</title>
  <updated>${escapeXml(feedUpdated)}</updated>
  <link rel="self" href="${selfUrl}"/>
  <link href="${siteUrl}"/>
${entries}
</feed>
`;
  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/atom+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    },
  });
}

/** GET /api/catalogo/wait?if_version=<N>&timeout=<s> — long-poll barato para tiempo real sin FCM/Queues.
 *
 * Contrato:
 *  - current.version > N → 200 con el catálogo nuevo (JSON completo).
 *  - current.version === N → espera hasta `timeout` segundos (cap 30) sondeando VERSION.txt cada 1 s. Si cambia, 200
 *    con el catálogo nuevo. Si no, 204 No Content.
 *  - N > current.version (p.ej. tras rollback) → 200 con el catálogo actual tal cual.
 *
 * No requiere auth. El sondeo a VERSION.txt es de 6 bytes y lo cachea el edge: coste efectivamente 0.
 * Si el cliente aborta la conexión, el bucle se para por `signal.aborted` para no consumir CPU.
 */
const WAIT_MAX_TIMEOUT_S = 30;
const WAIT_DEFAULT_TIMEOUT_S = 25;
const WAIT_POLL_INTERVAL_MS = 1000;

export async function handleCatalogWait(request, env) {
  if (request.method !== 'GET') return jsonResponse(405, { ok: false, error: 'Solo se admite GET.' });
  if (!env?.PUBLIC_BUCKET) return catalogBucketMissing();
  const url = new URL(request.url);
  const ifVersionRaw = Number(url.searchParams.get('if_version') ?? 0);
  const ifVersion = Number.isFinite(ifVersionRaw) ? Math.max(0, Math.floor(ifVersionRaw)) : 0;
  const timeoutRaw = Number(url.searchParams.get('timeout') ?? WAIT_DEFAULT_TIMEOUT_S);
  const timeoutS = Number.isFinite(timeoutRaw)
    ? Math.min(WAIT_MAX_TIMEOUT_S, Math.max(0, timeoutRaw))
    : WAIT_DEFAULT_TIMEOUT_S;
  const signal = request.signal;
  const deadline = Date.now() + timeoutS * 1000;

  // Helper: lee la versión actual barata (VERSION.txt, 6 bytes). Si no existe (migración vieja o mock de tests que
  // no la sembró), cae a leer catalog.json y usa su campo `version`. Null = catálogo no migrado.
  const currentVersion = async () => {
    const quick = await readVersion(env.PUBLIC_BUCKET);
    if (quick !== null) return quick;
    const fallback = await readCatalog(env.PUBLIC_BUCKET);
    return fallback ? fallback.version : null;
  };

  // Sondeo inicial: si ya cambió (o si el cliente viene de una versión mayor y queremos devolverle el estado actual).
  const first = await currentVersion();
  if (first === null) return catalogNotMigrated();
  if (first !== ifVersion) {
    const catalog = await readCatalog(env.PUBLIC_BUCKET);
    if (!catalog) return catalogNotMigrated();
    const etag = `W/"v${catalog.version}"`;
    return new Response(JSON.stringify(catalog), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ETag: etag,
      },
    });
  }

  // Long-poll: esperar cambios o abort. Si timeout=0 pedido explícitamente, 204 directo.
  while (!signal?.aborted && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_INTERVAL_MS));
    if (signal?.aborted) break;
    const now = await currentVersion();
    if (now !== null && now !== ifVersion) {
      const catalog = await readCatalog(env.PUBLIC_BUCKET);
      if (!catalog) return catalogNotMigrated();
      const etag = `W/"v${catalog.version}"`;
      return new Response(JSON.stringify(catalog), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ETag: etag,
        },
      });
    }
  }

  // Sin cambios durante la ventana (o el cliente abortó).
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

/** GET /api/catalogo/playlist-info?id=<playlist_id> — memoria entre importaciones (2026-12-23).
 *  Devuelve `{known_video_ids, last_imported_at, first_imported_at, songs_count, name}` para que el cliente
 *  pueda enseñar "importaste esta playlist el DD-MMM; han añadido N vídeos nuevos desde entonces" antes de
 *  convertir. `known_video_ids` se obtiene mirando las canciones del catálogo cuyo `folder_id === id`; no se
 *  escanea todo (filtro por folder). Sin entrada previa en imported_playlists, las fechas quedan null pero los
 *  known_video_ids se devuelven igual (un usuario puede haber importado hace meses sin que estuviera el campo).
 */
export async function handleCatalogPlaylistInfo(request, env) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse(405, { ok: false, error: 'Solo se admite GET.' });
  }
  if (!env?.PUBLIC_BUCKET) return catalogBucketMissing();
  const url = new URL(request.url);
  const playlistId = (url.searchParams.get('id') ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(playlistId)) {
    return jsonResponse(400, { ok: false, error: 'Falta "id" o no tiene forma de playlist ID.' });
  }
  const catalog = await readCatalog(env.PUBLIC_BUCKET);
  if (!catalog) return catalogNotMigrated();
  const knownVideoIds = [];
  for (const song of catalog.songs) {
    if (song?.folder_id !== playlistId) continue;
    const vid = song.youtube_video_id;
    if (typeof vid === 'string' && vid) knownVideoIds.push(vid);
  }
  const entry = Array.isArray(catalog.imported_playlists)
    ? catalog.imported_playlists.find((p) => p?.playlist_id === playlistId)
    : null;
  return jsonResponse(200, {
    ok: true,
    playlist_id: playlistId,
    known_video_ids: knownVideoIds,
    first_imported_at: entry?.first_imported_at ?? null,
    last_imported_at: entry?.last_imported_at ?? null,
    songs_count: Number.isInteger(entry?.songs_count) ? entry.songs_count : knownVideoIds.length,
    name: entry?.name ?? null,
  });
}

/** Devuelve true si la ruta es una de las nuevas del catálogo (para router). */
export function isCatalogRoute(path) {
  return path === '/api/catalogo/latest'
    || path === '/api/catalogo/public.json'
    || path === '/api/catalogo/wait'
    || path === '/api/catalogo/edit'
    || path === '/api/catalogo/rollback'
    || path === '/api/catalogo/historial'
    || path === '/api/catalogo/playlist-info'
    || path === '/api/buzon/publish'
    || path === '/api/catalogo/snapshot/latest'
    || path === '/api/catalogo/feed.atom'
    || /^\/api\/catalogo\/snapshot\/v\d+$/.test(path);
}

/** Despacha una ruta del catálogo al handler correspondiente. */
export async function handleCatalogRoute(path, request, env) {
  switch (path) {
    case '/api/catalogo/latest': return handleCatalogLatest(request, env);
    case '/api/catalogo/public.json': return handleCatalogPublic(request, env);
    case '/api/catalogo/wait': return handleCatalogWait(request, env);
    case '/api/catalogo/edit': return handleCatalogEdit(request, env);
    case '/api/catalogo/rollback': return handleCatalogRollback(request, env);
    case '/api/catalogo/historial': return handleCatalogHistorial(request, env);
    case '/api/catalogo/playlist-info': return handleCatalogPlaylistInfo(request, env);
    case '/api/buzon/publish': return handleBuzonPublish(request, env);
    case '/api/catalogo/snapshot/latest': return handleSnapshotLatest(request, env);
    case '/api/catalogo/feed.atom': return handleFeedAtom(request, env);
    default:
      if (/^\/api\/catalogo\/snapshot\/v\d+$/.test(path)) return handleSnapshotByVersion(path, request, env);
      return jsonResponse(404, { ok: false, error: 'No existe.' });
  }
}

export { CATALOG_KEY, VERSION_SNAPSHOT_PREFIX };

// Exportados solo para pruebas (no se usan desde el Worker en producción).
export const _testing = { moveExplicitUploads, matchAndMoveOrphanedUploads };
