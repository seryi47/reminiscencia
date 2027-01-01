import {
  TUNNEL_DOWN_STATUS,
  YoutubeApiError,
  converterUpstreams,
  decodeConverterJobId,
  diagnosticContext,
  fetchWithTimeout,
  json,
  markConverterUpstreamDown,
  publicError,
  rawUpstreamMessage,
  safeUpstreamMessage,
  upstreamHeaders,
  validJobId,
} from './youtube-common.js';

export async function handleStatus(request, { fetchImpl = globalThis.fetch, env = {} } = {}) {
  const startedAt = Date.now();
  const diagnostic = diagnosticContext(request);
  let upstreamStatus = null;
  try {
    if (request.method !== 'GET') throw new YoutubeApiError(405, 'Solo se admite GET.');
    // 2026-12-14: el jobId puede venir prefijado con el índice del upstream (encodeConverterJobId en /convert).
    // Decodificamos ANTES de validar porque validJobId rechaza el `#` del prefijo; validamos el rawJobId tras
    // separar. Compat con jobIds sin prefijo (asume índice 0).
    const rawInput = new URL(request.url).searchParams.get('jobId');
    const { upstreamIndex, rawJobId: decoded } = decodeConverterJobId(typeof rawInput === 'string' ? rawInput : '');
    const rawJobId = validJobId(decoded);
    if (!rawJobId) throw new YoutubeApiError(400, 'El identificador de trabajo no es válido.');
    const upstreams = converterUpstreams(env);
    const base = upstreams[upstreamIndex] ?? upstreams[0];
    if (!base) throw new YoutubeApiError(502, 'No hay conversores configurados.');
    const upstream = await fetchWithTimeout(fetchImpl, `${base}/api/status?jobId=${encodeURIComponent(rawJobId)}`, { headers: upstreamHeaders() });
    upstreamStatus = upstream.status;
    if (!upstream.ok) {
      // El ordenador que la estaba haciendo se ha dormido: no se sabe cuándo volverá. Con un 404 la app y la web, también las versiones
      // de antes, crean otro trabajo, y al estar este marcado como caído lo hace el siguiente conversor.
      if (upstream.status === TUNNEL_DOWN_STATUS) markConverterUpstreamDown(base);
      if (upstream.status === 404 || upstream.status === TUNNEL_DOWN_STATUS) {
        throw new YoutubeApiError(404, 'La conversión ya no está disponible.');
      }
      throw new YoutubeApiError(502, 'No se pudo consultar el estado de la conversión.');
    }
    let data;
    try { data = await upstream.json(); } catch { throw new YoutubeApiError(502, 'El conversor devolvió un estado inválido.'); }
    const status = typeof data?.status === 'string' ? data.status.toLowerCase().slice(0, 40) : '';
    if (status === 'error' || status === 'failed') {
      logStatus(diagnostic, {
        upstreamStatus,
        status: 'error',
        detail: rawUpstreamMessage(data),
        durationMs: Date.now() - startedAt,
      });
      return json(200, { status: 'error', error: safeUpstreamMessage(data) });
    }
    // Algunas respuestas del conversor anuncian el trabajo terminado solo
    // mediante la URL de descarga, como hace el script Python de escritorio.
    const hasDownload = Boolean(data?.downloadUrl || data?.downloadPath || data?.url);
    if (!status && !hasDownload) throw new YoutubeApiError(502, 'El conversor devolvió un estado inválido.');
    const queuePosition = safeMetric(data?.queuePosition);
    const queueLength = safeMetric(data?.queueLength);
    const progress = safeProgress(data?.progress);
    const normalizedStatus = status === 'completed' || status === 'done' || hasDownload ? 'completed' : status || 'processing';
    logStatus(diagnostic, {
      upstreamStatus,
      status: normalizedStatus,
      queuePosition,
      queueLength,
      progress,
      durationMs: Date.now() - startedAt,
    });
    return json(200, {
      status: normalizedStatus,
      ...(queuePosition === null ? {} : { queuePosition }),
      ...(queueLength === null ? {} : { queueLength }),
      ...(progress === null ? {} : { progress }),
    });
  } catch (error) {
    if (diagnostic.traceId) {
      console.warn('youtube: fallo al consultar estado', {
        ...diagnostic,
        upstreamStatus,
        errorStatus: error?.status ?? null,
        errorName: error?.name ?? 'Error',
        durationMs: Date.now() - startedAt,
      });
    }
    return publicError(error);
  }
}

function safeMetric(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000 ? value : null;
}

function safeProgress(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : null;
}

function logStatus(diagnostic, details) {
  if (!diagnostic.traceId) return;
  if (diagnostic.poll !== 1 && diagnostic.poll % 10 !== 0 && details.status !== 'completed' && details.status !== 'error') return;
  console.info('youtube: estado de conversión', {
    ...diagnostic,
    ...details,
  });
}

export function GET(request, env) {
  return handleStatus(request, { fetchImpl: globalThis.fetch, env });
}
