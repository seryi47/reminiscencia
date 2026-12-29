// Estado de cada subida de «Subir canciones» (ADR-0017), de principio a fin, como en Spotify: cada archivo pasa por
// En cola → Convirtiendo a Opus… → Subiendo… 45 % (por trozos) → Guardada en R2 → Publicándose… → Publicada, o
// acaba en «Error: <motivo>» (con Reintentar) o, si tarda más de 10 minutos, queda pendiente de aparecer y se revisa
// cada minuto hasta reconocerla en el catálogo. Las pistas ya existentes se reconocen solo si coinciden playlist,
// título y artista.
//
// «Publicada» es de verdad: tras guardarse en GitHub se lee /data/songs.json cada 15 s (sin caché) hasta que aparece
// una canción con un id que no estaba antes de subir y con el título de la subida (el nombre del archivo sin extensión
// o, si el buzón tuvo que cambiarlo, el que devolvió /api/subir). Si el buzón deduplicó una pista de playlist ya
// publicada, se reconoce por el álbum estable de esa playlist, el título y el artista.
//
// En cuanto termina la conversión, el Opus se guarda en este navegador (subida-local.js) para que la canción salga ya
// en la biblioteca, con la etiqueta «Publicándose…», y se pueda escuchar; al publicarse, la app la sustituye por la
// pública y borra la copia. Las subidas siguen aunque se cierre la hoja (el gestor vive en la app) y las pendientes
// se guardan en localStorage para seguir comprobándolas al volver a abrir la página.
//
// Canalización (ADR-0030, igual que la APK): mientras se envía un archivo ya se convierte el siguiente, y se envían hasta
// dos archivos a la vez (los trozos de cada uno, en orden). Como mucho hay un archivo convertido esperando hueco para
// enviarse: la memoria no crece con la cola. Cada subida lleva un UUID versión 7 (orderedUploadIds) sacado al empezar a
// prepararla, en el orden de la cola: el buzón cataloga por ese orden aunque terminen desordenadas. La lista visible
// no cambia de orden.
//
// Este módulo no toca el DOM: la máquina de estados, los textos, la detección y el gestor (con sus dependencias
// inyectadas) se prueban en node (tests/web-unit/subida-estado.test.mjs).

export const POLL_MS = 15_000;
export const SLOW_POLL_MS = 60_000;
export const SONGS_FETCH_TIMEOUT_MS = 15_000;
export const MAX_WAIT_MS = 10 * 60_000;
export const SAVED_PAUSE_MS = 2_000;
export const STORAGE_KEY = 'reminiscencia.subidas';
const STORAGE_VERSION = 1;
/** Archivos que se envían a la vez (ADR-0030). /api/subir exige en orden los trozos de cada archivo, no entre archivos. */
export const MAX_PARALLEL_SENDS = 2;
/** Archivos ya convertidos que pueden esperar un hueco para enviarse: así la conversión no se adelanta sin límite. */
export const MAX_CONVERTED_WAITING = 1;

export const STATES = Object.freeze({
  QUEUED: 'cola',
  CONVERTING: 'convirtiendo',
  SENDING: 'subiendo',
  SAVED: 'guardada',
  PUBLISHING: 'publicandose',
  PUBLISHED: 'publicada',
  SLOW: 'tarde',
  ERROR: 'error',
});

const S = STATES;
/** Estados en los que la subida sigue en marcha (cuentan para el indicador de la barra lateral). */
export const ACTIVE_STATES = Object.freeze([S.QUEUED, S.CONVERTING, S.SENDING, S.SAVED, S.PUBLISHING]);
/** Estados en los que se espera a que la canción salga en /data/songs.json. */
const WAITING_STATES = [S.SAVED, S.PUBLISHING];
/** Respuestas de la publicación que se arreglan repitiendo la petición; sin código, no se llegó al servidor. */
const TRANSIENT_STATUSES = [423, 429, 503, 504];
const MAX_PUBLISH_ATTEMPTS = 3;

export const INTERRUPTED_TEXT = 'La subida se interrumpió al cerrar la página.';
export const LOST_FILE_TEXT = 'El archivo ya no está disponible. Vuelve a elegirlo.';
const NBSP = ' ';

// ---------------------------------------------------------------------------------------------
// Máquina de estados (funciones puras)
// ---------------------------------------------------------------------------------------------

/** Grupo de una subida (el ZIP del que sale) en una forma segura, o null. */
export function cleanGroup(group) {
  if (!group || typeof group.key !== 'string' || group.key === '' || typeof group.name !== 'string' || group.name === '') return null;
  const count = (value) => (Number.isInteger(value) && value >= 0 ? value : 0);
  return { key: group.key, name: group.name, songs: count(group.songs), ignored: count(group.ignored) };
}

/** Álbum de una playlist de YouTube, o null en una subida normal. */
export function cleanAlbum(album) {
  if (!album || typeof album.id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(album.id)
    || typeof album.name !== 'string' || !album.name.trim() || [...album.name].length > 200
    || /[\u0000-\u001f\u007f]/u.test(album.name)) return null;
  return { id: album.id, name: album.name.trim() };
}

/** Subida nueva, en cola. group: el ZIP del que sale; album: la playlist de YouTube, si corresponde. */
export function createItem({ key, name, title, createdAt = 0, group = null, album = null, artist = '' }) {
  return {
    key: String(key),
    name: String(name ?? ''),
    title: String(title ?? ''),
    group: cleanGroup(group),
    album: cleanAlbum(album),
    artist: typeof artist === 'string' ? Array.from(artist.trim()).slice(0, 200).join('') : '',
    state: S.QUEUED,
    fraction: 0,
    localId: null,
    // Carpetas del servidor (`entrada/<id>/`) donde puede haber quedado su audio: una por envío. Para tirarlo si se quita.
    uploadIds: [],
    serverName: null,
    knownIds: null,
    expectedId: null,
    savedAt: null,
    songId: null,
    songTitle: null,
    error: null,
    retryable: false,
    createdAt,
  };
}

// Transiciones válidas: evento → estados desde los que se admite.
const FROM = Object.freeze({
  convert: [S.QUEUED, S.CONVERTING],
  converted: [S.QUEUED, S.CONVERTING],
  transmit: [S.SENDING],
  send: [S.SENDING],
  saved: [S.SENDING],
  publishing: [S.SAVED],
  published: [S.SAVED, S.PUBLISHING, S.SLOW, S.ERROR],
  slow: [S.SAVED, S.PUBLISHING],
  // También después de subirla: si falla la publicación, la fila tiene que decirlo y dejar reintentar (ADR-0059).
  fail: [S.QUEUED, S.CONVERTING, S.SENDING, S.SAVED, S.PUBLISHING, S.SLOW],
  retry: [S.ERROR],
});

