// Regla común de «posible duplicado» (ADR-0026), igual que el backend (backend/sonidos/duplicados.py) y la APK
// (mobile/lib/duplicates.dart). Los datos (pliegue de letras, etiquetas entre paréntesis o corchetes y marcas de
// featuring) y los casos de prueba están en tests/contrato/duplicados.json, que comprueba
// tests/web-unit/duplicados.test.mjs. Sin DOM: lo usa la hoja «Subir canciones» antes de poner archivos en la cola.
//
// Dos canciones son un posible duplicado si su título normalizado es igual y no está vacío y, además: si las dos tienen
// duración (un número mayor que 0), se diferencian como mucho en DUPLICATE_TOLERANCE_S segundos; si a alguna le falta,
// su artista normalizado es igual. El título de una también vale si es «artista título» de la otra (ADR-0032): entonces
// solo cuenta la duración. Solo avisa: nunca impide subir.

import { foldText, FOLD_FROM, FOLD_TO, formatDuration } from './catalog.js';

export const DUPLICATE_TOLERANCE_S = 2;
/** Tabla ADAPTATIVA (ADR-0026 ampliado, 2026-12-23): la tolerancia en segundos crece con la duración MÁS CORTA de
 * las dos canciones, para pillar remasters de 3-5 s en temas largos. toleranceForDuration() consulta la tabla. */
export const DUPLICATE_TOLERANCE_ADAPTIVE = Object.freeze([
  [180, 2],
  [300, 3],
  [Infinity, 5],
]);
/** Separadores de nombres en un crédito de artista (2026-12-23): «A, B & C y D» → {a, b, c, d}. Los símbolos no
 * necesitan espacios; las palabras sí (van en medio del nombre). Igual que la regla de títulos (ADR-0032). */
export const CREDIT_SIGNS = Object.freeze([',', '&', '+', '/']);
export const CREDIT_WORDS = Object.freeze(['y', 'x', 'e', 'and', 'vs', 'feat', 'ft', 'featuring', 'con', 'with']);
// El pliegue de letras es el mismo que el de la búsqueda (js/catalog.js, ADR-0028).
export { FOLD_FROM, FOLD_TO };
/** Contenido de un paréntesis o corchete que se quita del título («(Official Video)», «[HD]», «(Letra)»…). */
export const DUPLICATE_TAGS = Object.freeze([
  'official video',
  'official music video',
  'official animated music video',
  'official animated video',
  'animated music video',
  'official mv',
  'mv',
  'official audio',
  'official lyric video',
  'official visualizer',
  'lyric video',
  'lyrics video',
  'video lyric',
  'video lyrics',
  'video oficial',
  'videoclip oficial',
  'videoclip',
  'video',
  'audio oficial',
  'audio',
  'letra',
  'con letra',
  'lyrics',
  'lyric',
  'visualizer',
  'hd',
  'hq',
  '4k',
]);
export const FEATURING_MARKS = Object.freeze(['ft', 'feat', 'featuring']);
/** Dentro de un grupo `(...)`, además de ft/feat/featuring cuentan como featuring los enlaces en español/inglés
 *  «con» y «with». NO se añaden a FEATURING_MARKS top-level porque cortarían títulos legítimos tipo
 *  «Hablando con Dios». Ampliación 2026-12-24 tras ver «Stay (con Mikky Ekko)» o «Blue Lights (con Dosseh)»
 *  pasar como «nuevas» en Transferir música aunque la biblioteca tuviera «Stay» / «Blue Lights» ya. */
export const FEATURING_IN_GROUPS = Object.freeze(['ft', 'feat', 'featuring', 'con', 'with']);
/** Palabras-ruido sueltas: si TODAS las palabras del grupo están aquí, el grupo se elimina, aunque la frase
 *  completa no coincida con ninguna etiqueta (p. ej. «(Official Video - Clean Version)» → `official`+`video`+
 *  `clean`+`version` son todas ruido → se tira). Ampliación 2026-12-24. «Live», «Remix», «Acoustic» NO entran
 *  aquí porque sí cambian la grabación. */
