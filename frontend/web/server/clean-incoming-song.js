// Limpieza mínima de título y artista para una canción que llega al buzón del Worker (ADR-0032 ampliado 2026-12-25).
//
// POR QUÉ AQUÍ: desde ADR-0052 el publish lo hace el Worker (`addBuzonSongs`), y el buzon.yml retirado era quien
// corría `backend/sonidos/titulos.py:clean_song` antes. Sin esta limpieza, los vídeos de YouTube donde yt-dlp no
// expone un `artist` estructurado (la mayoría de subidas de usuario) entraban con el título entero del vídeo en el
// campo `title` y el artista como "Desconocido". El bug se vio con «Los del Espacio»
// (https://youtu.be/eBSQug_xtwc): la playlist proxy devolvió sólo `title`, y el buzón escribió
// title="Los Del Espacio - LIT killah, Duki, Emilia, Tiago PZK, FMK, Rusherking, Maria Becerra, Big One"
// artist="Desconocido".
//
// Alcance DELIBERADAMENTE REDUCIDO respecto a Python `clean_song`: aquí sólo intentamos tres cosas, por orden:
//   1) Quitar el GRUPO FINAL entre paréntesis o corchetes si todo su contenido son TAG_WORDS
//      («(Official Video)», «[HD]», «(Lyrics)»). Un grupo que mezcla palabras («(Ladieresis Lyric Video)»)
//      se queda tal cual para no perder información de featuring.
//   2) Partir por el PRIMER « - » con espacios a los lados, siempre que la parte izquierda sea corta (<=80 chars),
//      tenga alguna letra, y el artista actual esté vacío o sea "Desconocido". Para decidir qué lado es el artista
//      usamos el `channel` cuando llega (si el canal aparece en un lado, ése es el artista); si no hay canal,
//      aplicamos la heurística «quien tiene MÁS separadores de crédito (comas, &, feat, x) es el artista».
//   3) Si tras los pasos anteriores el artista sigue vacío y hay `channel`, tomarlo como artista.
//
// Nunca vaciamos el título: si algún paso lo dejaría vacío, se restaura el original.
// Nunca reescribimos un artista que ya venía con valor real (sólo llenamos si era vacío/'Desconocido').

const TAG_WORDS = new Set([
  'official', 'oficial', 'video', 'videoclip', 'clip', 'music', 'musical', 'audio', 'lyric', 'lyrics', 'letra',
  'visualizer', 'visualiser', 'hd', 'hq', '4k', '8k', '1080p', '720p', '360', 'remaster', 'remastered',
  'remasterizado', 'remasterizada', 'mv', 'animated',
]);

const TRAILING_TAG_GROUP = /\s*[(\[]([^()[\]]{1,80})[)\]]\s*$/;
const FIRST_SEPARATOR = /\s[-–—]\s/;
const CREDIT_SEPARATORS = /,|&|\sfeat\.?\s|\sft\.?\s|\sfeaturing\s|\sx\s|\bvs\.?\b/gi;
const MAX_PREFIX_CHARS = 80;
const HAS_LETTER = /\p{L}/u;

function normalize(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .trim();
}

function allTagWords(content) {
  const words = normalize(content).split(/[\s,.\-_/]+/).filter(Boolean);
  if (words.length === 0) return false;
  return words.every((word) => TAG_WORDS.has(word));
}

function stripTrailingTagGroup(title) {
  // Aplica varias pasadas por si hay varios grupos de tags al final.
  let current = String(title ?? '');
  for (let i = 0; i < 3; i += 1) {
    const match = TRAILING_TAG_GROUP.exec(current);
    if (!match || !allTagWords(match[1])) break;
    const stripped = current.slice(0, match.index).trim();
    if (!stripped) break; // nunca vacío
    current = stripped;
  }
  return current;
}

function creditSeparatorsCount(text) {
  const matches = String(text ?? '').matchAll(CREDIT_SEPARATORS);
  let count = 0;
  for (const _ of matches) count += 1;
  return count;
}

function sideContainsChannel(side, channel) {
  if (!channel) return false;
  const haystack = normalize(side);
  const needle = normalize(channel);
  if (!needle) return false;
  // Coincidencia exacta como ítem del crédito o substring con límite de palabra.
  if (haystack === needle) return true;
  const parts = haystack.split(/,|&|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+|\s+x\s+/).map((p) => p.trim());
  return parts.includes(needle);
}

/**
 * Limpia título y artista de una canción que entra al buzón.
 * No muta el input: devuelve siempre un nuevo objeto {title, artist}.
 * Si artist viene con valor real (distinto de '', 'desconocido'), se respeta.
 */
export function cleanIncomingSong({ title: rawTitle, artist: rawArtist = '', channel = '' } = {}) {
  const originalTitle = String(rawTitle ?? '').trim();
  const originalArtist = String(rawArtist ?? '').trim();
  if (!originalTitle) {
    return { title: originalTitle, artist: originalArtist };
  }

  const artistIsEmpty = !originalArtist || normalize(originalArtist) === 'desconocido';

  // Paso 1: quitar grupo final de tags.
  let title = stripTrailingTagGroup(originalTitle);

  // Paso 2: separador « - » si el artista está vacío.
  let artist = originalArtist;
  if (artistIsEmpty) {
    const match = FIRST_SEPARATOR.exec(title);
    if (match) {
      const left = title.slice(0, match.index).trim();
      const right = title.slice(match.index + match[0].length).trim();
      if (left && right
          && left.length <= MAX_PREFIX_CHARS
          && HAS_LETTER.test(left)
          && HAS_LETTER.test(right)) {
        // Decidir qué lado es el artista.
        let artistSide;
        if (channel && sideContainsChannel(left, channel) && !sideContainsChannel(right, channel)) {
          artistSide = 'left';
        } else if (channel && sideContainsChannel(right, channel) && !sideContainsChannel(left, channel)) {
          artistSide = 'right';
        } else {
          const leftCommas = creditSeparatorsCount(left);
          const rightCommas = creditSeparatorsCount(right);
          // Más separadores = más probable artist list.
          if (rightCommas > leftCommas) artistSide = 'right';
          else if (leftCommas > rightCommas) artistSide = 'left';
          else artistSide = 'left'; // empate → patrón habitual "Artist - Song"
        }
        if (artistSide === 'left') {
          artist = left;
          title = right;
        } else {
          artist = right;
          title = left;
        }
      }
    }
  }

  // Paso 3: fallback al canal si seguía vacío.
  if (!String(artist ?? '').trim() && channel) {
    artist = String(channel).trim();
  }

  // Nunca vacío.
  if (!title) title = originalTitle;

  return { title, artist };
}
