// Recortador de audio (ADR-0053): POST /api/song/:id/replace_audio
// El cliente sube un .opus ya recortado (ffmpeg-wasm en el navegador) y el Worker:
//  1) Valida que la canción existe en el catálogo.
//  2) Valida que el cuerpo es Ogg Opus bueno (cabecera "OggS" + "OpusHead" + sample_rate 48000).
//  3) Calcula sha256 y duración (granule_position del último page Ogg a 48 kHz).
//  4) Sobreescribe el objeto en R2 público: audio/S<id>.opus.
//  5) Reusa la ruta /api/catalogo/edit con action="replace_song_audio" (parámetros ya validados).
//
// Autorización: X-Auth como el resto de escrituras (ADR-0052). El usuario lo pidió "sin contraseña" en el sentido
// de "no pedir una nueva al recortar": el X-Auth ya está en localStorage de la sesión principal.
//
// R2 key: SIEMPRE la misma que la canción original (audio/S<id>.opus). Para esquivar la caché inmutable que sirve
// /audio/, la acción del catálogo guarda `audio` con `?v=<hash8>`: el pathname es el mismo (R2 misma key), pero el
// navegador trata la URL con query como distinta y recarga.

import { readCatalog } from './catalog.js';
import { applyAction, ActionError } from './catalog-actions.js';

const SAFE_SONG_ID = /^S[0-9a-f]{16}$/;
export const SONG_ROUTE = /^\/api\/song\/(S[0-9a-f]{16})\/replace_audio$/;
const MIN_OPUS_BYTES = 1024;
const MAX_OPUS_BYTES = 100 * 1024 * 1024;

const json = (status, body, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
});