const clamp01 = (value) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/**
 * Aplica un evento a una subida y devuelve la subida nueva (sin cambiar la original). Un evento que no vale en el
 * estado actual devuelve la misma subida (el mismo objeto). Eventos:
 * convert { fraction }, converted { localId }, transmit (empieza el envío), send { fraction }, saved { serverName, at, knownIds }, publishing,
 * published { songId, songTitle, alreadyPresent }, slow, fail { message, retryable }, retry.
 */
export function transition(item, event) {
  const type = event?.type;
  if (!item || !FROM[type] || !FROM[type].includes(item.state)) return item;
  if (type === 'retry' && !item.retryable) return item;
  switch (type) {
    case 'convert':
      return { ...item, state: S.CONVERTING, fraction: clamp01(event.fraction) };
    case 'converted':
      // Convertida, esperando hueco para enviarse (ADR-0030): «Esperando para subir» hasta que empieza el envío.
      return { ...item, state: S.SENDING, fraction: 0, waiting: true, localId: event.localId ?? item.localId ?? null };
    case 'transmit':
      return item.waiting ? { ...item, waiting: false } : item;
    case 'send':
      return { ...item, waiting: false, fraction: Math.max(item.fraction, clamp01(event.fraction)) };
    case 'saved':
      return {
        ...item,
        state: S.SAVED,
        fraction: 1,
        serverName: typeof event.serverName === 'string' && event.serverName ? event.serverName : null,
        savedAt: Number.isFinite(event.at) ? event.at : 0,
        knownIds: Array.isArray(event.knownIds) ? [...event.knownIds] : (item.knownIds ?? []),
      };
    case 'publishing':
      return { ...item, state: S.PUBLISHING };
    case 'published':
      return {
        ...item,
        state: S.PUBLISHED,
        fraction: 1,
        songId: String(event.songId),
        songTitle: event.songTitle ?? item.title,
        alreadyPresent: event.alreadyPresent === true,
        error: null,
      };
    case 'slow':
      return { ...item, state: S.SLOW };
    case 'fail':
      return { ...item, state: S.ERROR, error: String(event.message || 'No se ha podido subir este archivo.'), retryable: event.retryable !== false };
    case 'retry':
      return { ...item, state: S.QUEUED, fraction: 0, error: null };
    default:
      return item;
  }
}

/** Texto del estado de una subida, tal como se ve en su fila. */
export function statusText(item) {
  switch (item?.state) {
    case S.QUEUED: return 'En cola';
    case S.CONVERTING: return 'Convirtiendo a Opus…';
    // Sin ningún trozo confirmado aún (un archivo de un solo trozo pasa así casi todo el envío) no se dice «0 %»: la
    // barra se mueve sin porcentaje y no parece parada (ADR-0033).
    case S.SENDING: {
      if (item.waiting) return 'Esperando para subir';
      const percent = Math.round(clamp01(item.fraction) * 100);
      return percent > 0 ? `Subiendo… ${percent}${NBSP}%` : 'Subiendo…';
    }
    case S.SAVED: return 'Guardada en R2';
    case S.PUBLISHING: return 'Publicándose…';
    case S.PUBLISHED: return item.alreadyPresent ? 'Ya estaba en la biblioteca' : 'Publicada';
    case S.SLOW: return 'Aún no aparece en la biblioteca; seguiremos comprobando';
    case S.ERROR: return `Error: ${item.error ?? 'No se ha podido subir este archivo.'}`;
    default: return '';
  }
}

/**
 * Barra de progreso del paso actual: { value } de 0 a 100, { value: null } si no se puede medir (publicándose, o
 * enviándose sin ningún trozo confirmado aún) y { hidden: true } cuando no hay nada que medir (en cola, error o «sigue
 * procesándose»). La hoja reserva el hueco de la barra oculta: la fila no cambia de alto al pasar de un paso a otro.
 */
export function progressOf(item) {
  switch (item?.state) {
    case S.QUEUED: return { value: null, hidden: true };
    case S.CONVERTING: return { value: Math.round(clamp01(item.fraction) * 100), hidden: false };
    case S.SENDING: {
      if (item.waiting) return { value: null, hidden: true };
      const value = Math.round(clamp01(item.fraction) * 100);
      return { value: value > 0 ? value : null, hidden: false };
    }
    case S.SAVED:
    case S.PUBLISHED: return { value: 100, hidden: false };
    case S.PUBLISHING: return { value: null, hidden: false };
    default: return { value: null, hidden: true };
  }
}

/** Resumen de la hoja: «2 de 3 publicadas», con errores y las que aún no aparecen en el catálogo. */
export function summaryText(items) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return '';
  const count = (state) => list.filter((item) => item.state === state).length;
  const published = count(S.PUBLISHED);
  const parts = [`${published} de ${list.length} ${list.length === 1 ? 'publicada' : 'publicadas'}`];
  const errors = count(S.ERROR);
  if (errors > 0) parts.push(`${errors} con error`);
  const slow = count(S.SLOW);
  if (slow > 0) parts.push(slow === 1 ? '1 pendiente de aparecer' : `${slow} pendientes de aparecer`);
  return parts.join(' · ');
}

/** Subidas en marcha (para el indicador de la barra lateral). */
export function activeCount(items) {
  return (Array.isArray(items) ? items : []).filter((item) => ACTIVE_STATES.includes(item.state)).length;
}

/** Subidas que aún pueden acabar publicadas: las que están en marcha, las que tardan y las que se pueden reintentar. */
export function unpublishedItems(items) {
  return (Array.isArray(items) ? items : []).filter((item) => item.state !== S.PUBLISHED && (item.state !== S.ERROR || item.retryable));
}

/** Texto del indicador de la barra lateral: «Publicándose 1 canción». Vacío si no hay ninguna en marcha. */
export function indicatorText(count) {
  if (!(count > 0)) return '';
  return count === 1 ? 'Publicándose 1 canción' : `Publicándose ${count} canciones`;
}

/** Aviso al publicarse: «“<título>” ya está en la biblioteca». */
export function publishedNotice(titles) {
  const list = (Array.isArray(titles) ? titles : [titles]).filter(Boolean);
  if (list.length === 0) return '';
  if (list.length === 1) return `“${list[0]}” ya está en la biblioteca`;
  return `${list.length} canciones nuevas ya están en la biblioteca`;
}

