// Reconciliador de subidas huérfanas (ADR-0058 y ADR-0059).
//
// Lo normal es que publique el cliente (POST /api/buzon/publish deja el audio y la canción en el mismo paso). Esto es la red
// de seguridad, cada 5 minutos, para lo que el cliente no llegó a terminar: la app se cerró entre subir y publicar, se fue
// la red, o quedó de antes una canción sin su audio.
//
//   1) Lista `entrada/*` del bucket privado, por subida.
//   2) Para cada una con más de `ageMinSec`:
//        a) Si su contenido es el de una canción del catálogo: se asegura de que tenga su audio y la limpia.
//        b) Si no, y lleva más de `publishAfterSec`: la publica con el título del manifiesto o del nombre del fichero.
//           Antes no, para que la publique el cliente, que es quien sabe el título, el artista y la duración de verdad.
//        c) Si es una repetida de otra, la marca (`duplicada.json`) y no vuelve a intentarlo.
//        d) Lo que no se sabe qué es se deja como está: aquí no se borra ningún audio que no esté ya publicado. Sí el
//           manifiesto de una subida firmada cuyo audio no llegó en un día.
//   3) Guarda el resumen en `metrics/reconciler_last.json` (GET /api/admin/salud-subidas).
//
// Cumple la misma regla que el cliente (ADR-0059): primero el audio en `audio/<id>.opus` y después la canción, con
// commitCatalog, que se niega a escribir una canción pública sin audio.
//
// Es idempotente. El tope MAX_UPLOADS_PER_RUN cuenta solo las subidas que se leen enteras (CPU del hash), así que las que
// no tienen arreglo (restos de menos de 10 KB, repetidas, trozos sueltos) no tapan a las demás.

import { ActionError, addBuzonSongs, RECONCILER_SOURCE, songIdFor } from './catalog-actions.js';
import { commitCatalog, currentCatalog } from './catalog-commit.js';
import { audioKey, listUploads, markRejected, opusDuration, putPublicAudio, readUpload, removeUpload, sha256Hex } from './upload-audio.js';

const METRICS_KEY = 'metrics/reconciler_last.json';
const MAX_UPLOADS_PER_RUN = 10;
const DEFAULT_AGE_MIN_SEC = 90;
const DEFAULT_PUBLISH_AFTER_SEC = 10 * 60;
const DEFAULT_AGE_MAX_HOURS = 24;
// Umbral de bytes para considerar que un upload es publicable. Por debajo es basura (prueba truncada,
// cancelación). No borra — solo se salta.
const MIN_PUBLISHABLE_BYTES = 10 * 1024;
/** Espera por el candado: a diferencia de un cliente, aquí no hay nadie mirando. */
const LOCK_WAIT_MS = 8000;

/**
 * Lee el manifiesto si existe: { nombre, partes?: N, artist?, album?: { id, name } }. Lo escriben /api/subir (upload-core.js,
 * con `partes`) y la firma de la subida directa (upload-presign.js).
 */
async function readManifest(bucket, upload) {
  if (!upload.manifestKey) return null;
  const obj = await bucket.get(upload.manifestKey);
  if (!obj) return null;
  try { return JSON.parse(await obj.text()); } catch { return null; }
}

/** Título razonable para publicar una subida de la que el cliente no llegó a decir nada más; '' si no hay de dónde sacarlo. */
function inferTitle(upload, manifest) {
  const name = typeof manifest?.nombre === 'string' && manifest.nombre.trim() ? manifest.nombre : upload.filename ?? '';
  return name.replace(/\.(opus|ogg|oga)$/i, '').trim();
}

/** El álbum del manifiesto, si su id vale como carpeta del catálogo (el manifiesto admite ids más largos). */
const albumOf = (manifest) => (/^[A-Za-z0-9_-]{1,64}$/.test(manifest?.album?.id ?? '') ? manifest.album : null);

/** El manifiesto llega con el último trozo: sin él, o si no cuadran, la subida está a medias. */
const isComplete = (upload, manifest) => !upload.byParts || manifest?.partes === upload.pieces.length;

/** Publica una subida que no es de ninguna canción del catálogo. Devuelve su colocación: { id, title, status }. */
async function publishUpload(env, { upload, manifest, title, bytes, sha, actor }) {
  const song = {
    title,
    artist: manifest?.artist ?? null,
    folder_id: albumOf(manifest)?.id ?? null,
    folder_name: albumOf(manifest)?.name ?? null,
    sha256: sha,
    size_bytes: bytes.length,
    duration_s: opusDuration(bytes),
    source: RECONCILER_SOURCE,
    public: true,
  };
  const plan = await addBuzonSongs(await currentCatalog(env.PUBLIC_BUCKET), [song]);
  const { id, status } = plan.placements[0];
  const adopted = new Set();
  if (status !== 'republished' || !(await env.PUBLIC_BUCKET.head(audioKey(id)))) {
    if (!(await putPublicAudio(env, id, bytes, sha))) throw new Error(`la suma de ${upload.uploadId} no cuadra al copiarla`);
    if (status === 'republished') adopted.add(id);
  }
  const { placements } = await commitCatalog(env, {
    actor,
    lockWaitMs: LOCK_WAIT_MS,
    mutate: (latest) => addBuzonSongs(latest, [song], { ids: [id], adopted }),
  });
  return placements[0];
}

/**
 * Pasa una vez por `entrada/*` y resuelve cada subida que pueda. Devuelve el resumen con los contadores por tipo
 * (`eligible`: las que tienen edad suficiente; `waiting`: las que se dejan para el cliente; `stale`: sin arreglo, >24 h).
 */
