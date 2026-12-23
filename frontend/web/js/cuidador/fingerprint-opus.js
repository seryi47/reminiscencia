// Huella acústica de la subida, calculada en el navegador antes de publicar (ADR-0048, Fase B, 2026-12-23).
//
// POR QUÉ AQUÍ: desde el Worker, `addBuzonSongs` (worker/src/catalog-actions.js) acepta un campo opcional
// `fingerprint:{hashes,offsets}` por canción en `POST /api/buzon/publish` y, si la D1 responde con un match de la
// MISMA grabación con otros metadatos (una re-subida renombrada, o con sha256 nuevo por recompresión), rechaza con
// 409 o republica si estaba despublicada. El filtro acústico está desplegado pero sin este cálculo en el cliente
// el campo iba siempre vacío y era inerte. La web calcula la huella sobre los mismos bytes Opus que acaba de subir,
// la adjunta al payload y el filtro empieza a bloquear duplicados acústicos reales.
//
// IMPLEMENTACIÓN: se decodifica el Opus con `decodeAudioData`, se re-muestrea a 16 kHz mono con un
// `OfflineAudioContext` (el camino más limpio en el navegador) y se pasa a `fingerprintSamples` (misma función que
// usa `scripts/recognize/generate_db.mjs` para construir la D1). Si algo falla (API de audio no disponible, fichero
// corrupto), devuelve null y la subida sigue SIN el campo: el filtro queda desactivado para esa canción, no bloquea.
//
// Tope defensivo: se recortan a 50000 hashes por canción. El payload de buzón no soporta canciones arbitrariamente
// grandes y 50k ya corresponde a canciones muy largas (>15 min a ~50 hashes/s).

import { fingerprintSamples, SAMPLE_RATE } from '../../server/recognize-fingerprint.js';

/** Tope duro de hashes por canción. Un Opus muy largo no debe hacer crecer el payload sin medida. */
export const MAX_HASHES = 50_000;

/** Devuelve el constructor nativo de OfflineAudioContext, o null si no existe. */
function getOfflineCtor(env) {
  const e = env ?? globalThis;
  return e.OfflineAudioContext || e.webkitOfflineAudioContext || null;
}

/** Devuelve el constructor nativo de AudioContext, o null si no existe. */
function getAudioCtor(env) {
  const e = env ?? globalThis;
  return e.AudioContext || e.webkitAudioContext || null;
}

/**
 * Decodifica `bytes` (ArrayBuffer u Uint8Array) con WebAudio y los re-muestrea a Float32 mono [SAMPLE_RATE] Hz.
 * Inyectable para pruebas: `decodeAudioData(audioCtx, bytes)` devuelve un AudioBuffer (o algo equivalente con
 * `duration`, `sampleRate`, `numberOfChannels` y `getChannelData(i)`); `OfflineCtor` y `AudioCtor` sustituyen los
 * constructores globales.
 */
export async function decodeOpusTo16kMono(bytes, {
  OfflineCtor = getOfflineCtor(),
  AudioCtor = getAudioCtor(),
  decode = null,
} = {}) {
  if (!OfflineCtor || !AudioCtor) throw new Error('WebAudio no está disponible en este entorno.');
  if (!bytes) throw new Error('No hay bytes para decodificar.');
  // `decodeAudioData` necesita un ArrayBuffer independiente; una vista sobre un buffer compartido puede dar
  // problemas en algunos navegadores que se quedan con el buffer.
  const buffer = bytes instanceof ArrayBuffer
    ? bytes.slice(0)
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

  // Decodificación en un contexto desechable; el ratio de muestreo no importa aquí porque luego re-renderizamos a 16 kHz.
  const tmp = new AudioCtor();
  let decoded;
  try {
    decoded = typeof decode === 'function'
      ? await decode(tmp, buffer)
      : await tmp.decodeAudioData(buffer);
  } finally {
    try { if (typeof tmp.close === 'function') await tmp.close(); } catch { /* algunos navegadores no permiten cerrar */ }
  }
  if (!decoded || !Number.isFinite(decoded.duration) || decoded.duration <= 0) {
    throw new Error('Audio decodificado vacío o sin duración.');
  }

  // Re-render a mono 16 kHz: OfflineAudioContext hace el downmix (si pedimos 1 canal) y el resampling de una vez.
  const outLength = Math.max(1, Math.ceil(decoded.duration * SAMPLE_RATE));
  const offline = new OfflineCtor(1, outLength, SAMPLE_RATE);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);
  const rendered = await offline.startRendering();
  // getChannelData(0) devuelve Float32Array con las muestras del único canal.
  const samples = rendered.getChannelData(0);
  // Copiamos para no retener el AudioBuffer entero; con una canción grande esto importa.
  return new Float32Array(samples);
}

/**
 * Calcula la huella de un Opus completo para adjuntarla a `/api/buzon/publish`. Devuelve
 * `{ hashes:[...], offsets:[...] }` o `null` si no se pudo (API ausente, audio corrupto, etc.). Loguea con
 * `console.warn` pero no lanza: una subida sin huella debe poder publicarse.
 *
 * Los parámetros con default globales son inyectables en pruebas:
 *   - `decode(audioCtx, arrayBuffer)` → decoded (para evitar WebAudio real en node).
 *   - `fingerprint(samplesFloat32)` → `[{hash, offset}]`.
 *   - `OfflineCtor`, `AudioCtor` → constructores a usar.
 *   - `maxHashes` → tope de pares.
 */
export async function computeFingerprintForOpus(bytes, {
  decode = null,
  fingerprint = fingerprintSamples,
  OfflineCtor = getOfflineCtor(),
  AudioCtor = getAudioCtor(),
  maxHashes = MAX_HASHES,
  logger = (typeof console !== 'undefined' ? console : null),
} = {}) {
  try {
    if (!bytes || (bytes.length ?? bytes.byteLength) === 0) return null;
    if (!OfflineCtor || !AudioCtor) {
      // Entorno sin WebAudio (navegador muy viejo, entorno server-side sin polyfill). No bloqueamos la subida.
      logger?.warn?.('Reminiscencia: no hay WebAudio para calcular la huella; se publica sin ella.');
      return null;
    }
    const samples = await decodeOpusTo16kMono(bytes, { OfflineCtor, AudioCtor, decode });
    if (!samples || samples.length === 0) return null;
    const pairs = fingerprint(samples);
    if (!Array.isArray(pairs) || pairs.length === 0) return null;
    const limit = Math.min(pairs.length, Math.max(1, maxHashes | 0));
    const hashes = [];
    const offsets = [];
    // Los Workers esperan enteros válidos. Un par con hash/offset no numérico se descarta sin tirar toda la huella
    // (fix auditoría 2026-12-23: antes un solo NaN entre miles anulaba el filtro entero para esa canción).
    for (let i = 0; i < limit; i += 1) {
      const p = pairs[i];
      if (!p || !Number.isFinite(p.hash) || !Number.isFinite(p.offset)) continue;
      hashes.push(p.hash >>> 0);
      offsets.push(p.offset | 0);
    }
    if (hashes.length === 0) return null;
    return { hashes, offsets };
  } catch (error) {
    logger?.warn?.('Reminiscencia: no se pudo calcular la huella del Opus; se publica sin ella.', error);
    return null;
  }
}
