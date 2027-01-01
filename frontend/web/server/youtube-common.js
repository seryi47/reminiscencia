// Utilidades compartidas por las funciones de Vercel del importador de YouTube.
// El navegador solo habla con el mismo origen; las credenciales y la URL del conversor
// permanecen en el servidor.

export const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
]);

export const CONVERTER_API = 'https://api.yttowav.org';
export const CONVERTER_ORIGIN = new URL(CONVERTER_API).origin;
export const MAX_PLAYLIST_ITEMS = 200;
export const MAX_JOB_ID_LENGTH = 200;

/** Lista por defecto del pool de conversores si env.CONVERT_UPSTREAMS está vacío. yttowav sigue como fallback.
 *  Para activar el conversor local del Mac (yt-dlp vía Cloudflare Tunnel), el usuario pone en wrangler.toml:
 *    CONVERT_UPSTREAMS = "https://convert.cometia.es,https://api.yttowav.org"
 *  El Worker prueba el 1º, marca caído 5 min si falla, y usa el siguiente. (2026-12-14, ADR-0045 ampliado). */
export const DEFAULT_CONVERT_UPSTREAMS = Object.freeze([CONVERTER_API]);
export const CONVERT_UPSTREAM_DOWN_TTL_MS = 5 * 60 * 1000;

/** Memoria por isolate de upstreams caídos: `url → until_ms`. Caduca sola; se comparte entre handlers. */
const convertersDown = new Map();

/** Solo para pruebas: olvida el estado de salud memorizado. */
export function resetConverterUpstreamHealth() {
  convertersDown.clear();
}

/** Lista efectiva de upstreams de conversión: env.CONVERT_UPSTREAMS (coma separada) o el default. */
export function converterUpstreams(env = {}) {
  const raw = typeof env?.CONVERT_UPSTREAMS === 'string' ? env.CONVERT_UPSTREAMS : '';
  const list = raw.split(',').map((item) => item.trim().replace(/\/+$/, '')).filter(Boolean);
  return list.length ? list : [...DEFAULT_CONVERT_UPSTREAMS];
}

export function isConverterUpstreamUp(upstream, now = Date.now()) {
  const until = convertersDown.get(upstream);
  if (!until) return true;
  if (until <= now) {
    convertersDown.delete(upstream);
    return true;
  }
  return false;
}

export function markConverterUpstreamDown(upstream, now = Date.now()) {
  convertersDown.set(upstream, now + CONVERT_UPSTREAM_DOWN_TTL_MS);
}

/** Lo que contesta Cloudflare por un ordenador dormido o apagado: su túnel está cerrado. */
export const TUNNEL_DOWN_STATUS = 530;

/** ¿Falla el conversor, y no el vídeo? Entonces hay que probar con el siguiente (ADR-0054). Falla él con un 408, 425 o 429 y del 500 en
 *  adelante, también los códigos propios de Cloudflare, y cuando quien contesta no es él: una página en lugar de su JSON ([answer] null).
 *  Hasta el 2027-01-01 el 530 del Mac dormido contaba como «vídeo rechazado»: no se probaba la reserva y no se podía bajar nada. */
export function converterIsDown(status, answer) {
  return status >= 500 || [408, 425, 429].includes(status) || answer === null || typeof answer !== 'object';
}

/** Snapshot del estado del pool para debugging. Devuelve una lista con un entry por upstream con su url,
 *  si está marcado caído, hasta cuándo, y cuántos ms quedan. Pensado para el endpoint admin de salud. */
export function snapshotConverterUpstreamHealth(upstreams, now = Date.now()) {
  return upstreams.map((url) => {
    const downUntil = convertersDown.get(url) ?? null;
    const up = downUntil === null || downUntil <= now;
    return {
      url,
      up,
      downUntil: up ? null : downUntil,
      msRemaining: up ? 0 : Math.max(0, downUntil - now),
    };
  });
}

/** Racha de fallos consecutivos por upstream (reseteada a 0 tras un check OK). Cuando alcanza
 *  CONVERT_UPSTREAM_ALERT_STREAK, el handler scheduled logea una alerta. Memoria por isolate. */
const convertFailureStreaks = new Map();
export const CONVERT_UPSTREAM_ALERT_STREAK = 3;

/** Comprueba la salud de cada upstream del pool haciendo GET al root path con timeout corto.
 *  Marca caído en el pool si falla y mantiene una racha por upstream. Logea ALERTA cuando racha ≥ 3.
 *  Si env.NTFY_TOPIC está puesta, además lanza una notificación push vía https://ntfy.sh/<topic>
 *  (free, sin registro; user debe suscribirse al mismo topic desde la app ntfy en móvil).
 *  Pensado para el cron horario del Worker. Devuelve el snapshot actualizado. */
