// ¿Se puede usar este vídeo de YouTube desde España? (ADR-0021)
//
// La búsqueda la hace un servidor de Estados Unidos (Netlify), así que YouTube le ofrece también vídeos que solo se ven
// allí: salían en la lista y, al elegirlos, la descarga fallaba siempre con «Video unavailable». Este Worker corre cerca
// de quien busca, así que antes de enseñar los resultados pregunta a YouTube por cada uno, con la consulta más pequeña
// que admite (menos de 2 KB), y los que no se pueden usar no salen.
//
// Ante la duda, el resultado se queda: es peor esconder una canción buena que enseñar una que falle.

const PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const FIELDS = 'playabilityStatus.status,playabilityStatus.reason,microformat.playerMicroformatRenderer.availableCountries';
// `hl: 'en'`: el motivo llega siempre con el mismo texto. La versión del cliente no importa (contesta igual con una de 2023).
const CLIENT = Object.freeze({ clientName: 'WEB', clientVersion: '2.20261220.01.00', hl: 'en', gl: 'ES' });
const COUNTRY = 'ES';
/** Tope para todas las preguntas juntas: buscar no puede ir despacio por esto. Lo normal son 100-300 ms. */
export const AVAILABILITY_TIMEOUT_MS = 2_500;

/**
 * ¿Dice YouTube con claridad que el vídeo no se puede usar aquí? Manda la lista de países, si viene. Sin ella, solo cuenta
 * el motivo «unavailable»: a los vídeos buenos les contesta a un servidor «Sign in to confirm you're not a bot», o que hay
 * que volver a cargar la página, y eso no significa que falten.
 */
export function isUnavailable(data) {
  const countries = data?.microformat?.playerMicroformatRenderer?.availableCountries;
  if (Array.isArray(countries) && countries.length > 0) return !countries.includes(COUNTRY);
  const { status, reason } = data?.playabilityStatus ?? {};
  return (status === 'UNPLAYABLE' || status === 'ERROR')
    && /unavailable|no longer available|removed|terminated/i.test(String(reason ?? ''));
}

async function askYoutube(videoId, fetchImpl, signal) {
  const response = await fetchImpl(PLAYER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-FieldMask': FIELDS },
    body: JSON.stringify({ context: { client: CLIENT }, videoId }),
    signal,
  });
  const data = await response.json();
  return response.ok && isUnavailable(data);
}

/** Los mismos resultados, en el mismo orden, sin los que YouTube no deja usar aquí. Si falla la pregunta, se quedan. */
export async function withoutUnavailable(items, { fetchImpl = globalThis.fetch, timeoutMs = AVAILABILITY_TIMEOUT_MS } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  const gone = await Promise.all(items.map((item) => askYoutube(item?.id, fetchImpl, signal).catch(() => false)));
  const usable = items.filter((_, index) => !gone[index]);
  // Si no quedara ninguno, lo raro es la respuesta de YouTube y no las canciones: se enseñan todas.
  return usable.length > 0 ? usable : items;
}
