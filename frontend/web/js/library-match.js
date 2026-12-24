// Regla común (web + APK) de «¿esta pista de Spotify ya está en mi biblioteca?» para el panel de «Transferir música»
// (ADR-0046). Datos y casos en tests/contrato/biblioteca-match.json; el espejo en la APK es mobile/lib/library_match.dart.
//
// Es MÁS TOLERANTE que la regla de duplicados (ADR-0026) a propósito: su objetivo es NO contar como «falta» una canción
// que ya tienes por diferencias menores de metadatos (un «Remastered» en el título, un «feat.» de más en el artista o unos
// segundos de duración). Parte del título ya normalizado de duplicados (sin ruido tipo «(Official Video)» ni «feat») y,
// encima, quita las etiquetas NEUTRAS (remaster, radio edit… = la misma grabación) pero CONSERVA las de versión (live,
// remix, acústico…), que sí son otra grabación. Coincide si la clave de título es igual y no vacía y, además: si ambos
// artistas se conocen, deben solaparse; si a alguno le falta, decide la duración (±tolerancia) o, sin ella, basta el título.

import { normalizeDuplicateTitle, normalizeDuplicateArtist } from './duplicates.js';

export const LIBRARY_MATCH_TOLERANCE_S = 8;
/** Tolerancia MÁS AMPLIA para cuando ya hay señal fuerte (cross ADR-0032 o fuzzy). Los vídeos de YouTube
 *  llevan casi siempre intro/outro gráfico que añade 10-45 s al audio puro (ej. «Adele - Skyfall (Official
 *  Lyric Video)» = 290 s vs audio 254 s). Si ya cruzó por «Artista + Título» exacto o por tokens de
 *  contenido, la diferencia de duración por sí sola NO debe romper el match; solo rompe si la asimetría
 *  es muy grande (p. ej. un live de 7 min vs 4 min de estudio). Ampliación 2026-12-24. */
export const LIBRARY_MATCH_TOLERANCE_LAX_S = 45;

/** Etiquetas que NO cambian la grabación: se quitan de la clave de título para que «Clocks (Remastered)» = «Clocks». */
export const NEUTRAL_VERSION_TAGS = Object.freeze([
  'remaster',
  'remastered',
  'remasterizado',
  'remasterizada',
  'remastered version',
  'radio edit',
  'radio version',
  'single version',
  'album version',
  'original mix',
]);

const FEATURING = new Set(['ft', 'feat', 'featuring', 'con', 'with']);
const YEAR = '(?:19|20)\\d\\d';
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Palabras que NO aportan al matching fuzzy (ruido residual, artículos, preposiciones). Se quitan de la bolsa de
 *  tokens antes de calcular el solape. Si queda poca cosa, el matcher cae a la regla estricta. */
const FUZZY_STOPWORDS = new Set([
  // Ruido YouTube superviviente a la normalización de duplicados:
  'official', 'oficial', 'video', 'videoclip', 'music', 'mv', 'lyric', 'lyrics', 'audio', 'letra',
  'visualizer', 'hd', 'hq', '4k', 'clean', 'version', 'edit', 'original', 'animated', 'live', 'remaster',
  'remastered', 'remasterizado', 'remasterizada', 'radio', 'single', 'album', 'mix', 'bonus', 'track',
  'disco', 'completo', 'full', 'teaser', 'trailer',
  // Artículos/preposiciones es/en:
  'de', 'del', 'la', 'las', 'el', 'los', 'un', 'una', 'y', 'o', 'a', 'al', 'en', 'the', 'a', 'an', 'of',
  'and', 'or', 'to', 'in',
]);

/** Tags de versión que cambian la grabación (NO son la misma pista). Si aparecen en un lado y en el otro no,
 *  es otra versión y el matcher debe decir false antes incluso del fuzzy. */
const VERSION_CHANGING_TAGS = new Set([
  'live', 'directo', 'vivo', 'concierto', 'concert', 'unplugged', 'session', 'sesion',
  'acoustic', 'acustico', 'acustica',
  'remix', 'rmx', 'bootleg', 'flip', 'mashup', 'dub',
  'instrumental', 'karaoke',
  'cover', 'tribute', 'tributo',
  'acapella', 'acappella',
  'demo',
  'extended',
  'nightcore', 'slowed', 'sped',
]);

/** Extrae los tags de versión presentes en el título normalizado (bolsa, para comparar asimetría entre dos pistas). */
function versionTagsIn(title) {
  if (!title) return new Set();
  const key = normalizeDuplicateTitle(title); // preserva paréntesis cuyo contenido no es tag ni featuring (ej. "Song Remix")
  const out = new Set();
  for (const w of key.split(' ')) if (VERSION_CHANGING_TAGS.has(w)) out.add(w);
  return out;
}