// ---------------------------------------------------------------------------------------------
// Detección de la canción publicada
// ---------------------------------------------------------------------------------------------

/** Título comparable: NFC, sin espacios a los lados ni repetidos y sin distinguir mayúsculas. */
export function normalizeTitle(title) {
  return String(title ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('es');
}

/** Títulos con los que puede salir la subida: el del archivo y el del nombre que le dio el buzón (sin .opus). */
export function titleCandidates({ title, serverName } = {}) {
  const names = [title];
  if (typeof serverName === 'string' && serverName) names.push(serverName.replace(/\.opus$/i, ''));
  return [...new Set(names.map(normalizeTitle).filter(Boolean))];
}

/**
 * Canción nueva de songs: la primera con un id que no está en knownIds (los que había antes de subir y los ya
 * reconocidos para otras subidas) y con uno de los títulos. null si todavía no está.
 */
export function findNewSong(songs, { titles = [], knownIds = [] } = {}) {
  if (!Array.isArray(songs)) return null;
  const known = new Set(knownIds);
  const wanted = new Set(titles.map(normalizeTitle));
  return songs.find((song) => song && typeof song.id === 'string' && song.id !== '' && !known.has(song.id)
    && wanted.has(normalizeTitle(song.title))) ?? null;
}

/** Id que el buzón da a un Opus: «S» + los 16 primeros hexadecimales de su SHA-256 (backend/sonidos/catalog.py). */
export async function expectedSongId(bytes) {
  try {
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
    return `S${[...digest.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  } catch (error) {
    console.error('Reminiscencia: no se pudo calcular el identificador esperado de la canción.', error);
    return null;
  }
}

async function youtubeFolderId(playlistId) {
  if (!globalThis.crypto?.subtle?.digest || typeof TextEncoder !== 'function') {
    console.error('Reminiscencia: este navegador no permite verificar duplicados de playlists.');
    return null;
  }
  try {
    const bytes = new TextEncoder().encode(`youtube:${playlistId}`);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
    const hex = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `F${hex.slice(0, 16)}`;
  } catch (error) {
    console.error('Reminiscencia: no se pudo verificar el álbum de una playlist.', error);
    return null;
  }
}

function findExistingPlaylistSong(songs, item, folderId) {
  if (!folderId || !item.artist) return null;
  const wantedTitles = new Set(titleCandidates(item));
  const wantedArtist = normalizeTitle(item.artist);
  return songs.find((song) => song
    && song.folder_id === folderId
    && wantedTitles.has(normalizeTitle(song.title))
    && normalizeTitle(song.artist) === wantedArtist) ?? null;
}

/**
 * Función que lee /data/songs.json siempre de la red (cache: 'no-store'), para no confundir una copia vieja con
 * «todavía no está». Devuelve la lista o lanza si la respuesta no vale.
 */
export function songsFetcher(fetchImpl = globalThis.fetch, url = 'data/songs.json', timeoutMs = SONGS_FETCH_TIMEOUT_MS) {
  return async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, { cache: 'no-store', signal: controller.signal });
      if (!response.ok) throw new Error(`${url}: ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error(`${url}: no es una lista`);
      return data;
    } finally {
      clearTimeout(timeout);
    }
  };
}

/** Ids de una lista de canciones (songs.json). */
export function idsOf(songs) {
  return Array.isArray(songs) ? songs.map((song) => song?.id).filter((id) => typeof id === 'string' && id !== '') : [];
}

// ---------------------------------------------------------------------------------------------
// Persistencia (localStorage)
// ---------------------------------------------------------------------------------------------

/**
 * Generador de identificadores de subida UUID versión 7 (RFC 9562, apartado 5.7): 48 bits de milisegundos Unix, la
 * versión, 12 bits de contador (método 1 del apartado 6.2: si coincide el milisegundo, o el reloj va hacia atrás, se
 * sigue del último sumando uno) y 62 bits aleatorios. Cada identificador es mayor que el anterior, así que su orden es
 * el de la cola. /api/subir y el buzón aceptan cualquier UUID en minúsculas; el buzón ordena por el tiempo de los v7.
 */
export function orderedUploadIds({ now = () => Date.now(), randomBytes = (size) => globalThis.crypto.getRandomValues(new Uint8Array(size)) } = {}) {
  let lastMs = -1;
  let counter = 0;
  return function next() {
    let ms = Math.max(0, Math.floor(Number(now()) || 0));
    if (ms > lastMs) {
      lastMs = ms;
      counter = 0;
    } else {
      counter += 1;
      if (counter > 0xfff) {
        // Más de 4096 en el mismo milisegundo: se toma el siguiente.
        lastMs += 1;
        counter = 0;
      }
      ms = lastMs;
    }
    // 9 bytes: 2 bits del primero para la variante (10xx) y 60 bits de los otros ocho.
    const random = randomBytes(9);
    const hex = (value, length) => value.toString(16).padStart(length, '0');
    const time = hex(ms, 12);
    const tail = [...random.slice(1, 9)].map((byte) => hex(byte, 2)).join('');
    const variant = (8 | (random[0] & 0x3)).toString(16);
    return `${time.slice(0, 8)}-${time.slice(8)}-7${hex(counter, 3)}-${variant}${tail.slice(0, 3)}-${tail.slice(3, 15)}`;
  };
}

const PERSISTED_STATES = [S.SAVED, S.PUBLISHING, S.SLOW, S.ERROR, S.CONVERTING, S.SENDING, S.QUEUED];

/** Lo que se guarda: las subidas que hay que seguir al volver (las que esperan y las que tienen copia local). */
export function serializeItems(items) {
  const kept = (Array.isArray(items) ? items : [])
    .filter((item) => PERSISTED_STATES.includes(item.state))
    .filter((item) => WAITING_STATES.includes(item.state) || item.state === S.SLOW || item.localId)
    .map((item) => ({
      key: item.key, name: item.name, title: item.title, state: item.state, localId: item.localId, expectedId: item.expectedId ?? null,
      // 2026-12-14: persistimos sha256 completo (cuando el servidor nos lo devuelva tras el upload) para que el
      // polling pueda matchear por sha256 completo contra el catálogo, no solo por expectedId (sha256[:16]). Si el
      // catálogo de la canción expone sha256 (canciones del flujo ADR-0052), se usa como matcher primario ante del
      // fallback al título (brittle con duplicados homónimos).
      sha256: typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/.test(item.sha256) ? item.sha256 : null,
      serverName: item.serverName, knownIds: item.knownIds, savedAt: item.savedAt, error: item.error, createdAt: item.createdAt,
      uploadIds: item.uploadIds,
      group: item.group ?? null,
      album: item.album ?? null,
      artist: item.artist,
    }));
  return JSON.stringify({ version: STORAGE_VERSION, items: kept });
}

