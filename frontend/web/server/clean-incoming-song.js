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
// Alcance DELIBERADAMENTE REDUCIDO respecto a Python `clean_song`: aquí sólo intentamos esto, por orden:
//   1) Quitar el GRUPO FINAL entre paréntesis o corchetes, o la cola tras una barra, si todo su contenido son TAG_WORDS
//      («(Official Video)», «[HD]», «| Videoclip Oficial»). Un grupo que mezcla palabras («(Ladieresis Lyric Video)»)
//      se queda tal cual para no perder información.
//   2) Partir por el PRIMER « - » con espacios a los lados, siempre que la parte izquierda sea corta (<=80 chars) y
//      tenga alguna letra.
//      · Si el artista está vacío o es "Desconocido", para decidir qué lado es el artista usamos el `channel` cuando
//        llega (si el canal aparece en un lado, ése es el artista); si no hay canal, aplicamos la heurística «quien
//        tiene MÁS separadores de crédito (comas, &, feat, x) es el artista».
//      · Si el artista ya viene (2026-12-29), solo se parte cuando uno de los lados lo nombra: «KAROL G, Judeline,
//        rusowsky - BbY WOW» de «KAROL G», o si el de la izquierda ya está en la biblioteca y el que venía no (era el
//        canal de quien la subió). Si no, el guion es del título y no se toca.
//   3) Con artista, pasarle las colaboraciones del final del título («ft. SZA», «(feat. 6LACK)»).
//   4) Si tras los pasos anteriores el artista sigue vacío y hay `channel`, tomarlo como artista.
//
// Nunca vaciamos el título: si algún paso lo dejaría vacío, se restaura el original.
// Un artista que ya venía no se cambia por otro salvo en ese caso: gana los que firman con él en el título, y si era el
// nombre de su canal («La Raíz Oficial», «EminemMusic») se queda como lo escribe el título.

const TAG_WORDS = new Set([
  'official', 'oficial', 'video', 'videoclip', 'clip', 'music', 'musical', 'audio', 'lyric', 'lyrics', 'letra',
  'visualizer', 'visualiser', 'hd', 'hq', '4k', '8k', '1080p', '720p', '360', 'remaster', 'remastered',
  'remasterizado', 'remasterizada', 'mv', 'animated',
]);

const TRAILING_TAG_GROUP = /\s*(?:[(\[]([^()[\]]{1,80})[)\]]|\|([^|]{1,80}))\s*$/;
const FIRST_SEPARATOR = /\s[-–—]\s/;
const CREDIT_SEPARATORS = /,|&|\sfeat\.?\s|\sft\.?\s|\sfeaturing\s|\sx\s|\bvs\.?\b/gi;
const MAX_PREFIX_CHARS = 80;
const HAS_LETTER = /\p{L}/u;
// «Canción ft. Otro», «Canción (feat. Otro)»: hasta el final, para no tocar lo que venga detrás.
const TRAILING_CREDITS = /\s*(?:[(\[]\s*(?:feat|ft|featuring)\b\.?\s*([^()[\]]{1,120})[)\]]|\s(?:feat|ft|featuring)\b\.?\s+([^()[\]]{1,120}))\s*$/i;
const CREDIT_SPLIT = /\s*[,&]\s*|\s+\/\s+|\s+(?:feat|ft|featuring)\b\.?\s+|\s+[xy]\s+/i;
// Lo que un canal de YouTube añade al nombre del artista.
const CHANNEL_TAIL = /(?:vevo|oficial|official|music|tv|channel|topic)+$/;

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
    if (!match || !allTagWords(match[1] ?? match[2])) break;
    const stripped = current.slice(0, match.index).replace(/\s*[-–—|]\s*$/, '').trim();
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

const squash = (text) => normalize(text).replace(/[^\p{L}\p{N}]+/gu, '');
const creditsOf = (text) => text.split(CREDIT_SPLIT).map((name) => name.replace(/^@/, '').trim()).filter(Boolean);
const isUnknown = (artist) => ['', 'desconocido'].includes(normalize(artist));

/** Separa las colaboraciones del final del título: { rest, guests }. */
function takeGuests(title) {
  const match = TRAILING_CREDITS.exec(title);
  const credits = match ? match[1] ?? match[2] : '';
  const rest = match ? stripTrailingTagGroup(title.slice(0, match.index).trim()) : title;
  return match && HAS_LETTER.test(rest) && !FIRST_SEPARATOR.test(credits) ? { rest, guests: creditsOf(credits) } : { rest: title, guests: [] };
}