/** Tokens de contenido (>2 letras, no ruido, no stopword) de un título o artista normalizados. */
function contentTokens(text) {
  if (!text) return new Set();
  const t = libraryTitleKey(text); // reutiliza la normalización estricta
  const out = new Set();
  for (const w of t.split(' ')) {
    if (!w) continue;
    if (w.length < 3 && !/^\d+$/.test(w)) continue; // mantiene "2" si es número; descarta letras sueltas
    if (FUZZY_STOPWORDS.has(w)) continue;
    out.add(w);
  }
  return out;
}

/** ¿Hay solape fuzzy? El conjunto PEQUEÑO debe estar contenido en el GRANDE en ≥ minOverlap, con al menos
 *  minShared tokens compartidos. Las pistas de 1 token real (p. ej. «Yelo») las resuelve el matcher estricto
 *  o el cross ADR-0032, no el fuzzy — aquí exigimos siempre ≥2. */
function fuzzySubsetOverlap(a, b, { minOverlap = 0.75, minShared = 2 } = {}) {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size < minShared) return { ok: false, shared: 0, ratio: 0 };
  // Igualdad exacta O subcadena de 4+ chars: «kase» ↔ «kaseo», «lllama» ↔ «llama», etc.
  const inBig = (t) => {
    if (big.has(t)) return true;
    if (t.length < 4) return false;
    for (const b of big) if (b.length >= 4 && (b.includes(t) || t.includes(b))) return true;
    return false;
  };
  let shared = 0;
  for (const t of small) if (inBig(t)) shared += 1;
  const ratio = shared / small.size;
  return { ok: shared >= minShared && ratio >= minOverlap, shared, ratio };
}

/**
 * Clave de título para comparar presencia en biblioteca: la normalización de duplicados (minúsculas, sin acentos, sin ruido
 * tipo «(Official Video)» ni «feat») y, encima, quitar las etiquetas NEUTRAS (remaster, radio edit…) con un año pegado si lo
 * llevan («Remastered 2011»), PERO conservando las de versión (live, remix…), que distinguen la grabación. Se quita solo la
 * etiqueta neutra, no el grupo entero, para no tirar un «Live» que vaya junto a un «Remastered» (p. ej. «Live Remastered»).
 */
export function libraryTitleKey(title) {
  let key = normalizeDuplicateTitle(title);
  for (const tag of [...NEUTRAL_VERSION_TAGS].sort((a, b) => b.length - a.length)) {
    // La etiqueta como palabra(s) completas, con un año opcional pegado delante o detrás («2011 Remaster», «Remaster 2011»).
    const re = new RegExp(`(?:^|\\s)(?:${YEAR}\\s+)?${escapeRe(tag)}(?:\\s+${YEAR})?(?=\\s|$)`, 'g');
    key = key.replace(re, ' ');
  }
  return key.replace(/\s+/g, ' ').trim();
}

const artistTokens = (artist) =>
  normalizeDuplicateArtist(artist).split(' ').filter((word) => word && !FEATURING.has(word));

const isSubset = (x, y) => x.every((token) => y.includes(token));
const sameArtistSet = (x, y) => x.length === y.length && isSubset(x, y) && isSubset(y, x);
const durationOf = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);

/**
 * ¿Esta pista ya está en la biblioteca? a y b: { title, artist, durationS, youtubeVideoId? }. Simétrica.
 * - mismo videoId YT (si ambos lo tienen) → misma canción, sin más (ADR-0046 ampliado, 2026-12-23);
 * - clave de título igual y no vacía (obligatorio);
 * - si ambos artistas se conocen:
 *   · el MISMO artista (mismos tokens) → es la misma grabación aunque la duración difiera (p. ej. un «radio edit»);
 *   · artistas que SOLO se solapan (uno es «feat» del otro) → solo cuenta si la duración cuadra (±tolerancia), para no
 *     confundir dos canciones distintas del mismo título donde el artista suelto es un colaborador de la otra;
 *   · artistas claramente distintos → no es la misma;
 * - si a alguno le falta el artista, decide la duración (±tolerancia) y, sin duración, basta el título.
 */
