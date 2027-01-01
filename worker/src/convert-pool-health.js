// Endpoint admin y cron check de salud del pool de conversores (ADR-0054, 2026-12-19).
//
// Rutas expuestas:
//   GET /api/admin/convert-pool-health   (X-Auth)   → {upstreams: [{url, up, downUntil, msRemaining}], checkedAt}
//
// Cron horario (0 * * * *): checkConvertPoolHealth() sobre todos los upstreams de env.CONVERT_UPSTREAMS.
// Si un upstream falla 3× consecutivas (≈ 3 h) → console.error('ALERTA: <url> down …').

import { isAuthorized } from './auth.js';
import {
  converterUpstreams,
  snapshotConverterUpstreamHealth,
  checkConvertPoolHealth,
  converterFailureStreak,
} from '../../frontend/web/server/youtube-common.js';

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

export function isConvertPoolHealthRoute(path) {
  return path === '/api/admin/convert-pool-health';
}

export function handleConvertPoolHealth(request, env) {
  if (!isAuthorized(request, env)) {
    return jsonResponse(401, { ok: false, error: 'Falta o no coincide X-Auth.' });
  }
  const upstreams = converterUpstreams(env);
  const snapshot = snapshotConverterUpstreamHealth(upstreams).map((entry) => ({
    ...entry,
    failureStreak: converterFailureStreak(entry.url),
  }));
  return jsonResponse(200, {
    ok: true,
    checkedAt: new Date().toISOString(),
    upstreams: snapshot,
  });
}

/** Lanzado desde el cron horario (ADR-0054). Comprueba cada upstream y actualiza el pool.
 *  Si env.NTFY_TOPIC está puesta, notifica push vía ntfy.sh cuando un upstream lleva ≥3h caído. */
export async function runConvertPoolHealthCheck(env, { fetchImpl = globalThis.fetch } = {}) {
  const upstreams = converterUpstreams(env);
  if (upstreams.length === 0) return;
  const ntfyTopic = typeof env?.NTFY_TOPIC === 'string' ? env.NTFY_TOPIC.trim() : '';
  await checkConvertPoolHealth({ upstreams, fetchImpl, ntfyTopic });
}

/** Render duerme la reserva tras 15 minutos sin visitas y puede tardar un minuto en despertarla, más de lo que espera una petición. Con una
 *  visita cada 5 minutos está lista cuando el Mac se duerme. Al primero no hay que despertarlo: es el Mac. */
export async function wakeBackupConverters(env, { fetchImpl = globalThis.fetch, timeoutMs = 60_000 } = {}) {
  await Promise.allSettled(converterUpstreams(env).slice(1).map(async (base) => {
    const response = await fetchImpl(`${base}/`, { signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel();
  }));
}
