// Endpoints auxiliares del canal push FCM (ADR-0052): health público para instalaciones, /test con X-Auth
// para disparar un push manual al topic catalog-changes y /aviso con X-Auth para enseñar una notificación.

import { isAuthorized } from './auth.js';
import { getFcmAccessToken, sendNotice, sendTestPush, _hasCachedToken } from './fcm.js';

function jsonResponse(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extra,
    },
  });
}

/** GET /api/push/health — comprueba que el Worker puede obtener un access_token; no revela el token. */
export async function handlePushHealth(request, env) {
  if (request.method !== 'GET') return jsonResponse(405, { ok: false, error: 'Solo GET.' });
  if (!env?.FCM_SERVICE_ACCOUNT || !env?.FCM_PROJECT_ID) {
    return jsonResponse(503, { ok: false, error: 'FCM no configurado (faltan secretos FCM_SERVICE_ACCOUNT y/o FCM_PROJECT_ID).' });
  }
  const cachedBefore = _hasCachedToken();
  try {
    await getFcmAccessToken(env);
  } catch (err) {
    return jsonResponse(500, { ok: false, error: `No se pudo obtener access token: ${err?.message ?? 'desconocido'}` });
  }
  return jsonResponse(200, {
    ok: true,
    projectId: env.FCM_PROJECT_ID,
    tokenCached: cachedBefore, // si ya estaba en caché antes de esta llamada
  });
}

/** POST /api/push/test — con X-Auth. Dispara un push al topic. Útil para confirmar que la APK lo recibe. */
export async function handlePushTest(request, env) {
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'Solo POST.' });
  if (!env?.FCM_SERVICE_ACCOUNT || !env?.FCM_PROJECT_ID) {
    return jsonResponse(503, { ok: false, error: 'FCM no configurado.' });
  }
  if (!isAuthorized(request, env)) {
    return jsonResponse(401, { ok: false, error: 'Falta o no coincide X-Auth.' });
  }
  const result = await sendTestPush(env);
  if (!result.ok) {
    return jsonResponse(result.status || 500, { ok: false, error: result.detail || 'FCM rechazó el push.' });
  }
  return jsonResponse(200, { ok: true, projectId: env.FCM_PROJECT_ID, topic: 'catalog-changes' });
}

const isText = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max;
const PHONE_TOKEN = /^[\w-]{10,60}:[\w-]{100,300}$/;

/** Qué falta o no vale en una notificación, o null. A quién va hay que decirlo siempre: nada de mandarla a todos por un descuido. */
function problemWith(notice) {
  if (!isText(notice?.title, 80)) return 'title';
  if (!isText(notice.body, 240)) return 'body';
  if (notice.image !== undefined && !/^https:\/\/\S+$/.test(notice.image)) return 'image';
  if (notice.to !== 'all' && !PHONE_TOKEN.test(notice.to ?? '')) return 'to (all, o el token de un teléfono)';
  return null;
}

/** POST /api/push/aviso — con X-Auth. { title, body, image?, to }: enseña una notificación en todos los teléfonos con la app
 *  (to: 'all') o solo en uno, para probarla antes (to: su token). */
export async function handlePushNotice(request, env) {
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'Solo POST.' });
  if (!isAuthorized(request, env)) return jsonResponse(401, { ok: false, error: 'Falta o no coincide X-Auth.' });
  const notice = await request.json().catch(() => null);
  const problem = problemWith(notice);
  if (problem) return jsonResponse(400, { ok: false, error: `Falta o no vale: ${problem}.` });
  const result = await sendNotice(env, notice);
  if (!result.ok) return jsonResponse(result.status || 500, { ok: false, error: result.detail || 'FCM rechazó la notificación.' });
  return jsonResponse(200, { ok: true, to: notice.to === 'all' ? 'all' : 'phone' });
}

export function isPushRoute(path) {
  return path === '/api/push/health' || path === '/api/push/test' || path === '/api/push/aviso';
}

export async function handlePushRoute(path, request, env) {
  switch (path) {
    case '/api/push/health': return handlePushHealth(request, env);
    case '/api/push/test':   return handlePushTest(request, env);
    case '/api/push/aviso':  return handlePushNotice(request, env);
    default: return jsonResponse(404, { ok: false, error: 'Ruta push desconocida.' });
  }
}