export const GROUP_NOISE_WORDS = Object.freeze([
  'official', 'oficial', 'video', 'videoclip', 'music', 'mv', 'lyric', 'lyrics', 'audio', 'letra', 'con', 'con',
  'visualizer', 'hd', 'hq', '4k', 'clean', 'version', 'edit', 'original', 'animated',
]);

const TAGS = new Set(DUPLICATE_TAGS);
const FEATURING = new Set(FEATURING_MARKS);
const FEATURING_IN_GROUPS_SET = new Set(FEATURING_IN_GROUPS);
const NOISE_WORDS = new Set(GROUP_NOISE_WORDS);
const SIGNS = /[^\p{L}\p{N}]+/gu;
const GROUP = /[([]([^()[\]]*)[)\]]/g;
const fold = (text) => foldText(typeof text === 'string' ? text : '');

const words = (text) => text.replace(SIGNS, ' ').split(' ').filter(Boolean);

/**
 * Recuerda lo ya normalizado: comparar una canción con toda la biblioteca pide los mismos textos una y otra vez, y en el
 * Worker esa CPU está contada (dos pasadas a 715 canciones, en frío: de 19 ms a 10). Al llenarse se vacía.
 */
function remembering(normalize, max = 10_000) {
  const seen = new Map();
  return (text) => {
    if (typeof text !== 'string') return normalize(text);
    let value = seen.get(text);
    if (value === undefined) {
      value = normalize(text);
      if (seen.size >= max) seen.clear();
      seen.set(text, value);
    }
    return value;
  };
}

/** Título comparable: sin mayúsculas, acentos, signos, etiquetas como «(Official Video)» ni featuring. */
export const normalizeDuplicateTitle = remembering((title) => {
  const grouped = fold(title).replace(GROUP, (_, inner) => {
    const parts = words(inner);
    if (parts.length === 0) return ' ';
    if (TAGS.has(parts.join(' '))) return ' ';
    if (FEATURING_IN_GROUPS_SET.has(parts[0])) return ' ';
    if (parts.every((w) => NOISE_WORDS.has(w))) return ' ';
    return ` ${inner} `;
  });
  const parts = words(grouped);
  const cut = parts.findIndex((word, index) => index > 0 && FEATURING.has(word));
  return (cut === -1 ? parts : parts.slice(0, cut)).join(' ');
});

/** Artista comparable: sin mayúsculas, acentos ni signos, con espacios simples. */
export const normalizeDuplicateArtist = remembering((artist) => words(fold(artist)).join(' '));

const _CREDIT_SIGNS_RE = new RegExp(`\\s*[${CREDIT_SIGNS.map((s) => s.replace(/[\\.*+?()|[\]{}]/g, '\\$&')).join('')}]\\s*`, 'g');
const _CREDIT_WORDS_RE = new RegExp(`\\s+(?:${CREDIT_WORDS.join('|')})\\s+`, 'g');

/** Los nombres independientes de un crédito de artista (ADR-0026 ampliado, 2026-12-23): «Rihanna, Mikky Ekko»
 * → Set{'rihanna', 'mikky ekko'}. Si el split por separadores no deja nada (p.ej. el artista es «X» y «x» es un
 * separador), se devuelve el artista entero normalizado como único nombre. */
export function artistCredits(artist) {
  const full = normalizeDuplicateArtist(artist);
  if (!full) return new Set();
  const result = new Set();
  for (const part of fold(artist).split(_CREDIT_SIGNS_RE)) {
    for (const name of ` ${part} `.split(_CREDIT_WORDS_RE)) {
      const normalized = words(name).join(' ');
      if (normalized) result.add(normalized);
    }
  }
  return result.size > 0 ? result : new Set([full]);
}

/** ¿Los créditos de los dos comparten algún nombre? Dos vacíos → true (misma política de antes); uno vacío → false. */
export function artistCreditsOverlap(a, b) {
  const ca = artistCredits(a);
  const cb = artistCredits(b);
  if (ca.size === 0 && cb.size === 0) return true;
  if (ca.size === 0 || cb.size === 0) return false;
  for (const name of ca) if (cb.has(name)) return true;
  return false;
}

