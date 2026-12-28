// Endpoints HTTP del catálogo en R2 (ADR-0052). Lectura pública con ETag; escritura autenticada con AUTH_PASSWORD +
// candado optimista (if_match contra la versión actual + lock de 15 s) + snapshot pre-versión + append al historial.
//
// Rutas:
//   GET  /api/catalogo/latest           → el catálogo actual con ETag W/"v<version>" y Cache-Control: no-store. Como en
//                                         public.json y wait, sin las canciones ocultas (ADR-0061).
//   POST /api/catalogo/edit             → aplica una acción declarativa (rename, move, delete, set_*, create_folder).
//   POST /api/buzon/publish             → deja el audio en su sitio y añade las canciones al catálogo (ADR-0059).
//   POST /api/catalogo/rollback         → vuelve a una versión anterior (lee snapshots/by-version/v<N>.json).
//   GET  /api/catalogo/historial        → últimas N líneas de history/latest.jsonl (por defecto 100).
//   GET  /api/catalogo/snapshot/latest  → descarga del catálogo actual como backup (Content-Disposition).
//   GET  /api/catalogo/snapshot/v<N>    → descarga de una versión arbitraria (inmutable, cacheable 1 año).
//   GET  /api/catalogo/feed.atom        → feed Atom 1.0 con las últimas 50 ediciones (consumible desde Feedly, etc.).

import { isAuthorized } from './auth.js';
import { CATALOG_KEY, emptyCatalog, readCatalog, readVersion, visibleCatalog, writeCatalog } from './catalog.js';
import { ActionError, addBuzonSongs, applyAction } from './catalog-actions.js';
import { audioMissing, checkIfMatch, commitCatalog, currentCatalog, newlyPublicWithoutAudio } from './catalog-commit.js';
import { acquireLock, releaseLock } from './catalog-lock.js';
import { appendEvent, readLatest } from './history.js';
import { findSongByFingerprint } from './recognize-lookup.js';
import { ensureDailySnapshot, ensureVersionSnapshot, readVersionSnapshot, VERSION_SNAPSHOT_PREFIX } from './snapshots.js';
import { audioKey, copiesOf, isSha256, listUploads, markRejected, removeUpload, stageAudio } from './upload-audio.js';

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
  const body = request.method === 'HEAD' ? null : JSON.stringify(visibleCatalog(catalog));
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
  const body = request.method === 'HEAD' ? null : JSON.stringify(visibleCatalog(catalog));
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

/** Respuesta de un ActionError: su código, su mensaje y lo que lleve en `extra` y `headers`. */
const errorResponse = (error) => jsonResponse(error.status, { ok: false, error: error.message, ...error.extra }, error.headers);

/** Entrada de una escritura: comprueba el binding y X-Auth y lee el JSON. Devuelve { body } o { response } si no pasa. */
async function readWriteRequest(request, env) {
  if (!env?.PUBLIC_BUCKET) return { response: catalogBucketMissing() };
  if (!isAuthorized(request, env)) return { response: jsonResponse(401, { ok: false, error: 'Falta o no coincide X-Auth.' }) };
  try {
    return { body: await parseJsonBody(request) };
  } catch (error) {
    return { response: errorResponse(error) };
  }
}