export async function reconcileOrphanedUploads(env, opts = {}) {
  if (!env?.PRIVATE_BUCKET || !env?.PUBLIC_BUCKET) {
    return { ok: false, error: 'missing-buckets', scanned: 0, moved: 0, published: 0, stale: 0, errors: 0 };
  }
  const now = opts.now ?? Date.now();
  const ageMinSec = opts.ageMinSec ?? DEFAULT_AGE_MIN_SEC;
  const publishAfterSec = opts.publishAfterSec ?? DEFAULT_PUBLISH_AFTER_SEC;
  const ageMaxHours = opts.ageMaxHours ?? DEFAULT_AGE_MAX_HOURS;
  const maxUploads = opts.maxUploads ?? MAX_UPLOADS_PER_RUN;
  const actor = opts.actor ?? 'reconciler';

  const summary = {
    ok: true,
    at: new Date(now).toISOString(),
    scanned: 0,
    eligible: 0,
    moved: 0,
    published: 0,
    waiting: 0,
    rejected: 0,
    cleaned: 0,
    stale: 0,
    skipped_young: 0,
    errors: 0,
    details: [],
  };

  const pending = [];
  for (const upload of (await listUploads(env.PRIVATE_BUCKET)).values()) {
    summary.scanned += 1;
    if (upload.oldest === null) continue;
    const ageSec = (now - upload.oldest) / 1000;
    if (ageSec < ageMinSec) { summary.skipped_young += 1; continue; }
    if (upload.rejected) { summary.rejected += 1; continue; }
    summary.eligible += 1;
    pending.push({ upload, ageSec });
  }
  // Las más viejas primero (menos probable que estén aún en vuelo).
  pending.sort((a, b) => b.ageSec - a.ageSec);

  const songs = pending.length > 0 ? (await currentCatalog(env.PUBLIC_BUCKET)).songs : [];
  const bySha = new Map(songs.filter((song) => song.sha256).map((song) => [song.sha256, song]));
  const byId = new Map(songs.map((song) => [song.id, song]));

  let read = 0;
  for (const { upload, ageSec } of pending) {
    const { uploadId } = upload;
    const note = (outcome, extra = {}) => summary.details.push({ uploadId, outcome, ...extra });
    const giveUp = (reason, extra = {}) => {
      if (ageSec <= ageMaxHours * 3600) { note(`skip-${reason}`, extra); return; }
      summary.stale += 1;
      note(`stale-${reason}`, { ...extra, ageHours: Math.round(ageSec / 3600) });
    };
    try {
      if (upload.manifestKey && upload.keys.length === 1 && ageSec > ageMaxHours * 3600) {
        await removeUpload(env.PRIVATE_BUCKET, upload);
        summary.cleaned += 1;
        note('removed-empty');
        continue;
      }
      if (upload.size < MIN_PUBLISHABLE_BYTES) { giveUp('tiny', { bytes: upload.size }); continue; }
      const manifest = await readManifest(env.PRIVATE_BUCKET, upload);
      if (!isComplete(upload, manifest)) { giveUp('incomplete', { bytes: upload.size }); continue; }
      if (read >= maxUploads) break;
      read += 1;
      const bytes = await readUpload(env.PRIVATE_BUCKET, upload);
      if (!bytes) { giveUp('incomplete', { bytes: upload.size }); continue; }
      const sha = await sha256Hex(bytes);

      // (a) Es el audio de una canción que ya está.
      const sameId = byId.get(songIdFor(sha));
      const existing = bySha.get(sha) ?? (sameId && !sameId.sha256 ? sameId : null);
      if (existing) {
        if (await env.PUBLIC_BUCKET.head(audioKey(existing.id))) {
          note('already-public', { songId: existing.id });
        } else {
          if (!(await putPublicAudio(env, existing.id, bytes, sha))) throw new Error('la suma no cuadra al copiarla');
          summary.moved += 1;
          note('moved-to-existing', { songId: existing.id, bytes: bytes.length });
        }
        await removeUpload(env.PRIVATE_BUCKET, upload);
        continue;
      }

      // (b) No es de ninguna: se le deja tiempo al cliente y, si no aparece, se publica.
      if (ageSec < publishAfterSec) { summary.waiting += 1; note('waiting-client'); continue; }
      const title = inferTitle(upload, manifest);
      if (!title) { giveUp('no-title'); continue; }
      const placed = await publishUpload(env, { upload, manifest, title, bytes, sha, actor });
      await removeUpload(env.PRIVATE_BUCKET, upload);
      bySha.set(sha, { id: placed.id, sha256: sha });
      summary.published += 1;
      note('published-and-moved', { songId: placed.id, title, bytes: bytes.length });
    } catch (error) {
      if (error instanceof ActionError && error.extra?.code === 'duplicate') {
        // (c) Otra grabación de una canción que ya está.
        await markRejected(env.PRIVATE_BUCKET, upload, error.extra.existing).catch(() => {});
        summary.rejected += 1;
        note('duplicate', { songId: error.extra.existing?.id });
        continue;
      }
      summary.errors += 1;
      note('error', { error: error?.message ?? String(error) });
      console.error(`reconciler ${uploadId}:`, error?.message ?? error);
    }
  }

  // Persiste resumen para /api/admin/salud-subidas.
  try {
    await env.PUBLIC_BUCKET.put(METRICS_KEY, JSON.stringify(summary), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
    });
  } catch (error) {
    console.warn('reconciler: no pude persistir métricas:', error?.message ?? error);
  }

  return summary;
}

/** Lee el último resumen del reconciliador persistido en R2. Null si nunca corrió. */
export async function readReconcilerMetrics(bucket) {
  if (!bucket) return null;
  const obj = await bucket.get(METRICS_KEY);
  if (!obj) return null;
  try { return JSON.parse(await obj.text()); } catch { return null; }
}
