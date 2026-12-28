// Endpoint GET /api/catalogo/auditoria (2026-12-22, sección 9 del user).
// Cruza el catálogo R2 con la lista de objetos `audio/*` del bucket público y clasifica cada
// canción para localizar huecos de integridad: sin fichero, truncada, duración anómala, sin
// metadatos, sha256 duplicado, o fichero huérfano (sin entry en el catálogo). Es read-only.
//
// Protegido con X-Auth (como los demás /api/admin y /api/catalogo/*) para no exponer datos internos.
// Devuelve JSON con el listado completo; el script `scripts/auditar_biblioteca.py` lo serializa a
// un TSV en el Desktop del maintainer.

import { isAuthorized } from './auth.js';
import { isPublic, readCatalog } from './catalog.js';

const PAGE_LIMIT = 1000;
const MIN_BYTES_PER_SECOND = 3500;  // mismo floor que el APK (library_store.dart:456)
const MIN_DURATION_S = 10;
const MAX_DURATION_S = 7200;          // 2 h; por encima es un error de metadato casi seguro
const EMPTY_ARTIST_SET = new Set(['', 'desconocido', 'unknown', 'n/a', 'no artist']);

function looksLikeFilename(s) {
  if (typeof s !== 'string' || s.length === 0) return false;
  const lower = s.toLowerCase();
  if (/\.(wav|mp3|m4a|opus|flac|ogg)\b/.test(lower)) return true;
  if (/---/.test(s)) return true;                   // típico separador de scraping
  if (/-{2,}/.test(s) && !/\s-\s/.test(s)) return true;
  return false;
}

function isSuspectMeta(song) {
  const artist = String(song.artist ?? '').trim().toLowerCase();
  const title = String(song.title ?? '').trim();
  const noArtist = EMPTY_ARTIST_SET.has(artist);
  const badTitle = title === '' || looksLikeFilename(title);
  return noArtist || badTitle;
}

async function listAudioFiles(bucket) {
  const files = new Map();
  let cursor;
  do {
    const page = await bucket.list({ prefix: 'audio/', limit: PAGE_LIMIT, cursor });
    for (const o of page.objects ?? []) {
      const key = o.key;
      if (!key.endsWith('.opus')) continue;
      const base = key.slice('audio/'.length, -'.opus'.length);
      files.set(base, { size: o.size ?? 0, key });
    }
    cursor = page.truncated ? page.cursor : null;
  } while (cursor);
  return files;
}

export function isAuditoriaRoute(path) {
  return path === '/api/catalogo/auditoria';
}

export async function handleAuditoria(request, env) {
  if (request.method !== 'GET') {
    return json(405, { ok: false, error: 'Solo se admite GET.' });
  }
  if (!isAuthorized(request, env)) {
    return json(401, { ok: false, error: 'Falta o no coincide X-Auth.' });
  }
  const bucket = env?.PUBLIC_BUCKET;
  if (!bucket) return json(500, { ok: false, error: 'Falta PUBLIC_BUCKET.' });

  const catalog = await readCatalog(bucket);
  if (!catalog) return json(503, { ok: false, error: 'Catálogo no disponible.' });

  const songs = Array.isArray(catalog.songs) ? catalog.songs : [];
  const files = await listAudioFiles(bucket);

  // Mapa sha256 → [ids]: detectar duplicados. Una copia ya oculta tiene el audio de la buena y no cuenta (ADR-0061).
  const bySha = new Map();
  for (const s of songs) {
    const sha = typeof s.sha256 === 'string' && s.sha256.length > 0 ? s.sha256 : null;
    if (!sha || !isPublic(s)) continue;
    if (!bySha.has(sha)) bySha.set(sha, []);
    bySha.get(sha).push(s.id);
  }

  const referenced = new Set();
  const classified = [];
  for (const s of songs) {
    referenced.add(s.id);
    const file = files.get(s.id);
    const duration = Number(s.duration_s ?? 0);
    const sha = typeof s.sha256 === 'string' && s.sha256.length > 0 ? s.sha256 : null;
    const duplicates = sha && isPublic(s) ? bySha.get(sha) ?? [] : [];
    const duplicateIds = duplicates.filter((id) => id !== s.id);
    const floor = duration >= 1 ? Math.round(duration * MIN_BYTES_PER_SECOND) : 0;
    const tags = [];

    if (!file) {
      tags.push('SIN_FICHERO');
    } else if (floor > 0 && file.size < floor) {
      tags.push('TRUNCADO');
    } else {
      tags.push('OK');
    }

    if (!Number.isFinite(duration) || duration < MIN_DURATION_S || duration > MAX_DURATION_S) {
      tags.push('DURACION_ANOMALA');
    }
    if (isSuspectMeta(s)) tags.push('SIN_METADATOS');
    if (duplicateIds.length > 0) tags.push('DUPLICADO_SHA256');

    classified.push({
      id: s.id,
      title: s.title ?? '',
      artist: s.artist ?? '',
      duration_s: duration,
      sha256: sha,
      bucket_size_bytes: file?.size ?? null,
      min_size_bytes: floor,
      duplicate_ids: duplicateIds,
      tags,
    });
  }

  const orphans = [];
  for (const [id, info] of files.entries()) {
    if (referenced.has(id)) continue;
    orphans.push({ id, bucket_size_bytes: info.size, key: info.key });
  }

  const counts = {};
  for (const row of classified) {
    for (const t of row.tags) counts[t] = (counts[t] ?? 0) + 1;
  }
  counts.HUERFANO_FICHERO = orphans.length;

  return json(200, {
    ok: true,
    version: catalog.version ?? null,
    updated_at: catalog.updated_at ?? null,
    counts,
    songs: classified,
    orphans,
    checked_at: new Date().toISOString(),
  });
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