const isText = (value) => typeof value === 'string' && value !== '';
const isUploadId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

/**
 * Lee lo guardado y lo deja listo para seguir: lo que esperaba vuelve a «Publicándose» (con su fecha, así que el
 * plazo de 10 minutos se respeta), lo que estaba a medias con copia local queda en error con Reintentar y lo demás
 * se descarta. Nunca lanza.
 *
 * Auto-limpieza de fantasmas (2026-12-24): si una entrada lleva en «Publicándose…» o «SLOW» más de
 * STUCK_PUBLISH_MAX_AGE_MS SIN copia local para reintentar, se descarta en silencio al cargar. Antes un lote
 * cualquiera que fallara dejaba 4-20 entradas sin savedAt reciente que al recargar la web se re-metían en cola
 * y rebotaban 423/503 contra el Worker para siempre (incidente 24-dic). Con copia local se mantiene como ERROR
 * retryable para que el usuario decida; sin ella, no hay forma de recuperarla y desaparece.
 */
const STUCK_PUBLISH_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutos: coincide con maxWaitMs por defecto

export function parseItems(raw, { now = Date.now() } = {}) {
  let data;
  try {
    data = JSON.parse(raw ?? 'null');
  } catch {
    return [];
  }
  if (!data || data.version !== STORAGE_VERSION || !Array.isArray(data.items)) return [];
  const result = [];
  for (const entry of data.items) {
    if (!entry || !isText(entry.key) || !isText(entry.title)) continue;
    const base = {
      ...createItem({
        key: entry.key,
        name: isText(entry.name) ? entry.name : entry.title,
        title: entry.title,
        createdAt: Number(entry.createdAt) || 0,
        group: entry.group,
        album: entry.album,
        artist: entry.artist,
      }),
      localId: isText(entry.localId) ? entry.localId : null,
      expectedId: /^S[0-9a-f]{16}$/.test(entry.expectedId ?? '') ? entry.expectedId : null,
      sha256: /^[0-9a-f]{64}$/.test(entry.sha256 ?? '') ? entry.sha256 : null,
      serverName: isText(entry.serverName) ? entry.serverName : null,
      knownIds: Array.isArray(entry.knownIds) ? entry.knownIds.filter(isText) : [],
      uploadIds: Array.isArray(entry.uploadIds) ? entry.uploadIds.filter(isUploadId) : [],
      savedAt: Number.isFinite(entry.savedAt) ? entry.savedAt : null,
    };
    if ((WAITING_STATES.includes(entry.state) || entry.state === S.SLOW) && base.savedAt !== null) {
      // Si lleva más del plazo máximo publicándose y no tiene copia local para reintentar → fantasma: descartar.
      const stuck = (now - base.savedAt) > STUCK_PUBLISH_MAX_AGE_MS && !base.localId;
      if (stuck) continue;
      result.push({ ...base, state: entry.state === S.SLOW ? S.SLOW : S.PUBLISHING, fraction: 1 });
    } else if (base.localId) {
      const message = entry.state === S.ERROR && isText(entry.error) ? entry.error : INTERRUPTED_TEXT;
      result.push({ ...base, state: S.ERROR, error: message, retryable: true });
    }
  }
  return result;
}

