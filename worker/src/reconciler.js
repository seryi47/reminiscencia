// Reconciliador de subidas huérfanas (ADR-0058, 2026-12-25).
//
// Problema: durante diciembre de 2026 las subidas desde la APK quedaban sistemáticamente huérfanas
// (audio en `entrada/<uploadId>/` del privado, sin fila en el catálogo o sin `audio/<id>.opus` en el
// público). Cada vez que se parcheaba una causa raíz concreta (body-clone perdido, waitUntil reciclado,
// APK que no reintenta tras crash, flujo legacy /api/subir que delegaba el publish al cliente…) aparecía
// otra, porque la arquitectura asumía que el cliente era responsable de llevar la subida hasta el final.
//
// Este reconciliador CIERRA EL BUCLE de forma periódica desde el Worker, sin depender del cliente:
//
//   1) Lista `entrada/*` del bucket privado y agrupa por uploadId.
//   2) Para cada upload con edad ≥ ageMinSec:
//        a) Determina el fichero de audio real (presigned, combined.opus, o combina chunks).
//        b) Calcula sha256.
//        c) Si matchea una canción del catálogo sin audio público → MUEVE (idempotente).
//        d) Si NO matchea y hay título inferible → PUBLICA vía addBuzonSongs y luego mueve.
//        e) Si no es publicable ni matcheable y lleva > ageMaxHours → se deja intacto (no borra).
//   3) Persiste el resumen en `metrics/reconciler_last.json` para observabilidad.
//
// El reconciliador es idempotente, seguro (nunca sobrescribe audio público existente) y tiene un
// presupuesto duro de MAX_UPLOADS_PER_RUN por ejecución para no agotar el CPU del Worker (30 s de
// scheduled handler). El cron dispara cada 5 min, así que el throughput agregado es amplio (12 ×
// MAX_UPLOADS_PER_RUN por hora).

import { readCatalog, writeCatalog } from './catalog.js';
import { addBuzonSongs } from './catalog-actions.js';
import { acquireLock, releaseLock } from './catalog-lock.js';
import { ensureDailySnapshot, ensureVersionSnapshot } from './snapshots.js';
import { appendEvent } from './history.js';

const METRICS_KEY = 'metrics/reconciler_last.json';
const MAX_UPLOADS_PER_RUN = 10;
const DEFAULT_AGE_MIN_SEC = 90;
const DEFAULT_AGE_MAX_HOURS = 24;
// Umbral de bytes para considerar que un upload es publicable. Por debajo es basura (prueba truncada,
// cancelación). No borra — solo se salta.
const MIN_PUBLISHABLE_BYTES = 10 * 1024;

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Agrupa entrada/* por uploadId. Devuelve Map<uploadId, { hasManifest, parts: [{key,size,index}], presigned, combined, oldest }>. */
async function groupEntradas(bucket) {
  const map = new Map();
  let cursor;
  do {
    const batch = await bucket.list({ prefix: 'entrada/', cursor, limit: 1000 });
    for (const obj of batch.objects) {
      const parts = obj.key.split('/');
      if (parts.length < 3) continue;
      const uploadId = parts[1];
      const tail = parts[2];
      const entry = map.get(uploadId) ?? {
        uploadId,
        hasManifest: false,
        manifestKey: null,
        parts: [],
        presigned: null,
        combined: null,
        oldest: obj.uploaded ?? null,
      };
      // oldest = el objeto más viejo del uploadId (indica cuándo empezó la subida).
      if (obj.uploaded && (!entry.oldest || new Date(obj.uploaded) < new Date(entry.oldest))) {
        entry.oldest = obj.uploaded;
      }
      if (tail === 'manifiesto.json') {
        entry.hasManifest = true;
        entry.manifestKey = obj.key;
      } else if (/^\d+\.part$/.test(tail)) {
        entry.parts.push({ key: obj.key, size: obj.size, index: parseInt(tail, 10) });
      } else if (tail === 'combined.opus') {
        entry.combined = { key: obj.key, size: obj.size };
      } else {
        // Presigned PUT directo (ADR-0054): un único fichero con el nombre original.
        entry.presigned = { key: obj.key, size: obj.size, filename: tail };
      }
      map.set(uploadId, entry);
    }
    cursor = batch.truncated ? batch.cursor : undefined;
  } while (cursor);
  return map;
}

