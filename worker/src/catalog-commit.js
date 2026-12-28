// Escritura del catálogo en R2, en un solo sitio (ADR-0052 y ADR-0059). La usan las ediciones, las publicaciones del
// buzón y el reconciliador: candado, relectura, cambio, comprobación del audio, snapshots, historial y catálogo.
//
// La regla de ADR-0059 vive aquí para que nadie se la pueda saltar: si un cambio deja PÚBLICA una canción cuyo
// `audio/<id>.opus` no está en el bucket público, no se escribe nada (424, code «audio_missing»). Una canción sin audio
// en el catálogo es un 404 en todos los móviles.

import { ActionError } from './catalog-actions.js';
import { acquireLock, LOCK_TTL_MS, releaseLock } from './catalog-lock.js';
import { CATALOG_KEY, emptyCatalog, readCatalog, writeCatalog } from './catalog.js';
import { appendEvent } from './history.js';
import { ensureDailySnapshot, ensureVersionSnapshot } from './snapshots.js';
import { audioKey } from './upload-audio.js';

const LOCK_POLL_MS = 250;
/** Hasta tantas canciones se pregunta por cada fichero; a partir de ahí sale a cuenta listar la carpeta entera. */
const MAX_HEADS = 12;

const isPublic = (song) => song?.public !== false;

export const audioMissing = (songs) => new ActionError(
  424,
  `El audio de «${songs[0]?.title ?? 'esta canción'}» no ha llegado al servidor${songs.length > 1 ? ` (ni el de otras ${songs.length - 1})` : ''}: no se publica. Vuelve a subirla.`,
  { code: 'audio_missing', songs: songs.map((song) => ({ id: song.id ?? null, title: song.title ?? null })) },
);

/** Catálogo actual. Vacío solo si no existe: si está y no se entiende, se para en vez de escribir uno nuevo encima. */
export async function currentCatalog(bucket) {
  const catalog = await readCatalog(bucket);
  if (catalog) return catalog;
  if (await bucket.head(CATALOG_KEY)) throw new ActionError(500, 'El catálogo del servidor no se puede leer; no se escribe nada.');
  return emptyCatalog();
}

/** 412 si el cliente partía de otra versión. Sin `if_match` no se comprueba. */
export function checkIfMatch(expected, version) {
  if (expected === undefined || expected === null || expected === version) return;
  throw new ActionError(412, `if_match no coincide (esperado ${expected}, actual ${version}).`, { current_version: version });
}

/** Canciones que `after` deja públicas, que en `before` no lo estaban (o no tenían audio) y a las que les falta el fichero. */
export async function newlyPublicWithoutAudio(bucket, before, after) {
  const previous = new Map(before.songs.map((song) => [song.id, song]));
  const fresh = after.songs.filter((song) => {
    const old = previous.get(song.id);
    return isPublic(song) && (!old || !isPublic(old) || (!old.audio && song.audio));
  });
  if (fresh.length <= MAX_HEADS) {
    const heads = await Promise.all(fresh.map((song) => bucket.head(audioKey(song.id))));
    return fresh.filter((_, index) => !heads[index]);
  }
  const present = new Set();
  let cursor;
  do {
    const page = await bucket.list({ prefix: 'audio/', cursor, limit: 1000 });
    for (const object of page.objects) present.add(object.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return fresh.filter((song) => !present.has(audioKey(song.id)));
}

/** Toma el candado; si lo tiene otro, vuelve a intentarlo hasta `waitMs`. */
async function lockCatalog(bucket, actor, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const lock = await acquireLock(bucket, actor);
    if (lock.ok) return lock;
    if (Date.now() + LOCK_POLL_MS > deadline) {
      throw new ActionError(423, 'El catálogo lo está escribiendo otro ahora mismo; prueba en un momento.', {}, { 'Retry-After': String(Math.max(1, lock.retryAfter ?? 1)) });
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}

/**
 * Aplica `mutate(catálogo)` → { catalog, event, … } y lo escribe. Devuelve { version, event, … } con lo demás que haya
 * devuelto mutate. Si mutate devuelve `unchanged: true`, no se escribe nada y `version` es la actual.
 * Lanza ActionError: 412 (if_match), 423 (candado), 424 (falta un audio) y los que lance mutate.
 */
export async function commitCatalog(env, { actor, mutate, ifMatch = null, lockWaitMs = 0 }) {
  const bucket = env.PUBLIC_BUCKET;
  const lock = await lockCatalog(bucket, actor, lockWaitMs);
  const lockedAt = Date.now();
  try {
    // Se relee con el candado puesto, por si otro acabó justo antes.
    const latest = await currentCatalog(bucket);
    checkIfMatch(ifMatch, latest.version);
    const { catalog: next, event, ...rest } = await mutate(latest);
    if (rest.unchanged) return { version: latest.version, event, ...rest };
    const missing = await newlyPublicWithoutAudio(bucket, latest, next);
    if (missing.length > 0) throw audioMissing(missing);
    // El candado caduca solo: si esto ha tardado tanto que otro puede haberlo cogido, no se pisa su escritura.
    if (Date.now() - lockedAt > LOCK_TTL_MS / 2) throw new ActionError(423, 'El servidor va lento ahora mismo; prueba en un momento.', {}, { 'Retry-After': '2' });

    const now = Date.now();
    await ensureVersionSnapshot(bucket, latest);
    next.version = latest.version + 1;
    next.updated_at = new Date(now).toISOString();
    // Orden pensado para fallos a medias (ADR-0052, cierre de findings 2026-11-26):
    //  (1) appendEvent PRIMERO: si el isolate muere aquí, queda una entrada del historial sin su versión, que se
    //      detecta comparando el último evento con catalog.version.
    //  (2) writeCatalog: materializa la versión nueva.
    //  (3) ensureVersionSnapshot(next): sin esto no habría rollback a esta versión hasta la siguiente edición.
    // Mal menor elegido: historial con una transición de más (recuperable al reaplicar) frente a versiones sin registro.
    const dailySnapshot = await ensureDailySnapshot(bucket, next, { now });
    const { event: stored } = await appendEvent(bucket, {
      ...event,
      by: actor,
      version_before: latest.version,
      version_after: next.version,
      ...(dailySnapshot ? { daily_snapshot: dailySnapshot } : {}),
    }, { now });
    await writeCatalog(bucket, next);
    await ensureVersionSnapshot(bucket, next);
    return { version: next.version, event: stored, ...rest };
  } finally {
    // Si no se puede soltar, caduca solo a los 15 s: no se da por fallida una escritura que ya está hecha.
    await releaseLock(bucket, lock.token).catch((error) => console.warn('catálogo: no se pudo soltar el candado:', error?.message ?? error));
  }
}