function readStorage(storage) {
  try {
    return storage?.getItem(STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(storage, value) {
  try {
    if (!storage) return;
    if (value === null) storage.removeItem(STORAGE_KEY);
    else storage.setItem(STORAGE_KEY, value);
  } catch {
    // Almacenamiento bloqueado o lleno: las subidas siguen durante esta visita.
  }
}

// ---------------------------------------------------------------------------------------------
// Gestor de subidas
// ---------------------------------------------------------------------------------------------

/**
 * Crea el gestor. Dependencias (todas inyectables para las pruebas):
 * - convert(file, { onProgress({ fraction }) }) → { bytes, durationS, channels, bitrate }. Si el archivo es una fuente
 *   perezosa (una canción de un ZIP, con open()), primero se abre (se descomprime) y solo vive mientras se convierte.
 * - saveCopy({ title, bytes, durationS, channels, bitrate }) → canción local ({ id, … }); su fallo no para la subida
 * - readCopy(localId) → Uint8Array | null (para reintentar tras recargar)
 * - dropCopy(localId): borra una copia que terminó de guardarse cuando su subida ya se había quitado (clearAll)
 * - send(bytes, { fileName, uploadId, album, artist, onChunk({ index, total }), onUploadId(id) }) → respuesta del último
 *   trozo ({ nombre, … }). Se llama con hasta maxParallelSends archivos a la vez; uploadId es un UUID v7 en orden de cola.
 *   onUploadId avisa, antes de mandar nada, de cada carpeta del servidor que se vaya a usar.
 * - discardUpload(id): borra del servidor lo que llegó a esa carpeta (clearAll); onDiscardFailed() si con alguna no se pudo
 * - fetchSongs() → la lista de /data/songs.json, leída sin caché
 * - currentIds() → ids que ya conoce la app (si no se puede leer songs.json antes de subir)
 * - onCopy(song, file), onPublished([{ item, song }], songs), onChange(items)
 * - storage (localStorage), now, setTimer, clearTimer, newKey, newUploadId, pollMs, maxWaitMs, savedPauseMs,
 *   maxParallelSends
 */
export function createUploadTracker(deps = {}) {
  const {
    convert,
    saveCopy = async () => null,
    readCopy = async () => null,
    dropCopy = async () => {},
    discardUpload = async () => {},
    onDiscardFailed = () => {},
    send,
    fetchSongs = async () => null,
    currentIds = () => [],
    onCopy = () => {},
    onPublished = () => {},
    // Publica en el catálogo lo que ya está subido (POST /api/buzon/publish; ADR-0052 y ADR-0059). Recibe { bytes, sha256,
    // sizeBytes, storageUploadId, r2Key, item: { title, serverName, album, artist, channel }, converted: { durationS,
    // channels, bitrate } } y devuelve { songId }: el id de la canción nueva o el de la que ya estaba. Si es null, solo se
    // espera a que la canción aparezca en el catálogo.
    publishToCatalog = null,
    storage = null,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    newKey = defaultKey,
    newUploadId = orderedUploadIds({ now }),
    maxParallelSends = MAX_PARALLEL_SENDS,
    pollMs = POLL_MS,
    slowPollMs = SLOW_POLL_MS,
    maxWaitMs = MAX_WAIT_MS,
    savedPauseMs = SAVED_PAUSE_MS,
    // Pequeño delay entre publicaciones para que no choquen entre sí con 412 cuando hay ráfagas.
    publishSpacingMs = 150,
  } = deps;

  // Cola FIFO de publicaciones al catálogo. Solo 1 en vuelo a la vez (ADR-0052: evita 412 por if_match stale).
  let publishChain = Promise.resolve();

  const entries = []; // { item, file, bytes, run, uploadId, dropped }
  const listeners = new Set();
  // Canalización (ADR-0030): una subida se prepara (se convierte) a la vez; las preparadas esperan en «ready» (como
  // mucho MAX_CONVERTED_WAITING) y se envían hasta maxParallelSends a la vez. «run» marca cada intento de una subida:
  // un trabajo de un intento anterior (por ejemplo, una conversión que seguía cuando un fallo del servidor paró la
  // cola) no toca el intento nuevo. «dropped» marca una subida que se ha quitado (clearAll): ya no está en «entries», y lo
  // que siga en marcha por ella (una conversión, un envío) acaba sin pintarse, sin publicarse y sin dejar nada guardado.
  let preparing = null;
  const ready = [];
  const sending = new Set();
  let pollTimer = null;
  let polling = false;
  let checkAgain = false;
  const pauseTimers = new Set();
  let disposed = false;
  let storedSignature = null;
  // Trabajo lanzado sin esperar (subir la cola, comprobar songs.json, resolver errores): idle() espera a que acabe.
  const background = new Set();

  function inBackground(work) {
    const running = Promise.resolve(work).finally(() => background.delete(running));
    background.add(running);
    // El error ya se trata dentro de cada tarea; aquí solo se evita un rechazo sin manejar.
    running.catch(() => {});
    return running;
  }

  const snapshot = () => entries.map((entry) => ({ ...entry.item }));

  function emit() {
    if (disposed) return;
    const items = snapshot();
    // localStorage solo se escribe si cambia algo que se guarda (no con cada porcentaje).
    const signature = items.map((item) => `${item.key}:${item.state}:${item.localId}:${item.serverName}:${item.knownIds?.length ?? -1}:${item.uploadIds.length}:${item.error}`).join('|');
    if (signature !== storedSignature) {
      storedSignature = signature;
      writeStorage(storage, items.some((item) => PERSISTED_STATES.includes(item.state)) ? serializeItems(items) : null);
    }
    for (const listener of [...listeners]) {
      try {
        listener(items);
      } catch (error) {
        console.error('Reminiscencia: error al pintar el estado de una subida.', error);
      }
    }
  }

  function dispatch(entry, event) {
    if (entry.dropped) return false;
    const next = transition(entry.item, event);
    if (next === entry.item) return false;
    const previous = entry.item;
    entry.item = next;
    // Un avance que no cambia el porcentaje (la conversión avisa cada segundo de audio) no se pinta: en el móvil, pintar
    // la hoja cientos de veces por canción frenaba la conversión (ADR-0033).
    if ((event.type === 'convert' || event.type === 'send') && previous.state === next.state
      && Math.round(previous.fraction * 100) === Math.round(next.fraction * 100)) return true;
    emit();
    return true;
  }

  const find = (key) => entries.find((entry) => entry.item.key === key) ?? null;

  async function baselineIds() {
    try {
      const songs = await fetchSongs();
      if (Array.isArray(songs)) return idsOf(songs);
    } catch {
      // Sin red: valen los ids que ya tiene la app.
    }
    try {
      return [...(currentIds() ?? [])];
    } catch {
      return [];
    }
  }

  function failMessage(error) {
    if (error && typeof error.message === 'string' && error.message && ['PublicUploadError', 'LocalAudioError', 'ZipError'].includes(error.name)) {
      return error.message;
    }
    console.error('Reminiscencia: fallo al subir un archivo.', error);
    return 'No se ha podido subir este archivo.';
  }

  const current = (entry, run) => entry.run === run && !entry.dropped && !disposed;

  /** Apunta una carpeta del servidor de esta subida. También si ya se ha quitado: hay que saber qué tirar al acabar. */
  function noteUploadId(entry, uploadId) {
    if (!isUploadId(uploadId) || entry.item.uploadIds.includes(uploadId)) return;
    entry.item = { ...entry.item, uploadIds: [...entry.item.uploadIds, uploadId] };
    if (!entry.dropped) emit();
  }

  /**
   * Tira del servidor lo que haya llegado de unas subidas que se han quitado: si no, a los 10 minutos las publicaría él
   * (ADR-0058 y ADR-0059). Con varias, una detrás de otra.
   */
  async function discard(dropped) {
    let failed = false;
    for (const uploadId of dropped.flatMap((entry) => entry.item.uploadIds)) {
      try {
        await discardUpload(uploadId);
      } catch (error) {
        failed = true;
        console.warn('Reminiscencia: no se ha podido quitar una subida del servidor.', error);
      }
    }
    if (failed) onDiscardFailed();
  }

  /** Convierte (o recupera de la copia local) y deja la subida lista para enviarse. false si el intento ya no vale. */
  async function prepare(entry, run) {
    const knownIds = await baselineIds();
    if (!current(entry, run) || entry.item.state !== S.QUEUED) return false;
    let bytes = entry.bytes;
    if (!entry.item.localId || !bytes) {
      if (entry.item.localId && !bytes) bytes = await readCopy(entry.item.localId).catch(() => null);
      if (!current(entry, run)) return false;
      if (!bytes) {
        if (!entry.file) throw Object.assign(new Error(LOST_FILE_TEXT), { name: 'LocalAudioError', lost: true });
        dispatch(entry, { type: 'convert', fraction: 0 });
        // Una canción de un ZIP se descomprime ahora, justo antes de convertirla, y se suelta al terminar.
        const source = typeof entry.file.open === 'function' ? await entry.file.open() : entry.file;
        const converted = await convert(source, {
          onProgress: ({ fraction }) => {
            if (current(entry, run)) dispatch(entry, { type: 'convert', fraction });
          },
        });
        if (!current(entry, run) || entry.item.state !== S.CONVERTING) return false;
        bytes = converted.bytes;
        // Guardamos los metadatos del Opus para la publicación al catálogo tras el último trozo.
        entry.converted = {
          durationS: converted.durationS,
          channels: converted.channels,
          bitrate: converted.bitrate,
        };
        if (!entry.item.localId) {
          try {
            const song = await saveCopy({ title: entry.item.title, ...converted });
            if (song?.id && entry.dropped) await dropCopy(song.id);
            else if (song?.id) {
              entry.item = { ...entry.item, localId: song.id };
              onCopy(song, entry.file);
            }
          } catch (error) {
            console.warn('Reminiscencia: no se ha podido guardar la copia local de la subida.', error);
          }
        }
      }
    }
    if (!current(entry, run)) return false;
    entry.bytes = bytes;
    entry.knownIds = knownIds;
    entry.item = { ...entry.item, expectedId: await expectedSongId(bytes) };
    if (!current(entry, run)) return false;
    // El UUID v7 se saca al terminar de preparar, que va en el orden de la cola (una preparación a la vez).
    entry.uploadId = newUploadId();
    return dispatch(entry, { type: 'converted', localId: entry.item.localId }) || entry.item.state === S.SENDING;
  }

  /** Envía una subida preparada, trozo a trozo, y la deja «Guardada». Si hay publishToCatalog, encola la
   *  publicación al catálogo tras el último trozo (ADR-0052 cierre de causa raíz). */
  async function transmit(entry, run) {
    const result = await send(entry.bytes, {
      fileName: entry.item.name,
      uploadId: entry.uploadId,
      album: entry.item.album,
      artist: entry.item.artist,
      onChunk: ({ index, total }) => {
        if (current(entry, run)) dispatch(entry, { type: 'send', fraction: (index + 1) / total });
      },
      onUploadId: (uploadId) => noteUploadId(entry, uploadId),
    });
    if (!current(entry, run)) return;
    // Dónde ha quedado el audio en el bucket privado: storageUploadId es la carpeta (`entrada/<storageUploadId>/`), que con
    // URL firmada la elige el servidor (2ª parte de r2Key) y por trozos es el uploadId de aquí (X-Subida-Id).
    const isPresigned = result?.via === 'presigned' && typeof result?.r2Key === 'string';
    const storageUploadId = isPresigned
      ? (result.r2Key.split('/')[1] || null)
      : entry.uploadId;
    const r2Key = isPresigned ? result.r2Key : null;
    // Snapshot de lo necesario para publicar al catálogo antes de soltar bytes.
    const publishPayload = publishToCatalog ? {
      bytes: entry.bytes,
      sha256: result?.sha256 ?? null,
      sizeBytes: result?.tamanio ?? (entry.bytes?.length ?? null),
      storageUploadId,
      r2Key,
      item: {
        title: entry.item.title,
        serverName: result?.nombre ?? entry.item.name,
        album: entry.item.album,
        artist: entry.item.artist,
        // 2026-12-25: `channel` fluye desde el proxy YT hasta el buzón para que el Worker aplique clean_song
        // (fix «Los del Espacio»).
        channel: entry.item.channel ?? '',
      },
      converted: entry.converted,
    } : null;
    dispatch(entry, { type: 'saved', serverName: result?.nombre, at: now(), knownIds: entry.knownIds });
    // Ya está en el servidor: no hace falta conservar el archivo (ni el ZIP del que sale) ni los bytes.
    entry.file = null;
    entry.bytes = null;
    entry.knownIds = null;
    if (publishPayload) {
      // En fila: solo una publicación en vuelo, con publishSpacingMs entre una y otra.
      entry.unpublished = true;
      publishChain = publishChain.then(async () => {
        await publish(entry, run, publishPayload);
        if (publishSpacingMs > 0) await new Promise((resolve) => setTimer(resolve, publishSpacingMs));
      });
    }
    const timer = setTimer(() => {
      pauseTimers.delete(timer);
      dispatch(entry, { type: 'publishing' });
    }, savedPauseMs);
    pauseTimers.add(timer);
    schedulePoll(pollMs);
  }

  /**
   * Publica una subida que ya está en el servidor. Con el id que devuelve se la reconoce en el catálogo al momento. Si no
   * se puede, la fila pasa a «Error» con Reintentar: antes se quedaba en «Publicándose…» para siempre (ADR-0059).
   * Repetir es seguro: si la petición anterior llegó y solo se perdió la respuesta, el servidor contesta con la misma.
   */
  async function publish(entry, run, payload) {
    for (let attempt = 1; ; attempt += 1) {
      if (!current(entry, run)) return;
      try {
        const placed = await publishToCatalog(payload);
        entry.unpublished = false;
        if (!current(entry, run)) return;
        if (isText(placed?.songId)) entry.item = { ...entry.item, expectedId: placed.songId };
        inBackground(check());
        return;
      } catch (error) {
        const transient = !error?.status || TRANSIENT_STATUSES.includes(error.status);
        if (transient && attempt < MAX_PUBLISH_ATTEMPTS) {
          await new Promise((resolve) => setTimer(resolve, 1000 * attempt));
          continue;
        }
        console.warn('Reminiscencia: no se ha podido publicar una canción ya subida.', error);
        entry.unpublished = false;
        if (!current(entry, run)) return;
        // Reintentar la vuelve a subir: se conservan los bytes por si el navegador no guardó la copia local.
        entry.bytes = payload.bytes;
        dispatch(entry, { type: 'fail', message: error?.message || 'No se ha podido publicar en el catálogo.', retryable: true });
        return;
      }
    }
  }

  function fail(entry, run, error) {
    if (!current(entry, run)) return;
    const message = failMessage(error);
    dispatch(entry, { type: 'fail', message, retryable: !error?.lost && !error?.permanent && Boolean(entry.file || entry.item.localId) });
    // Un error que no se arregla reintentando (por ejemplo, una canción cifrada en el ZIP) suelta el archivo.
    if (error?.permanent) entry.file = null;
    // Un fallo de configuración del servidor afectaría igual a las demás: no se intentan. Las que ya se están enviando
    // terminan solas (con su propio resultado).
    if (error?.stop) {
      for (const other of entries) {
        if (other === entry || sending.has(other)) continue;
        if ([S.QUEUED, S.CONVERTING].includes(other.item.state) || ready.includes(other)) {
          dispatch(other, { type: 'fail', message, retryable: true });
        }
      }
      ready.splice(0, ready.length);
    }
  }

  /** Arranca lo que se pueda: envíos de lo preparado, en orden, mientras haya hueco, y una preparación. */
  function schedule() {
    if (disposed) return;
    while (ready.length > 0 && sending.size < maxParallelSends) {
      const entry = ready.shift();
      if (entry.item.state !== S.SENDING || entry.run === undefined) continue;
      const { run } = entry;
      sending.add(entry);
      dispatch(entry, { type: 'transmit' });
      inBackground((async () => {
        try {
          await transmit(entry, run);
        } catch (error) {
          fail(entry, run, error);
        } finally {
          sending.delete(entry);
          // Se quitó mientras se enviaba: el audio ha podido llegar entero, y nadie más lo va a tirar.
          if (entry.dropped) inBackground(discard([entry]));
          schedule();
        }
      })());
    }
    if (preparing || ready.length >= MAX_CONVERTED_WAITING) return;
    const entry = entries.find((candidate) => candidate.item.state === S.QUEUED);
    if (!entry) return;
    const run = {};
    entry.run = run;
    preparing = entry;
    inBackground((async () => {
      try {
        if (await prepare(entry, run) && !entry.dropped) ready.push(entry);
      } catch (error) {
        fail(entry, run, error);
      } finally {
        if (preparing === entry) preparing = null;
        schedule();
      }
    })());
  }

  function schedulePoll(delay) {
    if (disposed || pollTimer !== null || polling) return;
    pollTimer = setTimer(() => {
      pollTimer = null;
      inBackground(check());
    }, delay);
  }

  /** Comprueba songs.json una vez. Las que esperan y ya están pasan a «Publicada»; las que pasan del plazo, a «tarde». */
  async function check() {
    if (disposed) return;
    if (polling) {
      // Ya hay una lectura en marcha, quizá anterior a lo que se acaba de publicar: se repite en cuanto acabe.
      checkAgain = true;
      return;
    }
    const watched = entries.filter((entry) => WAITING_STATES.includes(entry.item.state) || entry.item.state === S.SLOW);
    if (watched.length === 0) return;
    polling = true;
    let songs = null;
    const folderIds = new Map();
    try {
      songs = await fetchSongs();
      if (Array.isArray(songs)) {
        for (const entry of watched) {
          const playlistId = entry.item.album?.id;
          if (playlistId && entry.item.artist && !folderIds.has(playlistId)) {
            folderIds.set(playlistId, await youtubeFolderId(playlistId));
          }
        }
      }
    } catch {
      songs = null;
    } finally {
      polling = false;
    }
    if (disposed) return;
    const found = [];
    if (Array.isArray(songs)) {
      const claimed = new Set(entries.map((entry) => entry.item.songId).filter(Boolean));
      const ordered = entries
        .filter((entry) => WAITING_STATES.includes(entry.item.state) || entry.item.state === S.SLOW)
        .sort((a, b) => (a.item.savedAt ?? 0) - (b.item.savedAt ?? 0));
      for (const entry of ordered) {
        // El id sale del contenido: así se reconoce también la canción que el buzón ya tenía (duplicada).
        // Retirada (public: false) todavía no cuenta: es una canción borrada que se está volviendo a subir.
        let song = entry.item.expectedId ? songs.find((candidate) => candidate?.id === entry.item.expectedId && candidate.public !== false) ?? null : null;
        let alreadyPresent = Boolean(song && (entry.item.knownIds ?? []).includes(song.id));
        if (!song) {
          song = findNewSong(songs, {
            titles: titleCandidates(entry.item),
            knownIds: [...(entry.item.knownIds ?? []), ...claimed],
          });
        }
        if (!song && entry.item.album && entry.item.artist) {
          song = findExistingPlaylistSong(songs, entry.item, folderIds.get(entry.item.album.id));
          alreadyPresent = Boolean(song);
        }
        if (!song) continue;
        claimed.add(song.id);
        entry.item = transition(entry.item, {
          type: 'published',
          songId: song.id,
          songTitle: song.title,
          alreadyPresent,
        });
        found.push({ item: { ...entry.item }, song });
      }
      // Una canción reconocida no vale para ninguna otra subida, tampoco tras recargar.
      if (found.length > 0) {
        for (const entry of entries) {
          if (entry.item.state !== S.PUBLISHED && entry.item.knownIds) {
            entry.item = { ...entry.item, knownIds: [...new Set([...entry.item.knownIds, ...found.map((hit) => hit.song.id)])] };
          }
        }
      }
    }
    const at = now();
    for (const entry of entries) {
      if (WAITING_STATES.includes(entry.item.state) && at - (entry.item.savedAt ?? at) >= maxWaitMs) {
        entry.item = transition(entry.item, { type: 'slow' });
      }
    }
    // La biblioteca se pone al día antes de pintar «Publicada»: así «Reproducir» ya encuentra la canción.
    if (found.length > 0) {
      try {
        await onPublished(found, songs);
      } catch (error) {
        console.error('Reminiscencia: fallo al poner al día la biblioteca.', error);
      }
    }
    if (disposed) return;
    emit();
    if (checkAgain) {
      checkAgain = false;
      await check();
      return;
    }
    if (entries.some((entry) => WAITING_STATES.includes(entry.item.state))) schedulePoll(pollMs);
    else if (entries.some((entry) => entry.item.state === S.SLOW)) schedulePoll(slowPollMs);
  }

  /**
   * Una subida con error y copia local puede haber llegado igualmente (la respuesta se perdió) o ser una canción que
   * el buzón ya tenía. Su id sale del contenido: si ya está en songs.json, se da por publicada.
   */
  async function resolveFailed() {
    // Entries en error que PUEDEN resolverse: las que tienen copia local (recalculan expectedId leyéndola) y las
    // que ya tienen expectedId guardado (flujo presigned: el bytes ya se soltó, pero el id quedó). Antes solo se
    // intentaba resolver si había localId; una subida presigned en error (public:false antiguo, timeout, 412)
    // quedaba atascada aunque la canción apareciera en el catálogo después (2026-11-27).
    const failed = entries.filter((entry) =>
      entry.item.state === S.ERROR && entry.item.retryable
      && (entry.item.localId || entry.item.expectedId));
    if (failed.length === 0) return;
    let songs = null;
    try {
      songs = await fetchSongs();
    } catch {
      return;
    }
    if (disposed || !Array.isArray(songs)) return;
    const byId = new Map(songs.filter((song) => song && typeof song.id === 'string' && song.public !== false).map((song) => [song.id, song]));
    const found = [];
    for (const entry of failed) {
      if (entry.item.state !== S.ERROR) continue;
      let expectedId = entry.item.expectedId;
      if (!expectedId && entry.item.localId) {
        const bytes = await readCopy(entry.item.localId).catch(() => null);
        expectedId = bytes ? await expectedSongId(bytes) : null;
      }
      const song = expectedId ? byId.get(expectedId) : null;
      if (!song || entry.dropped || entry.item.state !== S.ERROR) continue;
      entry.item = transition({ ...entry.item, expectedId }, { type: 'published', songId: song.id, songTitle: song.title, alreadyPresent: true });
      found.push({ item: { ...entry.item }, song });
    }
    if (found.length === 0 || disposed) return;
    try {
      await onPublished(found, songs);
    } catch (error) {
      console.error('Reminiscencia: fallo al poner al día la biblioteca.', error);
    }
    emit();
  }

  /**
   * Añade subidas ya preparadas (subida-zip.js): [{ file, name, title, group, error }]. Con error, la subida entra
   * directamente en «Error» sin Reintentar (por ejemplo, un ZIP dañado). Devuelve las claves.
   */
  function addSources(sources, { album = null, trackArtists = [] } = {}) {
    const keys = [];
    const sourceList = Array.from(sources ?? []);
    const artists = sourceList.length === trackArtists.length ? trackArtists : [];
    for (const [index, source] of sourceList.entries()) {
      const key = newKey();
      const item = createItem({
        key,
        name: source?.name || 'Sin nombre',
        title: source?.title ?? '',
        createdAt: now(),
        group: source?.group,
        album: source?.album ?? album,
        artist: source?.artist ?? artists[index] ?? '',
      });
      if (source?.error) {
        entries.push({ item: { ...item, state: S.ERROR, error: String(source.error), retryable: false }, file: null, bytes: null });
      } else {
        entries.push({ item, file: source?.file ?? null, bytes: null });
      }
      keys.push(key);
    }
    if (keys.length > 0) emit();
    schedule();
    return keys;
  }

  return {
    /** Copia de las subidas, en el orden en que se eligieron. */
    items: snapshot,
    /** listener(items) tras cada cambio. Devuelve la función para dejar de escuchar. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Añade archivos a la cola (se convierten de uno en uno y en orden, y se envían hasta dos a la vez). Devuelve las claves. */
    add(files, { titleOf = (file) => file?.name ?? '', album = null, trackArtists = [] } = {}) {
      return addSources(Array.from(files ?? []).map((file) => ({ file, name: file?.name, title: titleOf(file) })), { album, trackArtists });
    },
    addSources,
    /** Vuelve a poner en cola una subida con error. true si se ha podido. */
    retry(key) {
      const entry = find(key);
      if (!entry || !dispatch(entry, { type: 'retry' })) return false;
      schedule();
      return true;
    },
    /**
     * Recupera lo guardado en localStorage y, para cada copia local pendiente sin subida conocida (por ejemplo, si
     * el almacenamiento estaba bloqueado), una subida en error con Reintentar. Comprueba songs.json enseguida.
     */
    restore({ pendingCopies = [] } = {}) {
      const restored = parseItems(readStorage(storage));
      const known = new Set(entries.map((entry) => entry.item.key));
      for (const item of restored) {
        if (known.has(item.key)) continue;
        entries.push({ item, file: null, bytes: null });
        known.add(item.key);
      }
      const withCopy = new Set(entries.map((entry) => entry.item.localId).filter(Boolean));
      for (const copy of pendingCopies) {
        if (!copy?.id || withCopy.has(copy.id)) continue;
        const item = { ...createItem({ key: newKey(), name: copy.title, title: copy.title, createdAt: copy.createdAt ?? 0 }), localId: copy.id };
        entries.push({ item: { ...item, state: S.ERROR, error: INTERRUPTED_TEXT, retryable: true }, file: null, bytes: null });
      }
      emit();
      if (entries.some((entry) => WAITING_STATES.includes(entry.item.state) || entry.item.state === S.SLOW)) inBackground(check());
      inBackground(resolveFailed());
    },
    /** Estado de una subida por el id de su copia local, o null. */
    byLocalId(localId) {
      const entry = entries.find((candidate) => candidate.item.localId === localId);
      return entry ? { ...entry.item } : null;
    },
    /** ¿Hay archivos convirtiéndose, subiéndose o sin publicar aún? (perderlos al cerrar la página sí importa). */
    busy: () => entries.some((entry) => entry.unpublished || [S.QUEUED, S.CONVERTING, S.SENDING].includes(entry.item.state)),
    /**
     * Quita todas las subidas («Vaciar historial»). Las que no se han publicado se paran y ya no se publican, tampoco desde el
     * servidor: se tira lo que hubiera llegado. De las publicadas solo se olvida el seguimiento. Las copias guardadas en el
     * navegador las borra quien llama (clearUploads, en app.js), que sabe cuáles son. Una publicación que el servidor ya tenga
     * a medias no se puede parar: esa canción sale en la biblioteca como cualquier otra.
     */
    clearAll() {
      const cleared = entries.splice(0, entries.length);
      ready.splice(0, ready.length);
      for (const entry of cleared) entry.dropped = true;
      emit();
      // Lo que se está enviando se tira cuando acaba el envío (schedule): ahora mismo aún no está entero en el servidor.
      inBackground(discard(cleared.filter((entry) => entry.item.state !== S.PUBLISHED && !sending.has(entry))));
    },
    /** Olvida entries cuyo songId asignado está en la lista (típicamente, tras eliminar la canción del catálogo).
     *  Evita acumular trackers de subidas ya borradas (dejaba el icono "No se ha podido subir"). Devuelve cuántas. */
    forgetBySongIds(songIds) {
      const set = new Set(Array.isArray(songIds) ? songIds : [songIds]);
      if (set.size === 0) return 0;
      const before = entries.length;
      for (let i = entries.length - 1; i >= 0; i--) {
        const item = entries[i].item;
        if (item.songId && set.has(item.songId)) entries.splice(i, 1);
      }
      const removed = before - entries.length;
      if (removed > 0) emit();
      return removed;
    },
    /** Comprueba songs.json ahora mismo (pruebas y vuelta a la pestaña). */
    checkNow: () => inBackground(check()),
    /**
     * Termina cuando no queda trabajo en segundo plano, también el que lance ese mismo trabajo (no espera a los
     * temporizadores pendientes). Las pruebas lo esperan en vez de dar un número fijo de vueltas al bucle.
     */
    async idle() {
      while (background.size > 0) await Promise.allSettled([...background]);
    },
    dispose() {
      disposed = true;
      if (pollTimer !== null) clearTimer(pollTimer);
      for (const timer of pauseTimers) clearTimer(timer);
      pauseTimers.clear();
      listeners.clear();
    },
  };
}

let keySeq = 0;
function defaultKey() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  } catch {
    // Sin crypto: un contador basta para esta visita.
  }
  keySeq += 1;
  return `subida-${Date.now().toString(36)}-${keySeq}`;
}