/** Tolerancia adaptativa en segundos para la MÁS CORTA de las dos duraciones (2026-12-23). */
export function toleranceForDuration(durationS) {
  if (!Number.isFinite(durationS) || durationS <= 0) return DUPLICATE_TOLERANCE_ADAPTIVE[0][1];
  for (const [upper, tolerance] of DUPLICATE_TOLERANCE_ADAPTIVE) {
    if (durationS < upper) return tolerance;
  }
  return DUPLICATE_TOLERANCE_ADAPTIVE[DUPLICATE_TOLERANCE_ADAPTIVE.length - 1][1];
}

const durationOf = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);

/** El id de vídeo de YouTube de donde salió una canción (ADR-0026 ampliado, 2026-12-23), o cadena vacía. Campo
 * top-level `youtubeVideoId` (o `youtube_video_id` en el catálogo publicado). */
function youtubeId(song) {
  const value = song?.youtubeVideoId ?? song?.youtube_video_id;
  return typeof value === 'string' ? value.trim() : '';
}

/** «artista título» normalizado (ADR-0032), para comparar con un archivo «Artista - Título»; '' si falta alguno. */
export function titleWithArtist(song) {
  const artist = normalizeDuplicateArtist(song?.artist);
  const title = normalizeDuplicateTitle(song?.title);
  return artist !== '' && title !== '' ? `${artist} ${title}` : '';
}

/**
 * ¿Parecen la misma canción? a y b: { title, artist, durationS } (durationS puede faltar o ser null).
 * Los títulos coinciden si sus normalizados son iguales y no vacíos (sin las dos duraciones decide el artista), o si el
 * de una es «artista título» de la otra («Bad Bunny - Monaco.mp3» frente a «Monaco» de «Bad Bunny»; ADR-0032), y
 * entonces el artista ya coincide: solo cuenta la duración, si están las dos.
 */
export function isPossibleDuplicate(a, b) {
  // Dedup «duro» por videoId de YouTube: si ambos lo tienen y coinciden, es la misma canción (2026-12-23).
  const ytA = youtubeId(a);
  const ytB = youtubeId(b);
  if (ytA && ytB && ytA === ytB) return true;
  const titleA = normalizeDuplicateTitle(a?.title);
  const titleB = normalizeDuplicateTitle(b?.title);
  const sameTitle = titleA !== '' && titleA === titleB;
  const crossed = (titleA !== '' && titleA === titleWithArtist(b)) || (titleB !== '' && titleB === titleWithArtist(a));
  if (!sameTitle && !crossed) return false;
  const da = durationOf(a?.durationS);
  const db = durationOf(b?.durationS);
  if (da !== null && db !== null) {
    const tolerance = toleranceForDuration(Math.min(da, db));
    return Math.abs(da - db) <= tolerance;
  }
  return crossed || artistCreditsOverlap(a?.artist, b?.artist);
}

/**
 * Para cada archivo de [batch] ({ title, artist, durationS }), su primer parecido: antes una canción de [library]; si
 * no, un archivo anterior de la misma tanda. Devuelve [{ index, match, inBatch }] solo de los que se parecen a algo.
 */
export function findUploadDuplicates(batch, library) {
  const found = [];
  batch.forEach((candidate, index) => {
    const inLibrary = library.find((song) => isPossibleDuplicate(candidate, song));
    if (inLibrary) {
      found.push({ index, match: inLibrary, inBatch: false });
      return;
    }
    const earlier = batch.slice(0, index).find((other) => isPossibleDuplicate(candidate, other));
    if (earlier) found.push({ index, match: earlier, inBatch: true });
  });
  return found;
}

/** «Parece que ya está en la biblioteca: «X» (3:21). ¿Subirla igualmente?» (sin la duración si no se conoce). */
export function duplicateMessage({ match, inBatch }) {
  const duration = durationOf(match?.durationS);
  const when = duration === null ? '' : ` (${formatDuration(duration)})`;
  const where = inBatch ? 'Parece repetida en esta subida' : 'Parece que ya está en la biblioteca';
  return `${where}: «${match?.title ?? ''}»${when}. ¿Subirla igualmente?`;
}