/** Devuelve los bytes del audio real del upload, o null si falta algo esencial. */
async function readUploadBytes(bucket, entry) {
  if (entry.combined) {
    const obj = await bucket.get(entry.combined.key);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }
  if (entry.presigned) {
    const obj = await bucket.get(entry.presigned.key);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }
  if (entry.parts.length > 0) {
    entry.parts.sort((a, b) => a.index - b.index);
    const buffers = [];
    let total = 0;
    for (const p of entry.parts) {
      const obj = await bucket.get(p.key);
      if (!obj) return null;
      const buf = new Uint8Array(await obj.arrayBuffer());
      buffers.push(buf);
      total += buf.length;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const b of buffers) { out.set(b, off); off += b.length; }
    return out;
  }
  return null;
}

/** Lee el manifiesto si existe. Formato legacy: { nombre: "Canción.opus", partes: N, title?, artist?, ... }. */
async function readManifest(bucket, entry) {
  if (!entry.manifestKey) return null;
  const obj = await bucket.get(entry.manifestKey);
  if (!obj) return null;
  try { return JSON.parse(await obj.text()); } catch { return null; }
}

/** Devuelve un título razonable para publicar un upload sin fila en catálogo. */
function inferTitle(entry, manifest) {
  const fromManifest = typeof manifest?.nombre === 'string' ? manifest.nombre.replace(/\.(opus|ogg|oga)$/i, '').trim() : '';
  if (fromManifest) return fromManifest;
  if (entry.presigned?.filename) return entry.presigned.filename.replace(/\.(opus|ogg|oga)$/i, '').trim();
  return '';
}

/** Elimina TODO entrada/<uploadId>/ tras un move/publish exitoso. */
async function cleanupPrefix(bucket, uploadId) {
  const listing = await bucket.list({ prefix: `entrada/${uploadId}/`, limit: 100 });
  await Promise.all(listing.objects.map((o) => bucket.delete(o.key)));
}

/** Añade una canción al catálogo con lock (reutiliza el flujo oficial), sin romper el historial. */
async function publishSingleSong(env, song, actor) {
  const current = (await readCatalog(env.PUBLIC_BUCKET));
  if (!current) throw new Error('catalog-not-migrated');
  const lock = await acquireLock(env.PUBLIC_BUCKET, actor);
  if (!lock.ok) throw new Error('catalog-locked');
  try {
    const latest = (await readCatalog(env.PUBLIC_BUCKET)) ?? current;
    const { catalog: next, event } = await addBuzonSongs(latest, [song], { db: env?.RECOGNIZE_DB });
    const now = Date.now();
    await ensureVersionSnapshot(env.PUBLIC_BUCKET, latest);
    next.version = latest.version + 1;
    next.updated_at = new Date(now).toISOString();
    const snapshotKey = await ensureDailySnapshot(env.PUBLIC_BUCKET, next, { now });
    const { event: stored } = await appendEvent(env.PUBLIC_BUCKET, {
      ...event,
      by: actor,
      version_before: latest.version,
      version_after: next.version,
      ...(snapshotKey ? { daily_snapshot: snapshotKey } : {}),
    }, { now });
    await writeCatalog(env.PUBLIC_BUCKET, next);
    await ensureVersionSnapshot(env.PUBLIC_BUCKET, next);
    return { version: next.version, event: stored, added: event?.added ?? [] };
  } finally {
    await releaseLock(env.PUBLIC_BUCKET, lock.token);
  }
}

/** Mueve los bytes a audio/<songId>.opus solo si no existe ya. Idempotente. Devuelve `movedBytes` (0 si ya estaba). */
async function moveToPublic(env, songId, bytes) {
  const existing = await env.PUBLIC_BUCKET.head(`audio/${songId}.opus`);
  if (existing) return 0;
  await env.PUBLIC_BUCKET.put(`audio/${songId}.opus`, bytes, {
    httpMetadata: { contentType: 'audio/ogg' },
  });
  return bytes.length;
}

/**
 * Pasa una vez por `entrada/*` y resuelve cada upload que pueda:
 * - Matcheando por sha256 contra el catálogo si ya hay fila (move-to-existing).
 * - Publicando una nueva fila + moviendo si no hay fila (publish-and-move).
 * - Dejando intacto lo que no sea procesable.
 *
 * Devuelve el resumen con los contadores por tipo.
 */