export async function checkConvertPoolHealth({ upstreams, fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 10_000, ntfyTopic = '' } = {}) {
  // Health check REAL (ADR-0054 ampliado 2026-12-23): un POST a /api/convert con una URL fija y comprobar que devuelve JSON
  // con `jobId`. Antes solo mirábamos GET `/` → cualquier upstream con una página marketing devolvía 200 aunque el endpoint
  // de conversión estuviera caído (yttowav.org devuelve 403 en /api/convert pero 200 en /, con lo que el pool lo marcaba up).
  // No descargamos el WAV: un `jobId` en segundos ya demuestra que el worker arranca; el ciclo completo lo validan los
  // descargas reales con MIN_USABLE_WAV_BYTES en youtube-download.js.
  const PROBE_URL = 'https://www.youtube.com/watch?v=jNQXAC9IVRw'; // "Me at the zoo", 19 s, público y permanente.
  for (const url of upstreams) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let ok = false;
    try {
      const response = await fetchImpl(`${url.replace(/\/+$/, '')}/api/convert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: PROBE_URL }),
        signal: controller.signal,
      });
      if (response.ok) {
        const body = await response.json().catch(() => null);
        ok = typeof body?.jobId === 'string' && body.jobId.length > 0;
      }
    } catch (_) {
      ok = false;
    } finally {
      clearTimeout(timer);
    }
    if (ok) {
      convertFailureStreaks.delete(url);
      convertersDown.delete(url);
    } else {
      markConverterUpstreamDown(url, now());
      const streak = (convertFailureStreaks.get(url) ?? 0) + 1;
      convertFailureStreaks.set(url, streak);
      if (streak >= CONVERT_UPSTREAM_ALERT_STREAK) {
        console.error(`ALERTA: ${url} down durante ${streak}× check consecutivos`);
        if (ntfyTopic) {
          try {
            await fetchImpl(`https://ntfy.sh/${ntfyTopic}`, {
              method: 'POST',
              headers: {
                'Title': '🚨 Reminiscencia: upstream caído',
                'Priority': 'high',
                'Tags': 'warning',
              },
              body: `${url} lleva ${streak}h sin responder. Revisa Mac + Render dashboard.`,
            });
          } catch (_) { /* no bloquear el cron si ntfy.sh también falla */ }
        }
      }
    }
  }
  return snapshotConverterUpstreamHealth(upstreams, now());
}

/** Solo para pruebas: olvida las rachas de fallos acumuladas. */
export function resetConverterFailureStreaks() {
  convertFailureStreaks.clear();
}

export function converterFailureStreak(url) {
  return convertFailureStreaks.get(url) ?? 0;
}

/** Prefija un jobId con el índice del upstream (0, 1, ...). Si solo hay un upstream, no prefija (compat). */
export function encodeConverterJobId(upstreamIndex, rawJobId, upstreamCount = 1) {
  if (upstreamCount <= 1) return rawJobId;
  return `${upstreamIndex}#${rawJobId}`;
}

/** Decodifica un jobId prefijado. Si no lleva prefijo, asume upstream 0 (compat con jobIds anteriores). */
export function decodeConverterJobId(jobId) {
  if (typeof jobId !== 'string') return { upstreamIndex: 0, rawJobId: '' };
  const match = /^(\d+)#(.+)$/.exec(jobId);
  if (match) return { upstreamIndex: Number(match[1]), rawJobId: match[2] };
  return { upstreamIndex: 0, rawJobId: jobId };
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID = /^[A-Za-z0-9_-]{1,200}$/;
const JOB_ID = /^[A-Za-z0-9_-]{1,200}$/;

export class YoutubeApiError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.name = 'YoutubeApiError';
    this.status = status;
    this.headers = headers;
  }
}

export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  });
}

export function youtubeUrl(value, { playlist = false } = {}) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || !YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase()) || parsed.username || parsed.password) {
    return null;
  }
  if (playlist) {
    if (parsed.hostname === 'youtu.be') return null;
    if (!parsed.searchParams.has('list') || !PLAYLIST_ID.test(parsed.searchParams.get('list') ?? '')) return null;
    return parsed;
  }
  if (parsed.hostname === 'youtu.be') {
    return VIDEO_ID.test(parsed.pathname.slice(1).split('/')[0] ?? '') ? parsed : null;
  }
  if (parsed.pathname === '/watch') {
    return VIDEO_ID.test(parsed.searchParams.get('v') ?? '') ? parsed : null;
  }
  const match = parsed.pathname.match(/^\/(?:shorts|embed)\/([A-Za-z0-9_-]{11})$/);
  return match ? parsed : null;
}

