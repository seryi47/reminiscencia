import {
  YoutubeApiError,
  canonicalVideoUrl,
  converterUpstreams,
  diagnosticContext,
  encodeConverterJobId,
  fetchWithTimeout,
  isConverterUpstreamUp,
  jobIdFrom,
  json,
  markConverterUpstreamDown,
  publicError,
  readJson,
  safeUpstreamMessage,
  upstreamHeaders,
  videoId,
  youtubeUrl,
} from './youtube-common.js';

/** Pool de upstreams de conversión con failover (2026-12-14): se prueba el 1º, si falla con red/5xx/429/408 se
 *  marca caído 5 min y se pasa al siguiente. El jobId devuelto va prefijado con el índice del upstream para que
 *  /status y /download lo recuperen. Por defecto solo yttowav (actual). Para añadir más (p. ej. yt-dlp local vía
 *  Cloudflare Tunnel), fijar env.CONVERT_UPSTREAMS = "https://convert.cometia.es,https://api.yttowav.org". */
export async function handleConvert(request, { fetchImpl = globalThis.fetch, env = {} } = {}) {
  const startedAt = Date.now();
  const diagnostic = diagnosticContext(request);
  try {
    if (request.method !== 'POST') throw new YoutubeApiError(405, 'Solo se admite POST.');
    const body = await readJson(request);
    const sourceUrl = youtubeUrl(body?.url);
    if (!sourceUrl) throw new YoutubeApiError(400, 'La URL del vídeo de YouTube no es válida.');
    const canonicalUrl = canonicalVideoUrl(videoId(sourceUrl.href));
    const upstreams = converterUpstreams(env);
    const retryableStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
    let lastError = null;
    for (let index = 0; index < upstreams.length; index += 1) {
      const base = upstreams[index];
      if (!isConverterUpstreamUp(base)) continue;
      try {
        const upstream = await fetchWithTimeout(fetchImpl, `${base}/api/convert`, {
          method: 'POST',
          headers: { ...upstreamHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: canonicalUrl, title: typeof body.title === 'string' ? body.title.slice(0, 200) : '', format: 'wav', quality: 'original' }),
        });
        if (upstream.ok) {
          let data;
          try { data = await upstream.json(); } catch { throw new YoutubeApiError(502, 'El servicio de conversión devolvió una respuesta inválida.'); }
          const rawJobId = jobIdFrom(data);
          if (!rawJobId) throw new YoutubeApiError(502, 'El conversor no devolvió un identificador de trabajo.');
          const jobId = encodeConverterJobId(index, rawJobId, upstreams.length);
          if (diagnostic.traceId) {
            console.info('youtube: conversión aceptada', {
              ...diagnostic, upstream: base, upstreamStatus: upstream.status, durationMs: Date.now() - startedAt,
            });
          }
          return json(200, { jobId });
        }
        // Clasifica: retryable (red/5xx/429) → marca caído + sigue; no-retryable → traduce al cliente.
        let detail = '';
        try {
          const upstreamData = await upstream.clone().json();
          detail = safeUpstreamMessage(upstreamData);
          if (detail === 'El conversor no pudo completar el trabajo.') detail = '';
        } catch (_) { /* respuesta no JSON, sin detalle */ }
        if (retryableStatuses.has(upstream.status)) {
          markConverterUpstreamDown(base);
          // Mensaje al cliente: mantenemos el texto histórico "rechazó la canción" por paridad con el test
          // de regresión; técnicamente es que el upstream no respondió (lo marcamos caído internamente).
          lastError = new YoutubeApiError(
            503,
            `El servicio de conversión rechazó la canción (HTTP ${upstream.status})${detail ? `: ${detail}` : ''}.`,
            upstream.headers.get('retry-after') ? { 'Retry-After': upstream.headers.get('retry-after') } : {},
          );
          continue;
        }
        // Error del vídeo en sí (p. ej. privado, geobloqueado): no es caída de upstream, se devuelve al cliente.
        throw new YoutubeApiError(422, `El servicio de conversión rechazó la canción (HTTP ${upstream.status})${detail ? `: ${detail}` : ''}.`);
      } catch (error) {
        if (error instanceof YoutubeApiError && error.status === 422) throw error;
        // Timeout/red/excepción inesperada: marca caído y sigue con el próximo.
        markConverterUpstreamDown(base);
        lastError = error instanceof YoutubeApiError ? error : new YoutubeApiError(503, `El conversor no responde.`);
      }
    }
    throw lastError ?? new YoutubeApiError(503, 'Ningún conversor disponible ahora mismo.');
  } catch (error) {
    return publicError(error);
  }
}

export function POST(request, env) {
  return handleConvert(request, { fetchImpl: globalThis.fetch, env });
}
