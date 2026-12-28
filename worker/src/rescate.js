// Subidas del bucket privado que no se han publicado, a mano (ADR-0052 y ADR-0059). Publicarlas es cosa del reconciliador
// (reconciler.js); esto es para mirarlas y para tirar una que no valga.
//
// Rutas (todas con X-Auth):
//   GET  /api/admin/entradas-pendientes           → { entries: [{ uploadId, hasManifest, partsCount, totalBytes, presignedFilename, rejected }], total }
//   POST /api/admin/rescate/descartar?uploadId=…  → borra entrada/<uploadId>/ sin publicarla
//
// Retiradas con ADR-0059: /rescate/preparar y /rescate/finalizar (publicaban sin comprobar que el audio fuera el de la
// canción) y /rescate/descartar-basura (borraba de golpe toda subida de menos de 5 MB, también las que estaban en curso).

import { isAuthorized } from './auth.js';
import { listUploads, removeUpload } from './upload-audio.js';

const LIST_PATH = '/api/admin/entradas-pendientes';
const DISCARD_PATH = '/api/admin/rescate/descartar';

const jsonResponse = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});

export function isRescateRoute(path) {
  return path === LIST_PATH || path === DISCARD_PATH;
}

export async function handleRescateRoute(path, request, env) {
  if (!isAuthorized(request, env)) return jsonResponse(401, { ok: false, error: 'Falta o no coincide X-Auth.' });
  if (!env?.PRIVATE_BUCKET) return jsonResponse(500, { ok: false, error: 'Falta el binding PRIVATE_BUCKET.' });
  if (path === LIST_PATH) {
    if (request.method !== 'GET') return jsonResponse(405, { ok: false, error: 'Solo se admite GET.' });
    const entries = [...(await listUploads(env.PRIVATE_BUCKET)).values()].map((upload) => ({
      uploadId: upload.uploadId,
      hasManifest: upload.manifestKey !== null,
      partsCount: upload.byParts ? upload.pieces.length : 0,
      totalBytes: upload.size,
      presignedFilename: upload.filename,
      rejected: upload.rejected,
    }));
    return jsonResponse(200, { ok: true, entries, total: entries.length });
  }
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'Solo se admite POST.' });
  const uploadId = new URL(request.url).searchParams.get('uploadId') ?? '';
  const upload = uploadId ? (await listUploads(env.PRIVATE_BUCKET, uploadId)).get(uploadId) : null;
  if (!upload) return jsonResponse(404, { ok: false, error: 'No hay ninguna subida con ese uploadId.' });
  await removeUpload(env.PRIVATE_BUCKET, upload);
  return jsonResponse(200, { ok: true, uploadId, deletedKeys: upload.keys.length });
}