/** Autoriza, lee la petición y aplica `mutate(catálogo, cuerpo)` con commitCatalog. */
async function withLockedWrite(request, env, mutate) {
  const { body, response } = await readWriteRequest(request, env);
  if (response) return response;
  try {
    // Antes de tomar el candado, para no molestar a quien esté escribiendo con una petición que ya va atrasada.
    checkIfMatch(body.if_match, (await currentCatalog(env.PUBLIC_BUCKET)).version);
    const { version, event } = await commitCatalog(env, {
      actor: actorOf(request),
      ifMatch: body.if_match,
      mutate: (catalog) => mutate(catalog, body),
    });
    return jsonResponse(200, { ok: true, version, event }, { ETag: `W/"v${version}"` });
  } catch (error) {
    if (error instanceof ActionError) return errorResponse(error);
    throw error;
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

/** Lo que se espera por el candado del catálogo al publicar: la APK corta a los 15 s y copiar el audio lleva 1-2 s. */
const PUBLISH_LOCK_WAIT_MS = 5000;

/**
 * POST /api/buzon/publish — publica canciones ya subidas al bucket privado (ADR-0059).
 *
 * Orden: (1) plan sobre el catálogo actual (repetidas, id de cada una); (2) copia del audio a `audio/<id>.opus`, con la
 * suma comprobada por R2; (3) escritura del catálogo, que se niega si falta algún audio; (4) limpieza del privado. Un 200
 * significa que la canción está Y suena. Si el audio no aparece, 424 «audio_missing» y el catálogo no se toca: antes se
 * publicaba igual y la canción daba 404 hasta que pasaba el reconciliador (ADR-0057 y ADR-0058).
 *
 * Respuestas: 200 { version, event, songs: [{ id, title, artist, status }] }, una por canción y en su orden; 409
 * { code: 'duplicate', existing }; 412, 423 y 503 se pueden repetir tal cual; 424 pide volver a subir el fichero.
 */
export async function handleBuzonPublish(request, env, { ctx } = {}) {
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'Solo se admite POST.' });
  const { body, response } = await readWriteRequest(request, env);
  if (response) return response;
  const songs = Array.isArray(body?.songs) ? body.songs : [];
  // Lo que no hace falta para responder (borrar del privado) va después de la respuesta; si se pierde, lo recoge el
  // reconciliador.
  const later = async (work) => {
    const safe = work.catch((error) => console.warn('publish: limpieza', error?.message ?? error));
    if (ctx?.waitUntil) ctx.waitUntil(safe); else await safe;
  };
  try {
    const { version, event, placements, staged } = await publishSongs(request, env, body, songs);
    await later(Promise.all(staged.map((found) => found?.upload && removeUpload(env.PRIVATE_BUCKET, found.upload))));
    return jsonResponse(200, { ok: true, version, event, songs: placements }, { ETag: `W/"v${version}"` });
  } catch (error) {
    if (!(error instanceof ActionError)) {
      // R2 o D1 han fallado a medias. Repetir la petición es seguro (publicar es repetible), así que se dice eso.
      console.error('publish:', error?.stack ?? error);
      return errorResponse(new ActionError(503, 'El servidor no ha podido guardar la canción; prueba en un momento.', { code: 'storage_unavailable' }, { 'Retry-After': '2' }));
    }
    if (error.extra?.code === 'duplicate' && songs.length === 1) {
      await settleDuplicate(env, songs[0], error.extra).catch((failure) => console.warn('publish: repetida', failure?.message ?? failure));
    }
    return errorResponse(error);
  }
}

async function publishSongs(request, env, body, songs) {
  // La consulta de huellas (hasta 20 lecturas de D1) se hace una vez, aunque el plan se repita con el candado puesto.
  let fingerprint;
  const options = { db: env.RECOGNIZE_DB, lookup: (query) => (fingerprint ??= findSongByFingerprint(query)) };
  for (let attempt = 1; ; attempt += 1) {
    const current = await currentCatalog(env.PUBLIC_BUCKET);
    if (attempt === 1) checkIfMatch(body.if_match, current.version);
    const plan = await planPublish(env, current, songs, options);
    const staged = await stagePlan(env, plan, songs);
    const missing = plan.placements.filter((_, index) => staged[index] === null);
    // Puede que en este rato la haya publicado otro (el reconciliador, o la misma petición repetida): se mira de nuevo.
    if (missing.length > 0 && attempt === 1) continue;
    if (missing.length > 0) throw audioMissing(missing);
    if (plan.unchanged) {
      const added = plan.placements.map(({ id, title }) => ({ id, title }));
      return { version: current.version, event: { ...plan.event, added, already_there: true }, placements: plan.placements, staged };
    }
    try {
      // Con el candado puesto se vuelve a planificar sobre el catálogo que haya: no se comprueba if_match otra vez, porque
      // añadir canciones vale sobre cualquier versión.
      const { version, event, placements } = await commitCatalog(env, {
        actor: actorOf(request),
        lockWaitMs: PUBLISH_LOCK_WAIT_MS,
        mutate: (latest) => addBuzonSongs(latest, songs, { ...options, ids: plan.placements.map((placement) => placement.id), adopted: plan.adopted }),
      });
      const sources = staged.map((found) => found.source).join(',');
      console.log(`publish: ${placements.map((placement) => `${placement.id}:${placement.status}`).join(' ')} audio=${sources} v${version}`);
      return { version, event, placements, staged };
    } catch (error) {
      if (attempt === 1 && error instanceof ActionError && error.extra?.code === 'audio_missing') continue;
      throw error;
    }
  }
}

/** Plan de publicación: addBuzonSongs + qué canciones retiradas vuelven con el audio que llega, por no tener ya el suyo. */
async function planPublish(env, catalog, songs, options) {
  const plan = await addBuzonSongs(catalog, songs, options);
  for (const [index, placement] of plan.placements.entries()) {
    if (placement.status !== 'existing' && !isSha256(songs[index]?.sha256)) {
      throw new ActionError(400, `buzon: a «${placement.title}» le falta el sha256 de su fichero (64 hexadecimales en minúsculas); sin él no se puede comprobar el audio.`);
    }
  }
  const back = plan.placements.filter((placement) => placement.status === 'republished');
  const heads = await Promise.all(back.map((placement) => env.PUBLIC_BUCKET.head(audioKey(placement.id))));
  const adopted = new Set(back.filter((_, index) => !heads[index]).map((placement) => placement.id));
  return { ...plan, adopted };
}

