// Audio de las subidas (ADR-0059): encuentra en el bucket privado el fichero de una canción y lo deja en
// `audio/<id>.opus` del público ANTES de que la canción aparezca en el catálogo.
//
// Una subida vive en `entrada/<uploadId>/` de una de estas formas:
//   <nombre>.opus                    PUT directo con URL firmada (ADR-0052): aparece entera o no aparece. Puede llevar
//                                    `manifiesto.json` con el título, el artista y el álbum (upload-presign.js).
//   <n>.part + manifiesto.json       por trozos (/api/subir): completa solo con el manifiesto y todos sus trozos.
//   combined.opus                    trozos ya unidos por el rescate manual de antes de ADR-0059.
// Además puede llevar `duplicada.json`: el servidor la rechazó por repetida (409) y ya no hay nada que hacer con ella.
//
// La suma sha256 la comprueba R2 al escribir (opción `sha256` de put): si no coincide, rechaza la escritura y el destino
// se queda como estaba. Así el Worker copia en flujo, sin cargar la canción en memoria ni gastar CPU en el hash.
// R2 es de consistencia fuerte también al listar (https://developers.cloudflare.com/r2/reference/consistency/): lo que
// se acaba de subir aparece ya en list().

export const UPLOADS_PREFIX = 'entrada/';
export const MANIFEST_NAME = 'manifiesto.json';
export const REJECTED_NAME = 'duplicada.json';
const COMBINED_NAME = 'combined.opus';
const PART_NAME = /^(\d+)\.part$/;
const UPLOAD_ID = /^[A-Za-z0-9_-]{1,128}$/;
const UPLOAD_KEY = /^entrada\/([A-Za-z0-9_-]{1,128})\/([^/]+)$/;

export const audioKey = (songId) => `audio/${songId}.opus`;

export const isSha256 = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

const toHex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(bytes) {
  return toHex(await crypto.subtle.digest('SHA-256', bytes));
}

/** R2 rechaza así una escritura cuya suma no coincide con la opción `sha256` (código 10037). */
const isChecksumError = (error) => /checksum you specified did not match|\(10037\)/i.test(String(error?.message ?? error));

/**
 * Subidas del bucket privado, por id: todas, o solo la de `uploadId`. Cada una:
 * { uploadId, keys, pieces: [{ key, size, etag }] en orden, size, filename, byParts, manifestKey, rejected, oldest }.
 * `oldest`: cuándo empezó a llegar su audio o, si no tiene, cuándo se escribió lo demás (ms, o null). No lee ningún fichero.
 */
export async function listUploads(bucket, uploadId = null) {
  const uploads = new Map();
  if (uploadId !== null && !UPLOAD_ID.test(uploadId)) return uploads;
  const prefix = uploadId === null ? UPLOADS_PREFIX : `${UPLOADS_PREFIX}${uploadId}/`;
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const object of page.objects) {
      const [, id, name] = UPLOAD_KEY.exec(object.key) ?? [];
      if (!id) continue;
      if (!uploads.has(id)) {
        uploads.set(id, {
          uploadId: id, keys: [], pieces: [], size: 0, filename: null, byParts: false, manifestKey: null, rejected: false, oldest: null, found: { file: null, combined: null, parts: [], arrived: [], noted: [] },
        });
      }
      const upload = uploads.get(id);
      upload.keys.push(object.key);
      const at = object.uploaded ? new Date(object.uploaded).getTime() : NaN;
      if (Number.isFinite(at)) upload.found[name === MANIFEST_NAME || name === REJECTED_NAME ? 'noted' : 'arrived'].push(at);
      const part = PART_NAME.exec(name);
      if (name === MANIFEST_NAME) upload.manifestKey = object.key;
      else if (name === REJECTED_NAME) upload.rejected = true;
      else if (name === COMBINED_NAME) upload.found.combined = { key: object.key, size: object.size, etag: object.etag };
      else if (part) upload.found.parts.push({ key: object.key, size: object.size, etag: object.etag, index: Number(part[1]) });
      else upload.found.file = { key: object.key, size: object.size, etag: object.etag, name };
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  for (const upload of uploads.values()) {
    const { file, combined, parts, arrived, noted } = upload.found;
    delete upload.found;
    const times = arrived.length > 0 ? arrived : noted;
    if (times.length > 0) upload.oldest = Math.min(...times);
    parts.sort((a, b) => a.index - b.index);
    upload.filename = file?.name ?? null;
    if (combined) upload.pieces = [combined];
    else if (file) upload.pieces = [{ key: file.key, size: file.size, etag: file.etag }];
    // Si falta un trozo por el medio no hay audio que valga: se queda sin piezas.
    else if (parts.length > 0 && parts.every((piece, index) => piece.index === index)) {
      upload.pieces = parts.map(({ key, size, etag }) => ({ key, size, etag }));
      upload.byParts = true;
    }
    upload.size = upload.pieces.reduce((total, piece) => total + piece.size, 0);
  }
  return uploads;
}

/**
 * Duración en segundos de un Ogg Opus, o null. La última página lleva en su «granule position» (8 bytes LE en la posición
 * 6) las muestras totales, siempre a 48 kHz (RFC 7845).
 */