export function isSameLibraryTrack(a, b) {
  // Dedup «duro» por videoId YT: si ambos lo tienen y coinciden, es LA MISMA — se salta la regla tolerante.
  const ida = a?.youtubeVideoId ?? a?.youtube_video_id ?? '';
  const idb = b?.youtubeVideoId ?? b?.youtube_video_id ?? '';
  if (ida && ida === idb) return true;
  const keyA = libraryTitleKey(a?.title);
  const keyB = libraryTitleKey(b?.title);
  if (keyA === '') return false;
  const sameTitle = keyA === keyB;
  const keyBExp = (b?.artist ?? '').length > 0 ? libraryTitleKey(`${b.artist} ${b?.title}`) : '';
  const keyAExp = (a?.artist ?? '').length > 0 ? libraryTitleKey(`${a.artist} ${a?.title}`) : '';
  const crossA = keyBExp !== '' && keyA === keyBExp;
  const crossB = keyAExp !== '' && keyB === keyAExp;
  const da = durationOf(a?.durationS);
  const db = durationOf(b?.durationS);
  const durationOk = da !== null && db !== null ? Math.abs(da - db) <= LIBRARY_MATCH_TOLERANCE_S : null;
  const durationOkLax = da !== null && db !== null ? Math.abs(da - db) <= LIBRARY_MATCH_TOLERANCE_LAX_S : null;

  if (sameTitle || crossA || crossB) {
    if (!sameTitle && (crossA || crossB)) return durationOkLax ?? true;
    const ta = artistTokens(a?.artist);
    const tb = artistTokens(b?.artist);
    if (ta.length > 0 && tb.length > 0) {
      if (sameArtistSet(ta, tb)) return true;
      if (!(isSubset(ta, tb) || isSubset(tb, ta))) return false;
      return durationOk ?? true;
    }
    return durationOk ?? true;
  }

  // Antes del fuzzy, descartar por asimetría de tags de versión: si un lado tiene «live/remix/acoustic/…» y
  // el otro no → es otra grabación, aunque el nombre base coincida.
  const vtA = versionTagsIn(a?.title);
  const vtB = versionTagsIn(b?.title);
  if (vtA.size !== vtB.size) return false;
  for (const t of vtA) if (!vtB.has(t)) return false;

  // Segunda puerta: matching FUZZY por tokens de contenido (ampliación 2026-12-24). Separamos título y artista
  // para no confundir dos canciones distintas del MISMO artista: EXIGIMOS ≥2 tokens de TÍTULO compartidos (no
  // basta solo el nombre del artista en el título, que es lo que pasaba con «Eminem - Fall» vs «Eminem - The
  // Monster»: compartían «eminem» y daban match falso). Y ≥1 token de ARTISTA compartido para que no se cruce
  // una canción con otra del mismo título pero otro artista. Casos con título de 1 token (p. ej. «Cálmate»)
  // los resuelve el matcher estricto o el cross ADR-0032, no el fuzzy.
  const titleARaw = contentTokens(a?.title);
  const titleBRaw = contentTokens(b?.title);
  const artistA = contentTokens(a?.artist);
  const artistB = contentTokens(b?.artist);
  // Quitamos del título los tokens que coincidan (o sean subcadena de 4+ chars) con alguno de los nombres de artista.
  // Así «Eladio Carrión - Mbappe» y «Eladio Carrión - Si La Calle Llama» dejan de compartir {eladio, carrion} en
  // titleShared: solo cuenta lo que es contenido PROPIO de la canción. Fix 2026-12-24 tras falsos positivos.
  const artistTokensAll = new Set([...artistA, ...artistB]);
  const isArtistToken = (t) => {
    if (artistTokensAll.has(t)) return true;
    if (t.length < 4) return false;
    for (const a of artistTokensAll) if (a.length >= 4 && (a.includes(t) || t.includes(a))) return true;
    return false;
  };
  const titleA = new Set([...titleARaw].filter((t) => !isArtistToken(t)));
  const titleB = new Set([...titleBRaw].filter((t) => !isArtistToken(t)));
  let titleShared = 0;
  for (const t of titleA) if (titleB.has(t)) titleShared += 1;
  // artistShared: igualdad exacta O subcadena de 4+ chars (para que «Kase.O» ↔ «kaseo» canal YouTube cuenten).
  const substringMatch = (x, y) => (x === y) || (x.length >= 4 && y.length >= 4 && (x.includes(y) || y.includes(x)));
  let artistShared = 0;
  for (const t of artistA) for (const u of artistB) if (substringMatch(t, u)) { artistShared += 1; break; }
  // Si el artista del canal YouTube NO coincide con el del catálogo (p. ej. canal «Boa Música Urbana»
  // subió «SFDK con GREEN VALLEY - CANTANDO BAJO LA VIDA»), aceptamos el match si el artista del catálogo
  // aparece mencionado como token en el título crudo. Igualdad exacta o subcadena 4+ chars.
  if (artistShared === 0) {
    const mentions = (titleTokens, artistTokens) => {
      for (const t of artistTokens) for (const w of titleTokens) if (substringMatch(t, w)) return true;
      return false;
    };
    if (mentions(titleARaw, artistB) || mentions(titleBRaw, artistA)) artistShared = 1;
  }
  if (titleShared < 2 || artistShared < 1) return false;
  // Y el solape global tiene que ser alto.
  const bagA = new Set([...titleA, ...artistA]);
  const bagB = new Set([...titleB, ...artistB]);
  const fuzzy = fuzzySubsetOverlap(bagA, bagB);
  if (!fuzzy.ok) return false;
  // Duración: si la asimetría pasa de la tolerancia LAX (45 s), NO es match (otra versión / live / extendido).
  if (durationOkLax === false) return false;
  return true;
}