/** Audio de cada canción del plan en el bucket público. Devuelve, por canción, { source, upload } o null si no aparece. */
async function stagePlan(env, plan, songs) {
  let inventory;
  const uploads = () => (inventory ??= listUploads(env.PRIVATE_BUCKET));
  const staged = [];
  for (const [index, placement] of plan.placements.entries()) {
    const song = songs[index];
    // Una canción retirada que conserva su audio vuelve con el suyo: el que llega no se usa.
    if (placement.status === 'republished' && !plan.adopted.has(placement.id)) {
      staged.push({ source: 'el-suyo', upload: null });
      continue;
    }
    try {
      staged.push(await stageAudio(env, {
        songId: placement.id, sha256: song.sha256, sizeBytes: song.size_bytes, r2Key: song.r2_key, uploadId: song.upload_id,
      }, uploads));
    } catch (error) {
      console.error(`publish: no se pudo copiar el audio de ${placement.id}:`, error?.message ?? error);
      throw new ActionError(503, 'El almacén no responde ahora mismo; prueba en un momento.', { code: 'storage_unavailable' }, { 'Retry-After': '2' });
    }
  }
  return staged;
}

/**
 * Qué se hace con el fichero de una canción rechazada por repetida. Si el contenido es el mismo, ya está en la biblioteca:
 * se comprueba que la publicada tiene su audio (si no, se le pone este) y se borra del privado. Si es otra grabación de la
 * misma canción, se deja y se marca, para que el reconciliador no la publique por su cuenta. Se hace con todas sus copias.
 */
async function settleDuplicate(env, song, { existing, same_content: sameContent }) {
  if (!env.PRIVATE_BUCKET || !isSha256(song?.sha256)) return;
  const all = await listUploads(env.PRIVATE_BUCKET);
  const upload = all.get(/^entrada\/([^/]+)\//.exec(song.r2_key ?? '')?.[1]) ?? all.get(song.upload_id)
    ?? [...all.values()].find((one) => one.size > 0 && one.size === song.size_bytes);
  if (!upload) return;
  const copies = copiesOf(upload, all);
  if (!sameContent) {
    await Promise.all(copies.map((copy) => markRejected(env.PRIVATE_BUCKET, copy, existing)));
    return;
  }
  // El audio que ya tenga la canción no se pisa: puede ser una versión recomprimida o recortada de este mismo fichero.
  const audible = await env.PUBLIC_BUCKET.head(audioKey(existing.id))
    ?? await stageAudio(env, { songId: existing.id, sha256: song.sha256, sizeBytes: song.size_bytes, uploadId: upload.uploadId }, async () => all);
  if (audible) await Promise.all(copies.map((copy) => removeUpload(env.PRIVATE_BUCKET, copy)));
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
    // Una canción de aquella versión que hoy no tenga su audio vuelve oculta: pública daría 404 (ADR-0059).
    const silent = await newlyPublicWithoutAudio(env.PUBLIC_BUCKET, latest, restored);
    for (const song of silent) song.public = false;
    // Mismo orden que withLockedWrite (ADR-0052): appendEvent → writeCatalog → ensureVersionSnapshot(next).
    const snapshotKey = await ensureDailySnapshot(env.PUBLIC_BUCKET, restored, { now });
    const { event } = await appendEvent(env.PUBLIC_BUCKET, {
      kind: 'rollback',
      to_version: toVersion,
      by: actorOf(request),
      version_before: latest.version,
      version_after: restored.version,
      ...(silent.length > 0 ? { hidden_without_audio: silent.map((song) => song.id) } : {}),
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
    return new Response(JSON.stringify(visibleCatalog(catalog)), {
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
      return new Response(JSON.stringify(visibleCatalog(catalog)), {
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
  for (const song of visibleCatalog(catalog).songs) {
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
export async function handleCatalogRoute(path, request, env, { ctx } = {}) {
  switch (path) {
    case '/api/catalogo/latest': return handleCatalogLatest(request, env);
    case '/api/catalogo/public.json': return handleCatalogPublic(request, env);
    case '/api/catalogo/wait': return handleCatalogWait(request, env);
    case '/api/catalogo/edit': return handleCatalogEdit(request, env);
    case '/api/catalogo/rollback': return handleCatalogRollback(request, env);
    case '/api/catalogo/historial': return handleCatalogHistorial(request, env);
    case '/api/catalogo/playlist-info': return handleCatalogPlaylistInfo(request, env);
    case '/api/buzon/publish': return handleBuzonPublish(request, env, { ctx });
    case '/api/catalogo/snapshot/latest': return handleSnapshotLatest(request, env);
    case '/api/catalogo/feed.atom': return handleFeedAtom(request, env);
    default:
      if (/^\/api\/catalogo\/snapshot\/v\d+$/.test(path)) return handleSnapshotByVersion(path, request, env);
      return jsonResponse(404, { ok: false, error: 'No existe.' });
  }
}

export { CATALOG_KEY, VERSION_SNAPSHOT_PREFIX };