export async function reconcileOrphanedUploads(env, opts = {}) {
  if (!env?.PRIVATE_BUCKET || !env?.PUBLIC_BUCKET) {
    return { ok: false, error: 'missing-buckets', scanned: 0, moved: 0, published: 0, stale: 0, errors: 0 };
  }
  const now = opts.now ?? Date.now();
  const ageMinSec = opts.ageMinSec ?? DEFAULT_AGE_MIN_SEC;
  const ageMaxHours = opts.ageMaxHours ?? DEFAULT_AGE_MAX_HOURS;
  const maxUploads = opts.maxUploads ?? MAX_UPLOADS_PER_RUN;
  const actor = opts.actor ?? 'reconciler';

  const grouped = await groupEntradas(env.PRIVATE_BUCKET);
  const summary = {
    ok: true,
    at: new Date(now).toISOString(),
    scanned: 0,
    eligible: 0,
    moved: 0,
    published: 0,
    stale: 0,
    skipped_young: 0,
    errors: 0,
    details: [],
  };

  // Catálogo una vez por run; se refresca entre publishes (addBuzonSongs toma lock).
  let catalog = await readCatalog(env.PUBLIC_BUCKET);
  const bySha = new Map();
  if (catalog?.songs) {
    for (const s of catalog.songs) if (s.sha256) bySha.set(s.sha256, s);
  }

  const toProcess = [];
  for (const entry of grouped.values()) {
    summary.scanned += 1;
    if (!entry.oldest) continue;
    const ageSec = (now - new Date(entry.oldest).getTime()) / 1000;
    if (ageSec < ageMinSec) { summary.skipped_young += 1; continue; }
    summary.eligible += 1;
    toProcess.push({ entry, ageSec });
  }
  // Ordenamos por edad descendente: los más viejos primero (menos probable que estén aún en vuelo).
  toProcess.sort((a, b) => b.ageSec - a.ageSec);

  for (const { entry, ageSec } of toProcess.slice(0, maxUploads)) {
    const uploadId = entry.uploadId;
    try {
      const bytes = await readUploadBytes(env.PRIVATE_BUCKET, entry);
      if (!bytes || bytes.length < MIN_PUBLISHABLE_BYTES) {
        if (ageSec > ageMaxHours * 3600) {
          summary.stale += 1;
          summary.details.push({ uploadId, outcome: 'stale-tiny', bytes: bytes?.length ?? 0, ageHours: Math.round(ageSec / 3600) });
        } else {
          summary.details.push({ uploadId, outcome: 'skip-tiny', bytes: bytes?.length ?? 0 });
        }
        continue;
      }
      const sha = await sha256Hex(bytes);

      // 1) Match contra el catálogo (fila existente sin audio público).
      const existing = bySha.get(sha);
      if (existing) {
        const moved = await moveToPublic(env, existing.id, bytes);
        if (moved > 0) {
          summary.moved += 1;
          summary.details.push({ uploadId, outcome: 'moved-to-existing', songId: existing.id, bytes: moved });
        } else {
          summary.details.push({ uploadId, outcome: 'already-public', songId: existing.id });
        }
        await cleanupPrefix(env.PRIVATE_BUCKET, uploadId);
        continue;
      }

      // 2) Sin fila: intenta publicar desde manifiesto/filename.
      const manifest = await readManifest(env.PRIVATE_BUCKET, entry);
      const title = inferTitle(entry, manifest);
      if (!title) {
        if (ageSec > ageMaxHours * 3600) {
          summary.stale += 1;
          summary.details.push({ uploadId, outcome: 'stale-no-title', ageHours: Math.round(ageSec / 3600) });
        } else {
          summary.details.push({ uploadId, outcome: 'skip-no-title' });
        }
        continue;
      }
      const songPayload = {
        title,
        artist: manifest?.artist ?? null,
        folder_id: manifest?.folder_id ?? null,
        folder_name: manifest?.folder_name ?? manifest?.album ?? null,
        sha256: sha,
        size_bytes: bytes.length,
        source: 'reconciler-orphan',
        public: true,
      };
      const published = await publishSingleSong(env, songPayload, actor);
      const added = published.added[0];
      if (!added?.id) {
        summary.errors += 1;
        summary.details.push({ uploadId, outcome: 'publish-empty', title });
        continue;
      }
      await moveToPublic(env, added.id, bytes);
      await cleanupPrefix(env.PRIVATE_BUCKET, uploadId);
      bySha.set(sha, { id: added.id, sha256: sha });
      summary.published += 1;
      summary.details.push({ uploadId, outcome: 'published-and-moved', songId: added.id, title, bytes: bytes.length });
    } catch (error) {
      summary.errors += 1;
      summary.details.push({ uploadId, outcome: 'error', error: error?.message ?? String(error) });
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

export const _testing = {
  groupEntradas,
  readUploadBytes,
  inferTitle,
  MAX_UPLOADS_PER_RUN,
  DEFAULT_AGE_MIN_SEC,
  MIN_PUBLISHABLE_BYTES,
};