export function opusDuration(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = bytes.length - 14; i >= Math.max(0, bytes.length - 65536); i -= 1) {
    if (view.getUint32(i) !== 0x4f676753) continue; // "OggS"
    const samples = Number(view.getBigInt64(i + 6, true));
    if (samples > 0) return Math.round(samples / 480) / 100;
  }
  return null;
}

/** Bytes de una subida (sus piezas, unidas), o null si falta alguna. */
export async function readUpload(bucket, upload) {
  if (upload.pieces.length === 0) return null;
  const bytes = new Uint8Array(upload.size);
  let offset = 0;
  for (const piece of upload.pieces) {
    const object = await bucket.get(piece.key);
    if (!object || object.size !== piece.size) return null;
    bytes.set(new Uint8Array(await object.arrayBuffer()), offset);
    offset += piece.size;
  }
  return bytes;
}

/** Escribe `audio/<songId>.opus` solo si el contenido tiene esa suma. False (y nada escrito) si no la tiene. */
export async function putPublicAudio(env, songId, body, sha256) {
  try {
    await env.PUBLIC_BUCKET.put(audioKey(songId), body, { httpMetadata: { contentType: 'audio/ogg' }, sha256 });
    return true;
  } catch (error) {
    if (isChecksumError(error)) return false;
    throw error;
  }
}

/** Copia una subida a `audio/<songId>.opus`. False si no está entera o su contenido no es el de `sha256`. */
async function copyUpload(env, upload, songId, sha256) {
  if (upload.pieces.length === 0) return false;
  if (upload.pieces.length > 1) {
    const bytes = await readUpload(env.PRIVATE_BUCKET, upload);
    return bytes !== null && putPublicAudio(env, songId, bytes, sha256);
  }
  const object = await env.PRIVATE_BUCKET.get(upload.pieces[0].key);
  return object !== null && putPublicAudio(env, songId, object.body, sha256);
}

/** ¿Lo que hay en `audio/<songId>.opus` es ya este contenido? Por su suma o, en los objetos que no la guardan, el tamaño. */
async function alreadyPublic(env, songId, { sha256, sizeBytes }) {
  const current = await env.PUBLIC_BUCKET.head(audioKey(songId));
  if (!current) return false;
  const stored = current.checksums?.sha256;
  return stored ? toHex(stored) === sha256 : current.size === sizeBytes;
}

/**
 * Deja en `audio/<songId>.opus` el audio con esa suma. Lo busca, por orden, en: el propio destino (un reintento), la clave
 * que dice el cliente (`r2Key`), su subida (`uploadId`) y cualquier subida con el mismo tamaño y la misma suma. Lo último
 * es lo que hace que funcionen también las APK ≤1.4.84, que mandan un `upload_id` que no es el de su subida.
 *
 * `inventory()` devuelve todas las subidas (listUploads); se pasa hecha para no listar una vez por canción en una tanda.
 * Devuelve { source, upload } (upload: la subida usada, o null si ya estaba), o null si no está en ninguna parte.
 */
export async function stageAudio(env, { songId, sha256, sizeBytes, r2Key, uploadId }, inventory) {
  if (await alreadyPublic(env, songId, { sha256, sizeBytes })) return { source: 'ya-estaba', upload: null };
  if (!env.PRIVATE_BUCKET) return null;
  const tried = new Set();
  const attempt = async (upload, source) => {
    if (!upload || tried.has(upload.uploadId)) return null;
    tried.add(upload.uploadId);
    return (await copyUpload(env, upload, songId, sha256)) ? { source, upload } : null;
  };
  const [, claimedByKey] = UPLOAD_KEY.exec(r2Key ?? '') ?? [];
  for (const [id, source] of [[claimedByKey, 'r2_key'], [uploadId, 'upload_id']]) {
    if (typeof id !== 'string' || tried.has(id)) continue;
    const found = await attempt((await listUploads(env.PRIVATE_BUCKET, id)).get(id), source);
    if (found) return found;
  }
  if (!Number.isInteger(sizeBytes)) return null;
  for (const upload of (await inventory()).values()) {
    if (upload.size !== sizeBytes) continue;
    const found = await attempt(upload, 'contenido');
    if (found) return found;
  }
  return null;
}

/**
 * `upload` y las demás subidas que son el mismo fichero: si el envío directo pareció fallar, el cliente lo repite por trozos
 * y queda dos veces. Sin leerlas: el etag de un objeto de R2 subido de una vez es el MD5 de su contenido.
 */
export function copiesOf(upload, uploads) {
  const [piece] = upload.pieces;
  const comparable = upload.pieces.length === 1 && piece.etag;
  return [...uploads.values()].filter((other) => other === upload
    || (comparable && other.pieces.length === 1 && other.size === upload.size && other.pieces[0].etag === piece.etag));
}

/** Borra del privado una subida ya resuelta (su audio está en el público). */
export async function removeUpload(bucket, upload) {
  if (upload?.keys?.length > 0) await bucket.delete(upload.keys);
}

/** Marca una subida rechazada por repetida para que el reconciliador no la publique con el nombre del fichero. */
export async function markRejected(bucket, upload, existing) {
  if (!upload || upload.rejected) return;
  await bucket.put(`${UPLOADS_PREFIX}${upload.uploadId}/${REJECTED_NAME}`, JSON.stringify({ existing, at: new Date().toISOString() }), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });
}