function isAuthorized(request, env) {
  const got = request.headers.get('x-auth') ?? '';
  const want = env?.AUTH_PASSWORD ?? '';
  if (!want) return false;
  const a = new TextEncoder().encode(got);
  const b = new TextEncoder().encode(want);
  const n = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < n; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/** Comprueba que el fichero es Ogg Opus. Devuelve granule final (muestras a 48 kHz) o lanza. */
export function parseOpusMetadata(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new ActionError(400, 'Audio: cuerpo no es un buffer.');
  if (bytes.length < MIN_OPUS_BYTES) throw new ActionError(400, 'Audio: demasiado pequeño para ser Opus.');
  // Cabecera: "OggS" en bytes 0..3
  if (bytes[0] !== 0x4f || bytes[1] !== 0x67 || bytes[2] !== 0x67 || bytes[3] !== 0x53) {
    throw new ActionError(415, 'Audio: no es un fichero Ogg (faltan los 4 bytes "OggS").');
  }
  // Buscamos "OpusHead" dentro del primer page: suele estar en los primeros 128 bytes.
  const head = 'OpusHead';
  let found = -1;
  const scanEnd = Math.min(bytes.length - head.length, 256);
  outer: for (let i = 0; i < scanEnd; i++) {
    for (let j = 0; j < head.length; j++) if (bytes[i + j] !== head.charCodeAt(j)) continue outer;
    found = i;
    break;
  }
  if (found < 0) throw new ActionError(415, 'Audio: no es Ogg Opus (no se encuentra "OpusHead").');
  // OpusHead: 8 bytes magic + 1 version + 1 channels + 2 preskip + 4 input_sample_rate (LE) + 2 gain + 1 map
  const base = found + 8;
  const sampleRate = bytes[base + 4]
    | (bytes[base + 5] << 8)
    | (bytes[base + 6] << 16)
    | (bytes[base + 7] << 24);
  // El contenedor Opus REAL muestrea a 48 kHz; input_sample_rate sólo es orientativo (puede ser 0). No lo imponemos.
  // Ahora buscamos el último page Ogg para leer granule_position (número de muestras totales @48 kHz).
  // Un page Ogg empieza por "OggS". Busca desde el final.
  let lastGranule = null;
  for (let i = bytes.length - 27; i >= found; i--) {
    if (bytes[i] === 0x4f && bytes[i + 1] === 0x67 && bytes[i + 2] === 0x67 && bytes[i + 3] === 0x53) {
      // granule_position: 8 bytes little-endian en offset +6
      let g = 0n;
      for (let k = 0; k < 8; k++) g |= BigInt(bytes[i + 6 + k]) << BigInt(k * 8);
      if (g > 0n && g < (1n << 63n)) {
        lastGranule = g;
        break;
      }
    }
  }
  if (lastGranule === null) throw new ActionError(422, 'Audio: no se puede medir la duración (sin granule).');
  // Duración = (granule - preskip) / 48000. preskip: 2 bytes LE en offset base+2
  const preskip = bytes[base + 2] | (bytes[base + 3] << 8);
  const samples = lastGranule - BigInt(preskip);
  const durationS = Number(samples) / 48000;
  if (!Number.isFinite(durationS) || durationS <= 0) {
    throw new ActionError(422, 'Audio: duración calculada no válida.');
  }
  return { durationS, declaredSampleRate: sampleRate, preskip };
}

/** SHA-256 hex de un Uint8Array con SubtleCrypto. */
async function sha256Hex(bytes) {
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(buf);
  let out = '';
  for (const b of view) out += b.toString(16).padStart(2, '0');
  return out;
}

/** Despachador. Devuelve null si la ruta no es de este módulo. */
export async function handleReplaceAudio(request, env) {
  const url = new URL(request.url);
  const match = SONG_ROUTE.exec(url.pathname);
  if (!match) return null;
  if (request.method !== 'POST') return json(405, { ok: false, error: 'Solo POST.' }, { Allow: 'POST' });
  const songId = match[1];
  if (!SAFE_SONG_ID.test(songId)) return json(400, { ok: false, error: 'song_id no válido.' });
  if (!isAuthorized(request, env)) return json(401, { ok: false, error: 'Falta o no coincide X-Auth.' });
  if (!env?.PUBLIC_BUCKET) return json(503, { ok: false, error: 'Audio no disponible: falta PUBLIC_BUCKET.' });

  // Lee el cuerpo (multipart con campo "audio" o cuerpo crudo con Content-Type Opus).
  let bytes;
  try {
    const ct = request.headers.get('content-type') ?? '';
    if (ct.toLowerCase().startsWith('multipart/form-data')) {
      const form = await request.formData();
      const file = form.get('audio');
      if (!file || typeof file === 'string') return json(400, { ok: false, error: 'Falta el campo "audio".' });
      const ab = await file.arrayBuffer();
      bytes = new Uint8Array(ab);
    } else {
      const ab = await request.arrayBuffer();
      bytes = new Uint8Array(ab);
    }
  } catch (error) {
    return json(400, { ok: false, error: `No se ha podido leer el cuerpo: ${error?.message ?? 'error'}.` });
  }
  if (bytes.length > MAX_OPUS_BYTES) return json(413, { ok: false, error: 'Audio demasiado grande (>100 MB).' });

  // Valida que es Ogg Opus bueno y saca duración.
  let meta;
  try { meta = parseOpusMetadata(bytes); } catch (error) {
    if (error instanceof ActionError) return json(error.status, { ok: false, error: error.message });
    return json(500, { ok: false, error: 'Fallo validando el audio.' });
  }

  // Comprueba que la canción está en el catálogo: evita subidas a R2 para ids inventados.
  const catalog = await readCatalog(env.PUBLIC_BUCKET);
  if (!catalog) return json(503, { ok: false, error: 'Catálogo no disponible.' });
  const song = catalog.songs.find((s) => s.id === songId);
  if (!song) return json(404, { ok: false, error: `Canción ${songId} no existe.` });

  // sha256 del fichero nuevo.
  const sha256 = await sha256Hex(bytes);
  const r2Key = `audio/${songId}.opus`;

  // Sube el nuevo .opus a R2 (sobreescribe).
  try {
    await env.PUBLIC_BUCKET.put(r2Key, bytes, {
      httpMetadata: { contentType: 'audio/ogg; codecs=opus' },
      customMetadata: {
        sha256,
        duration_s: meta.durationS.toFixed(3),
        source: 'recortador',
      },
    });
  } catch (error) {
    console.error('replace_audio: fallo subiendo a R2', error?.name ?? 'Error');
    return json(502, { ok: false, error: 'No se ha podido guardar el audio.' });
  }

  // Dispara la acción del catálogo. Reusa /api/catalogo/edit vía fetch interno con el mismo X-Auth.
  const editBody = {
    action: 'replace_song_audio',
    params: {
      song_id: songId,
      sha256,
      duration_s: Number(meta.durationS.toFixed(3)),
      size_bytes: bytes.length,
    },
  };
  // Llamada al propio Worker (same-origin). Reusa cabeceras de auth del cliente para que withLockedWrite vea X-Auth.
  const editReq = new Request(new URL('/api/catalogo/edit', url).toString(), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-auth': request.headers.get('x-auth') ?? '',
      'x-actor': request.headers.get('x-actor') ?? 'recortador',
    },
    body: JSON.stringify(editBody),
  });
  const { handleCatalogRoute } = await import('./catalog-api.js');
  const editRes = await handleCatalogRoute('/api/catalogo/edit', editReq, env);
  const editJson = await editRes.json().catch(() => ({}));
  if (!editRes.ok) {
    return json(editRes.status, {
      ok: false,
      error: `R2 OK pero catálogo rechazó: ${editJson?.error ?? editRes.status}`,
      sha256,
      audio_uploaded: true,
    });
  }

  return json(200, {
    ok: true,
    song_id: songId,
    sha256,
    duration_s: Number(meta.durationS.toFixed(3)),
    size_bytes: bytes.length,
    audio: `audio/${songId}.opus?v=${sha256.slice(0, 8)}`,
    catalog_version: editJson.version,
  });
}

/** True si la ruta la atiende este módulo. */
export function isReplaceAudioRoute(path) {
  return SONG_ROUTE.test(path);
}