/** Título y artista cuando el artista ya viene: del título solo se quita lo que lo nombra a él o a alguien de la biblioteca. */
function cleanWithArtist(title, artist, knownAs) {
  const { rest, guests } = takeGuests(title);
  const credits = creditsOf(artist);
  // El artista tal cual, o el que da nombre a su canal («La Raíz Oficial»).
  const isWhole = (name) => [squash(artist), squash(artist).replace(CHANNEL_TAIL, '')].includes(squash(name)) && squash(name) !== '';
  const isArtist = (name) => isWhole(name) || credits.some((credit) => squash(credit) === squash(name));
  // «Sons of Aguirre & Scila» es un nombre: solo se separa por «&» si no es un artista tal cual.
  const namesOf = (side) => (isWhole(side) || knownAs(side) ? [side] : creditsOf(side));
  // Como en el catálogo, «A, B, C»: el artista, escrito como venía, y los demás, como ya estén en la biblioteca.
  const spell = (names) => names.map((name) => (squash(name) === squash(artist) ? artist : knownAs(name) || name)).join(', ');
  // Los que firman, sin repetir.
  const sign = (names) => {
    const seen = new Set(names.some(isWhole) ? credits.map(squash) : []);
    const all = names.some(isWhole) ? [...names.filter(isWhole), ...names.filter((name) => !isWhole(name)), ...guests] : [...names, ...credits, ...guests];
    return spell(all.filter((name) => (isWhole(name) || !seen.has(squash(name))) && seen.add(squash(name))));
  };

  const match = FIRST_SEPARATOR.exec(rest);
  const left = match ? rest.slice(0, match.index).trim() : '';
  const right = match ? rest.slice(match.index + match[0].length).trim() : '';
  if (HAS_LETTER.test(left) && HAS_LETTER.test(right) && left.length <= MAX_PREFIX_CHARS) {
    if (namesOf(left).some(isArtist)) return { title: right, artist: sign(namesOf(left)) };
    if (namesOf(right).some(isArtist)) return { title: left, artist: sign(namesOf(right)) };
    // El artista solo colabora, o es el canal de quien la subió: firma el del título.
    if (guests.some(isArtist)) return { title: right, artist: spell([...namesOf(left), ...guests]) };
    if (knownAs(left) && !knownAs(artist)) return { title: right, artist: spell([left, ...guests]) };
  }
  return { title: rest, artist: guests.length > 0 ? sign([artist]) : artist };
}

/**
 * Limpia título y artista de una canción que entra al buzón.
 * No muta el input: devuelve siempre un nuevo objeto {title, artist}.
 * Si artist viene con valor real (distinto de '', 'desconocido'), se respeta: ver la nota de arriba.
 * `knownAs(nombre)` da cómo está escrito ese artista en la biblioteca, o '' si no está (ver knownArtists).
 */
export function cleanIncomingSong({ title: rawTitle, artist: rawArtist = '', channel = '' } = {}, { knownAs = () => '' } = {}) {
  // NFC: YouTube manda a veces la tilde suelta, y «La Raíz» saldría como dos artistas.
  const originalTitle = String(rawTitle ?? '').normalize('NFC').trim();
  const originalArtist = String(rawArtist ?? '').normalize('NFC').trim();
  if (!originalTitle) {
    return { title: originalTitle, artist: originalArtist };
  }

  const artistIsEmpty = isUnknown(originalArtist);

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

  // Paso 3: con artista, lo que el título repite de él y las colaboraciones pasan al artista.
  if (!artistIsEmpty) ({ title, artist } = cleanWithArtist(title, artist, knownAs));

  // Paso 4: fallback al canal si seguía vacío.
  if (!String(artist ?? '').trim() && channel) {
    artist = String(channel).trim();
  }

  // Nunca vacío.
  if (!title) title = originalTitle;

  return { title, artist };
}

/** Cómo está escrito cada artista en la biblioteca, para cleanIncomingSong: a partir de las canciones a la vista. */
export function knownArtists(songs) {
  const names = new Map();
  for (const { artist, public: visible } of songs) {
    if (visible !== false && !isUnknown(artist) && !names.has(squash(artist))) names.set(squash(artist), artist);
  }
  return (name) => names.get(squash(name)) ?? '';
}
