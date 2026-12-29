import {
  YoutubeApiError,
  converterUpstreams,
  decodeConverterJobId,
  fetchWithTimeout,
  publicError,
  upstreamHeaders,
  validJobId,
} from './youtube-common.js';

const MAX_WAV_BYTES = 256 * 1024 * 1024;

// Mínimo razonable de un WAV convertido (ADR-0054 ampliado 2026-12-24).
// Un WAV de música a 44100 Hz stereo 16-bit (el default de yt-dlp con --audio-format wav --audio-quality 0) ocupa
// 176 KB/s. Una canción más corta que ~30 s casi seguro es basura: yt-dlp a veces devuelve exit 0 con el stream
// truncado (visto hoy con una playlist completa: la mitad salía como WAVs de 3-14 s aunque el vídeo durara 4 min).
// Umbral: 5 MB → ~30 s a 44.1k/stereo, o ~90 s a 22k/mono. El convert-server del Mac ya valida duración con ffprobe
// antes de marcar `completed` (fix primario); éste es la segunda red por si el upstream se la salta.
const MIN_USABLE_WAV_BYTES = 5 * 1024 * 1024;

async function readPrefix(body, length) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const prefix = [];
  let size = 0;
  try {
    while (size < length) {
      const next = await reader.read();
      if (next.done) break;
      const bytes = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value);
      prefix.push(bytes);
      size += bytes.length;
    }
  } finally {
    // No esperamos a cancel(): la otra rama de tee() es la respuesta que se transmite al cliente.
    reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(Math.min(size, length));
  let offset = 0;
  for (const bytes of prefix) {
    const count = Math.min(bytes.length, out.length - offset);
    if (count <= 0) break;
    out.set(bytes.subarray(0, count), offset);
    offset += count;
  }
  return out;
}

function validWavPrefix(prefix) {
  return prefix.length >= 12
    && String.fromCharCode(...prefix.subarray(0, 4)) === 'RIFF'
    && String.fromCharCode(...prefix.subarray(8, 12)) === 'WAVE';
}

export async function handleDownload(request, { fetchImpl = globalThis.fetch, env = {} } = {}) {
  try {
    if (request.method !== 'GET') throw new YoutubeApiError(405, 'Solo se admite GET.');
    // 2026-12-14: decodifica el jobId antes de validar (el separador `#` no pasa el regex). Compat con jobIds
    // sin prefijo (asume índice 0 → yttowav).
    const rawInput = new URL(request.url).searchParams.get('jobId');
    const { upstreamIndex, rawJobId: decoded } = decodeConverterJobId(typeof rawInput === 'string' ? rawInput : '');
    const rawJobId = validJobId(decoded);
    if (!rawJobId) throw new YoutubeApiError(400, 'El identificador de trabajo no es válido.');
    const upstreams = converterUpstreams(env);
    const base = upstreams[upstreamIndex] ?? upstreams[0];
    if (!base) throw new YoutubeApiError(502, 'No hay conversores configurados.');
    const baseOrigin = new URL(base).origin;

    const statusResponse = await fetchWithTimeout(fetchImpl, `${base}/api/status?jobId=${encodeURIComponent(rawJobId)}`, { headers: upstreamHeaders() });
    if (!statusResponse.ok) throw new YoutubeApiError(502, 'No se pudo consultar el archivo convertido.');
    let status;
    try { status = await statusResponse.json(); } catch { throw new YoutubeApiError(502, 'El conversor devolvió un estado inválido.'); }
    const state = typeof status?.status === 'string' ? status.status.toLowerCase() : '';
    if (state !== 'completed' && state !== 'done' && !status?.downloadUrl && !status?.downloadPath && !status?.url) {
      throw new YoutubeApiError(409, 'La conversión todavía no está terminada.');
    }

    const candidate = status.downloadUrl || status.downloadPath || status.url || `/api/download/?jobId=${encodeURIComponent(rawJobId)}`;
    const downloadUrl = new URL(candidate, base);
    if (downloadUrl.origin !== baseOrigin) throw new YoutubeApiError(502, 'El conversor devolvió una dirección de descarga no válida.');
    const upstream = await fetchWithTimeout(fetchImpl, downloadUrl.href, { headers: upstreamHeaders() }, 180_000);
    if (!upstream.ok || !upstream.body) throw new YoutubeApiError(502, 'No se pudo descargar el WAV convertido.');
    const declared = Number(upstream.headers.get('content-length'));
    if (!(declared >= MIN_USABLE_WAV_BYTES && declared <= MAX_WAV_BYTES)) {
      throw new YoutubeApiError(502, 'El WAV descargado no tiene un tamaño válido.');
    }
    const [probe, stream] = upstream.body.tee();
    const prefix = await readPrefix(probe, 12);
    if (!validWavPrefix(prefix)) throw new YoutubeApiError(502, 'El conversor no devolvió un WAV válido.');
    // El audio pasa sin que lo toque el código, y con su tamaño. Contarlo trozo a trozo gastaba unos 500 ms de CPU por canción
    // y Cloudflare corta la respuesta al pasarse, sin dar error: el 2026-12-29 llegaron a medias 6 de 8 descargas seguidas, y
    // una canción cortada parece una canción más corta. Con el tamaño declarado, un corte es un error que se ve y se reintenta.
    const whole = typeof globalThis.FixedLengthStream === 'function' ? stream.pipeThrough(new globalThis.FixedLengthStream(declared)) : stream;
    return new Response(whole, {
      status: 200,
      headers: {
        'Content-Type': 'audio/wav',
        'Content-Length': String(declared),
        'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="${rawJobId}.wav"`,
      },
    });
  } catch (error) {
    return publicError(error);
  }
}

export function GET(request, env) {
  return handleDownload(request, { fetchImpl: globalThis.fetch, env });
}
