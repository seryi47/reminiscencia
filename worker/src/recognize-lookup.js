// Lookup reutilizable de huellas acústicas contra la base D1 `reminiscencia-recognize` (ADR-0048 ampliado,
// 2026-12-23). Reusa el matcher histográmico de `frontend/web/server/recognize-core.js`, pero se extrae para que
// otros flujos del Worker — en concreto el filtro final del buzón, que comprueba si lo que te quieres subir ya
// está en la biblioteca con OTROS metadatos — puedan preguntar «¿esta huella es de una canción que ya tengo?».
//
// El endpoint público `/api/recognize` (recognize-endpoint.js) sigue como estaba para no arriesgar la ruta en vivo:
// aquí solo hay el lookup + match, con umbrales parametrizables.
//
// Umbrales recomendados:
// - Reconocimiento ambiente (micro, 8 s): {minVotes: 60, minRatio: 1.5, minShare: 0.05} — los del endpoint.
// - Dedup de buzón (fichero completo vs fichero completo): {minVotes: 200, minRatio: 3, minShare: 0.15,
//   minConfidence: 0.8}. Equivale a ~60-70 % de landmarks coincidentes en el mismo offset relativo. Un
//   remaster/compresión del MISMO audio pasa (bien: es «la misma»); un cover distinto NO.

import { matchFingerprint } from '../../frontend/web/server/recognize-core.js';

const DB_LOOKUP_BATCH = 100;              // D1 acepta hasta 100 parámetros por prepared statement.
const MAX_UNIQUE_HASHES_DEFAULT = 2000;   // Fichero completo: más generoso que los 1200 del endpoint ambiente.
const PER_HASH_LIMIT_DEFAULT = 30;

/** Umbrales de dedup «fichero-vs-fichero» para el buzón (ADR-0048 ampliado, 2026-12-23). */
export const BUZON_FINGERPRINT_THRESHOLDS = Object.freeze({
  minVotes: 200,
  minRatio: 3,
  minShare: 0.15,
  minConfidence: 0.8,
});

/**
 * Busca la canción del catálogo que coincide con una huella acústica completa, con umbrales estrictos.
 *
 * @param {{db: {prepare: Function}, hashes: number[], offsets: number[],
 *   thresholds?: {minVotes?: number, minRatio?: number, minShare?: number, minConfidence?: number},
 *   maxUniqueHashes?: number, perHashLimit?: number}} opts
 * @returns {Promise<{matched: boolean, songId?: string, votes?: number, ratio?: number|null,
 *   share?: number, confidence?: number, reason?: string}>}
 */
export async function findSongByFingerprint({
  db,
  hashes,
  offsets,
  thresholds = BUZON_FINGERPRINT_THRESHOLDS,
  maxUniqueHashes = MAX_UNIQUE_HASHES_DEFAULT,
  perHashLimit = PER_HASH_LIMIT_DEFAULT,
}) {
  if (!db || typeof db.prepare !== 'function') {
    return { matched: false, reason: 'db_not_ready' };
  }
  if (!Array.isArray(hashes) || !Array.isArray(offsets) || hashes.length !== offsets.length || hashes.length === 0) {
    return { matched: false, reason: 'invalid_input' };
  }
  // Muestreo uniforme con dedup: cubrir toda la canción sin disparar subrequests.
  // 2026-12-23 fix auditoría: ANTES solo se muestreaban los hashes para la consulta D1 pero a `matchFingerprint`
  // iba el array COMPLETO, así que `share = votos/query.hashes.length` nunca superaba `minShare=0.15` con una
  // canción real (stride≥8 → votos ≤ 2000, share ≤ 0.04) y el filtro era inerte. Ahora el histograma se mide
  // SOLO contra los hashes consultados (los mismos que pueden votar), así el share es realista.
  const stride = Math.max(1, Math.ceil(hashes.length / maxUniqueHashes));
  const seenHash = new Set();
  const uniqueHashes = [];
  const uniqueOffsets = [];
  for (let i = 0; i < hashes.length; i += stride) {
    const h = hashes[i];
    if (!Number.isInteger(h) || seenHash.has(h)) continue;
    seenHash.add(h);
    uniqueHashes.push(h);
    uniqueOffsets.push(offsets[i]);
    if (uniqueHashes.length >= maxUniqueHashes) break;
  }
  const indexForMatch = new Map();
  try {
    for (let start = 0; start < uniqueHashes.length; start += DB_LOOKUP_BATCH) {
      const slice = uniqueHashes.slice(start, start + DB_LOOKUP_BATCH);
      const placeholders = slice.map(() => '?').join(',');
      const { results: rows } = await db.prepare(
        `SELECT hash, song_id, offset FROM hashes WHERE hash IN (${placeholders})`,
      ).bind(...slice).all();
      for (const row of rows ?? []) {
        if (!row) continue;
        const h = Number(row.hash);
        let list = indexForMatch.get(h);
        if (!list) { list = []; indexForMatch.set(h, list); }
        if (list.length >= perHashLimit) continue;
        list.push({ songId: String(row.song_id), offset: Number(row.offset) });
      }
    }
  } catch (error) {
    return { matched: false, reason: 'db_query_failed', detail: String(error?.message ?? error) };
  }
  // `matchFingerprint` recibe los MISMOS hashes/offsets que preguntamos a D1: así share y confianza son
  // comparables con los umbrales. Pasar el array completo falseaba a la baja el share y el filtro no activaba.
  const result = matchFingerprint({ hashes: uniqueHashes, offsets: uniqueOffsets }, indexForMatch, {
    minVotes: thresholds.minVotes ?? BUZON_FINGERPRINT_THRESHOLDS.minVotes,
    minRatio: thresholds.minRatio ?? BUZON_FINGERPRINT_THRESHOLDS.minRatio,
    minShare: thresholds.minShare ?? BUZON_FINGERPRINT_THRESHOLDS.minShare,
  });
  if (!result.matched) return { matched: false };
  const minConfidence = thresholds.minConfidence ?? BUZON_FINGERPRINT_THRESHOLDS.minConfidence;
  if ((result.confidence ?? 0) < minConfidence) {
    return { matched: false, reason: 'low_confidence', confidence: result.confidence };
  }
  return {
    matched: true,
    songId: result.songId,
    votes: result.votes,
    ratio: result.ratio ?? null,
    share: uniqueHashes.length ? result.votes / uniqueHashes.length : 0,
    confidence: result.confidence,
    queriedHashes: uniqueHashes.length,
  };
}