export function videoId(value) {
  const parsed = youtubeUrl(value);
  if (!parsed) return null;
  if (parsed.hostname === 'youtu.be') return parsed.pathname.slice(1).split('/')[0];
  if (parsed.pathname === '/watch') return parsed.searchParams.get('v');
  return parsed.pathname.split('/').pop();
}

export function canonicalVideoUrl(id) {
  return `https://www.youtube.com/watch?v=${id}`;
}

export function validJobId(value) {
  const id = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return id.length > 0 && id.length <= MAX_JOB_ID_LENGTH && JOB_ID.test(id) ? id : null;
}

export function jobIdFrom(data) {
  return validJobId(data?.jobId) || validJobId(data?.id) || validJobId(data?.job?.id);
}

export async function readJson(request, maxBytes = 32 * 1024) {
  const length = Number(request.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) throw new YoutubeApiError(413, 'La petición es demasiado grande.');
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > maxBytes) throw new YoutubeApiError(413, 'La petición es demasiado grande.');
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new YoutubeApiError(400, 'El cuerpo JSON no es válido.');
  }
}

export async function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') throw new YoutubeApiError(504, 'El servicio externo tardó demasiado en responder.');
    throw new YoutubeApiError(503, 'No se ha podido conectar con el servicio externo.');
  } finally {
    clearTimeout(timer);
  }
}

export function upstreamHeaders() {
  return {
    Accept: '*/*',
    'Accept-Encoding': 'gzip, deflate',
    Origin: 'https://www.yttowav.org',
    Referer: 'https://www.yttowav.org/',
    'User-Agent': 'reminiscencia-youtube-importer',
  };
}

export function publicError(error) {
  if (error instanceof YoutubeApiError) return json(error.status, { ok: false, error: error.message }, error.headers);
  console.error('youtube: fallo inesperado', error?.name ?? 'Error');
  return json(500, { ok: false, error: 'No se pudo completar la operación de YouTube.' });
}

const OTHER_VIDEO = 'Prueba con otro vídeo de la misma canción.';
/** Lo que contesta yt-dlp cuando no puede con un vídeo, dicho para quien estaba eligiendo una canción (ADR-0021). Con
 *  `OTHER_VIDEO`, la web prueba sola la siguiente versión si la tiene (`esErrorDeCandidatoEquivocado`). */
const CONVERTER_ERRORS = Object.freeze([
  [/private video|been removed|removed by|terminated|no longer available/i, `Ese vídeo ya no está en YouTube. ${OTHER_VIDEO}`],
  [/video (?:is )?unavailable|video is not available|available in your country/i, `YouTube no deja usar ese vídeo desde aquí. ${OTHER_VIDEO}`],
  // No es cosa del vídeo: YouTube no se fía del servidor de reserva, que es el que queda cuando el Mac está apagado (ADR-0063).
  [/not a bot/i, 'YouTube no deja bajar esa canción desde el servidor ahora mismo. En la app del móvil, con la última versión, sí funciona.'],
  [/sign in to confirm|members-only|join this channel/i, `YouTube pide iniciar sesión para ese vídeo. ${OTHER_VIDEO}`],
  [/audio truncado/i, `Ese vídeo es muy corto o ha llegado cortado. ${OTHER_VIDEO}`],
  // El resto de fallos del programa: su texto (en inglés, con rutas del servidor) no le dice nada a nadie.
  [/^(?:yt-dlp exit|Command ')/i, 'YouTube no ha dejado descargar ese vídeo. Inténtalo otra vez dentro de un rato.'],
]);

/** El motivo tal como lo da el conversor: para los registros, no para la pantalla. */
export function rawUpstreamMessage(data) {
  const message = data?.errorText || data?.error || data?.message;
  return typeof message === 'string' ? message.trim().slice(0, 300) : '';
}

export function safeUpstreamMessage(data) {
  const message = rawUpstreamMessage(data);
  if (!message) return 'El conversor no pudo completar el trabajo.';
  return CONVERTER_ERRORS.find(([pattern]) => pattern.test(message))?.[1] ?? message;
}

export function diagnosticContext(request) {
  const traceId = request.headers.get('x-homeostasia-trace') ?? '';
  const poll = Number(request.headers.get('x-homeostasia-poll'));
  return {
    traceId: /^[a-f0-9-]{32,36}$/i.test(traceId) ? traceId : null,
    requestId: request.headers.get('x-vercel-id')?.slice(0, 100) || null,
    poll: Number.isSafeInteger(poll) && poll > 0 && poll <= 100_000 ? poll : null,
  };
}
