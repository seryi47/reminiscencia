// Acciones declarativas sobre el catálogo (ADR-0052). FUNCIONES PURAS: reciben un catálogo y devuelven uno nuevo + un
// evento que describe el cambio. No tocan R2 ni esperan nada; su único trabajo es validar y aplicar.
//
// El id de una canción sale de su contenido (`songIdFor`: S + 16 primeros hex del sha256; ADR-0059); el de una carpeta es
// aleatorio (`nextId('F')`). Las validaciones son las mínimas que mantienen la integridad referencial (no admite
// folder_id que no existe, no admite borrar un folder con hijos, no admite subir dos canciones con el mismo sha256).
//
// Excepción puntual (ADR-0048 ampliado, 2026-12-23): `addBuzonSongs` es async porque, opcionalmente, consulta la base
// D1 de huellas acústicas para rechazar una canción cuya GRABACIÓN ya está en la biblioteca con otros metadatos (una
// re-subida renombrada, o con sha256 nuevo porque viene recomprimida). Sin `opts.db` o sin `incoming.fingerprint`, el
// flujo síncrono histórico es idéntico al de antes.

import { isPublic } from './catalog.js';
import { findSongByFingerprint } from './recognize-lookup.js';
import { cleanIncomingSong, knownArtists } from '../../frontend/web/server/clean-incoming-song.js';
import { isPossibleDuplicate } from '../../frontend/web/js/duplicates.js';

const HEX = '0123456789abcdef';

/** Genera `S` o `F` + 16 hex al azar. Para canciones solo es el recurso cuando no sirve el id del contenido (songIdFor). */
export function nextId(kind) {
  const prefix = kind === 'S' ? 'S' : 'F';
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) hex += HEX[b >>> 4] + HEX[b & 0x0f];
  return prefix + hex;
}

/** Error con código HTTP. `extra` se añade al JSON de la respuesta y `headers`, a sus cabeceras. */
class ActionError extends Error {
  constructor(status, message, extra = {}, headers = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
    this.headers = headers;
  }
}

/**
 * Id de una canción según su contenido: `S` + los 16 primeros hexadecimales del sha256 del fichero subido. Es el formato
 * de siempre (backend/sonidos/catalog.py, DATABASE.md) y el que calculan la web y la APK antes de subir; entre ADR-0052 y
 * ADR-0059 el Worker lo generaba al azar, y ningún cliente reconocía su propia canción al verla publicada. Null sin sha256.
 */
export function songIdFor(sha256) {
  return typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) ? `S${sha256.slice(0, 16)}` : null;
}

/** Devuelve una copia honda ligera (solo lo que vamos a tocar: arrays de folders/songs/imported_playlists). */
function cloneCatalog(catalog) {
  return {
    version: catalog.version,
    updated_at: catalog.updated_at,
    folders: catalog.folders.map((f) => ({ ...f })),
    songs: catalog.songs.map((s) => ({ ...s, tags: Array.isArray(s.tags) ? [...s.tags] : [] })),
    // 2026-12-23: memoria entre importaciones (dedup playlist YouTube). Si el catálogo trae `imported_playlists`
    // (top-level), lo propagamos como array de clones ligeros; si no, queda undefined y el consumidor decide.
    ...(Array.isArray(catalog.imported_playlists)
      ? { imported_playlists: catalog.imported_playlists.map((p) => ({ ...p })) }
      : {}),
  };
}

/** Regex AMPLIO para folder_id que viene del cliente como «playlist YouTube» (any prefix, 10-64 chars de
 * `[A-Za-z0-9_-]`). Lo usa `addBuzonSongs` para registrar en `imported_playlists` CUALQUIER playlist que
 * el cliente propague (web y APK ya aceptan ese rango), no sólo las de prefijo oficial. Así playlists tipo
 * `LM…` (Liked Music) o ids legacy no se pierden en la memoria entre importaciones (fix auditoría 2026-12-23).
 * El autocreado de `youtube_playlist_id` en la carpeta sigue limitado a prefijos conocidos (es señal
 * informativa sobre la procedencia, no funcional).
 */
const YOUTUBE_PLAYLIST_FOLDER_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;
/** Detecta como YT playlist CUALQUIER folder_id dentro del rango aceptado. Devuelve false para los F+16hex
 * de folders creados a mano (longitud 17, empieza por F pero tiene mezcla hex válida → también la cubre el
 * regex; se descartan por ir con prefijo F y por que su creación nunca sucede desde flujo de YouTube). */
export function looksLikeYoutubePlaylistFolderId(id) {
  return typeof id === 'string' && YOUTUBE_PLAYLIST_FOLDER_ID_RE.test(id) && !/^F[0-9a-f]{16}$/.test(id);
}

/** Regex para IDs de playlist de YouTube: YouTube usa prefijos PL/OL/RD/UU/FL. Mismo set que el folder_id
 *  autodetectado en addBuzonSongs (2026-12-14). */
const YOUTUBE_PLAYLIST_ID_RE = /^(PL|OL|RD|UU|FL)[A-Za-z0-9_-]{1,62}$/;

/** True si `id` tiene la forma de un playlist ID de YouTube. */
export function isYoutubePlaylistId(id) {
  return typeof id === 'string' && YOUTUBE_PLAYLIST_ID_RE.test(id);
}

function findSong(catalog, songId) {
  const song = catalog.songs.find((s) => s.id === songId);
  if (!song) throw new ActionError(404, `No existe la canción ${songId}.`);
  return song;
}

function findFolder(catalog, folderId) {
  const folder = catalog.folders.find((f) => f.id === folderId);
  if (!folder) throw new ActionError(404, `No existe el álbum ${folderId}.`);
  return folder;
}

const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');

/** Las canciones de un álbum como las ven la web y la APK: sin las ocultas (ADR-0061) y por número de pista (ADR-0026). */
const albumSongs = (catalog, folderId) => catalog.songs
  .filter((song) => song.folder_id === folderId && isPublic(song))
  .sort((a, b) => (a.track ?? Number.MAX_SAFE_INTEGER) - (b.track ?? Number.MAX_SAFE_INTEGER));

/** Guarda el orden de un álbum: `track`, desde 1, que es el campo que leen los clientes. */
const numberTracks = (songs) => songs.forEach((song, index) => { song.track = index + 1; });

const ACTIONS = {
  rename_song(catalog, params) {
    const title = trimmed(params?.new_title);
    if (!title) throw new ActionError(400, 'rename_song: falta new_title.');
    const song = findSong(catalog, params?.song_id);
    song.title = title;
    return { kind: 'rename_song', song_id: song.id, new_title: title };
  },
  rename_folder(catalog, params) {
    const name = trimmed(params?.new_name);
    if (!name) throw new ActionError(400, 'rename_folder: falta new_name.');
    const folder = findFolder(catalog, params?.folder_id);
    folder.name = name;
    const event = { kind: 'rename_folder', folder_id: folder.id, new_name: name };
    if (typeof params?.artist === 'string') {
      const artist = params.artist.trim();
      if (artist) folder.artist = artist;
      else delete folder.artist;
      event.artist = artist;
    }
    return event;
  },
  move_song(catalog, params) {
    const folderId = params?.folder_id;
    if (folderId !== null && folderId !== undefined) findFolder(catalog, folderId);
    const song = findSong(catalog, params?.song_id);
    song.folder_id = folderId ?? null;
    return { kind: 'move_song', song_id: song.id, folder_id: song.folder_id };
  },
  /** ADR-0046 ampliado 2026-12-25: permite fijar la ganancia LUFS de una canción ya publicada, para que el pipeline
   *  cliente (o scripts offline) pueda rellenar el `gain_db` sin tener que ejecutar `analizar_volumen.py` en cada
   *  caso. Rango de cordura igual al que valida loudness.py (GAIN_MIN_DB=-15, GAIN_MAX_DB=12). `null` lo borra. */
  set_gain_db(catalog, params) {
    const song = findSong(catalog, params?.song_id);
    const raw = params?.gain_db;
    if (raw === null) {
      delete song.gain_db;
      return { kind: 'set_gain_db', song_id: song.id, gain_db: null };
    }
    if (!Number.isFinite(raw) || raw < -15 || raw > 12) {
      throw new ActionError(400, 'set_gain_db: debe ser null o un número entre -15 y 12 dB.');
    }
    song.gain_db = raw;
    return { kind: 'set_gain_db', song_id: song.id, gain_db: raw };
  },
  move_folder(catalog, params) {
    const folder = findFolder(catalog, params?.folder_id);
    const parentId = params?.parent_id ?? null;
    if (parentId === folder.id) throw new ActionError(400, 'move_folder: un álbum no puede ser su propio padre.');
    if (parentId !== null) findFolder(catalog, parentId);
    folder.parent_id = parentId;
    return { kind: 'move_folder', folder_id: folder.id, parent_id: parentId };
  },
  set_cover(catalog, params) {
    // El resto de clientes (web catalog.js, player.js; mobile song.dart) leen `song.cover`, no `song.cover_id`:
    // es una ruta de R2 tipo "covers/Sxxx.jpg" (ADR-0016). Si escribiéramos cover_id la UI no vería el cambio.
    // Aceptamos `cover` (canónico) y `cover_id` (compat con el payload antiguo de edit-remote.js).
    const raw = typeof params?.cover === 'string' ? params.cover
      : typeof params?.cover_id === 'string' ? params.cover_id : null;
    // Validación: rutas de covers ("covers/Sxxx.jpg"), tokens base64 y hex (sha256). `/`, `+`, `=` y `.` admitidos.
    if (raw !== null && !/^[A-Za-z0-9_+/=.-]{1,256}$/.test(raw)) {
      throw new ActionError(400, 'set_cover: valor de portada no válido.');
    }
    const song = findSong(catalog, params?.song_id);
    song.cover = raw;
    return { kind: 'set_cover', song_id: song.id, cover: raw };
  },
  delete_song(catalog, params) {
    const song = findSong(catalog, params?.song_id);
    // Se van también sus copias ocultas, que solo servían para no repetirla: si se quedaran, al importarla otra vez volvería una
    // de ellas, con su nombre y su audio de antes (ADR-0061).
    const copies = catalog.songs.filter((s) => s.duplicate_of === song.id && !isPublic(s)).map((s) => s.id);
    catalog.songs = catalog.songs.filter((s) => s.id !== song.id && !copies.includes(s.id));
    return { kind: 'delete_song', song_id: song.id, ...(copies.length ? { copies } : {}) };
  },
  /** ADR-0046 ampliado 2026-12-25: guarda el true peak (dBFS) medido para la canción. El reproductor puede usarlo
   *  para limitar la ganancia aplicada y evitar clipping intersample (TP_post = TP + gain + comp ≤ 0). `null` lo borra.
   *  Rango de cordura: -60..+20 dBFS cubre cualquier mastering real. */
  set_true_peak_db(catalog, params) {
    const song = findSong(catalog, params?.song_id);
    const raw = params?.true_peak_db;
    if (raw === null) {
      delete song.true_peak_db;
      return { kind: 'set_true_peak_db', song_id: song.id, true_peak_db: null };
    }
    if (!Number.isFinite(raw) || raw < -60 || raw > 20) {
      throw new ActionError(400, 'set_true_peak_db: debe ser null o un número entre -60 y +20 dBFS.');
    }
    song.true_peak_db = raw;
    return { kind: 'set_true_peak_db', song_id: song.id, true_peak_db: raw };
  },
  /** Vuelve a marcar una canción publicada (deshace `unpublish_song`). Útil para rescatar canciones ocultadas cuyo
   *  audio ha sido re-subido. ADR-0046 ampliado 2026-12-25. */
  publish_song(catalog, params) {
    const song = findSong(catalog, params?.song_id);
    song.public = true;
    delete song.duplicate_of;
    return { kind: 'publish_song', song_id: song.id };
  },
  /** Oculta una canción; se deshace con `publish_song`. `duplicate_of` (opcional) apunta de qué canción a la vista es copia:
   *  sin eso, volver a importar su vídeo la enseñaba otra vez al lado de la buena (ADR-0061). */
  unpublish_song(catalog, params) {
    const song = findSong(catalog, params?.song_id);
    const event = { kind: 'unpublish_song', song_id: song.id };
    if (params?.duplicate_of !== undefined) {
      const kept = findSong(catalog, params.duplicate_of);
      if (kept.id === song.id || kept.public === false) {
        throw new ActionError(400, 'unpublish_song: la canción que se queda tiene que ser otra y estar a la vista.');
      }
      for (const copy of catalog.songs) if (copy.duplicate_of === song.id) copy.duplicate_of = kept.id;
      song.duplicate_of = kept.id;
      event.duplicate_of = kept.id;
    }
    song.public = false;
    return event;
  },
  delete_folder(catalog, params) {
    const folder = findFolder(catalog, params?.folder_id);
    // 2026-12-22 (ADR-0047): sus canciones NO se borran, suben al nivel superior (parent del
    // folder, o raíz si el folder estaba en raíz). Hasta hoy la acción era "pura" y lanzaba 409
    // si el folder tenía contenido; ningún cliente movía las canciones antes de pedir el borrado,
    // así que en la práctica el botón «Eliminar álbum» de la APK y la web siempre fallaba con
    // «aún tiene contenido». Ahora la acción es atómica: cascade por diseño.
    const parentId = folder.parent_id ?? null;
    // Subfolders directos también suben al parent del folder borrado.
    let foldersMoved = 0;
    for (const f of catalog.folders) {
      if (f.parent_id === folder.id) { f.parent_id = parentId; foldersMoved += 1; }
    }
    let songsMoved = 0;
    for (const s of catalog.songs) {
      if (s.folder_id === folder.id) { s.folder_id = parentId; songsMoved += 1; }
    }
    catalog.folders = catalog.folders.filter((f) => f.id !== folder.id);
    return { kind: 'delete_folder', folder_id: folder.id, songs_moved: songsMoved, folders_moved: foldersMoved, new_parent_id: parentId };
  },
  create_folder(catalog, params) {
    const name = trimmed(params?.name);
    if (!name) throw new ActionError(400, 'create_folder: falta name.');
    const parentId = params?.parent_id ?? null;
    if (parentId !== null) findFolder(catalog, parentId);
    const folder = { id: nextId('F'), name, parent_id: parentId };
    const artistParam = typeof params?.artist === 'string' ? params.artist.trim() : undefined;
    if (artistParam) folder.artist = artistParam;
    if (typeof params?.youtube_playlist_id === 'string') folder.youtube_playlist_id = params.youtube_playlist_id;
    catalog.folders.push(folder);
    const event = { kind: 'create_folder', folder_id: folder.id, name: folder.name, parent_id: parentId };
    if (artistParam) event.artist = artistParam;
    return event;
  },
  set_year(catalog, params) {
    const year = Number(params?.year);
    if (!Number.isInteger(year) || year < 1800 || year > 2200) throw new ActionError(400, 'set_year: año fuera de rango.');
    const song = findSong(catalog, params?.song_id);
    song.year = year;
    return { kind: 'set_year', song_id: song.id, year };
  },
  set_artist(catalog, params) {
    const artist = trimmed(params?.artist);
    if (!artist) throw new ActionError(400, 'set_artist: falta artist.');
    const song = findSong(catalog, params?.song_id);
    song.artist = artist;
    return { kind: 'set_artist', song_id: song.id, artist };
  },
  set_tags(catalog, params) {
    if (!Array.isArray(params?.tags)) throw new ActionError(400, 'set_tags: tags debe ser una lista.');
    const tags = params.tags.map((t) => trimmed(t)).filter(Boolean);
    const song = findSong(catalog, params?.song_id);
    song.tags = tags;
    return { kind: 'set_tags', song_id: song.id, tags };
  },
  set_track_index(catalog, params) {
    const song = findSong(catalog, params?.song_id);
    if (song.folder_id === null || song.folder_id === undefined) {
      throw new ActionError(400, 'La canción no pertenece a un álbum');
    }
    const rawIndex = Number(params?.index);
    if (!Number.isInteger(rawIndex)) throw new ActionError(400, 'set_track_index: index debe ser un entero.');
    const siblings = albumSongs(catalog, song.folder_id);
    const currentPos = siblings.indexOf(song);
    const targetIndex = Math.max(0, Math.min(rawIndex, siblings.length - 1));
    const ordered = siblings.filter((s) => s !== song);
    ordered.splice(targetIndex, 0, song);
    numberTracks(ordered);
    return {
      kind: 'set_track_index',
      song_id: song.id,
      folder_id: song.folder_id,
      from: currentPos,
      to: targetIndex,
    };
  },
  reorder_folder(catalog, params) {
    const folder = findFolder(catalog, params?.folder_id);
    if (!Array.isArray(params?.order)) throw new ActionError(400, 'reorder_folder: order debe ser una lista de ids.');
    // Las ocultas no cuentan: los clientes no las ven, y si vienen es que la lista es de antes de ocultarlas.
    const hidden = new Set(catalog.songs.filter((s) => !isPublic(s)).map((s) => s.id));
    const order = params.order.filter((id) => !hidden.has(id));
    const songs = new Map(albumSongs(catalog, folder.id).map((s) => [s.id, s]));
    if (!sameSet(order, [...songs.keys()])) throw new ActionError(400, 'order no coincide con las canciones del álbum');
    numberTracks(order.map((id) => songs.get(id)));
    return { kind: 'reorder_folder', folder_id: folder.id, order };
  },
  set_song_fields(catalog, params) {
    const song = findSong(catalog, params?.song_id);
    const fields = params?.fields;
    if (!fields || typeof fields !== 'object') throw new ActionError(400, 'set_song_fields: falta fields.');
    const changes = {};
    if ('title' in fields) {
      const title = trimmed(fields.title);
      if (!title) throw new ActionError(400, 'set_song_fields: title no puede estar vacío.');
      song.title = title;
      changes.title = title;
    }
    if ('artist' in fields) {
      const artist = trimmed(fields.artist);
      if (!artist) throw new ActionError(400, 'set_song_fields: artist no puede estar vacío.');
      song.artist = artist;
      changes.artist = artist;
    }
    if ('year' in fields) {
      const year = Number(fields.year);
      if (!Number.isInteger(year) || year < 1800 || year > 2200) {
        throw new ActionError(400, 'set_song_fields: año fuera de rango.');
      }
      song.year = year;
      changes.year = year;
    }
    if ('tags' in fields) {
      if (!Array.isArray(fields.tags)) throw new ActionError(400, 'set_song_fields: tags debe ser una lista.');
      const tags = fields.tags.map((t) => trimmed(t)).filter(Boolean);
      song.tags = tags;
      changes.tags = tags;
    }
    if (Object.keys(changes).length === 0) throw new ActionError(400, 'set_song_fields: no hay campos que actualizar.');
    return { kind: 'set_song_fields', song_id: song.id, changes };
  },
  // Rescate de huérfanas (2026-12-20): canciones con metadatos (duration_s, title, artist) pero
  // `audio=null` en el catálogo cuyo fichero `audio/<id>.opus` SÍ existe en el bucket público. Esto
  // ocurrió para 239 canciones por un bug del pipeline antiguo (biblioteca.yml, retirado por
  // ADR-0052) que escribía al bucket pero no actualizaba el campo `audio`. El caller verifica con
  // una HEAD a /audio/<id>.opus que el fichero existe antes de llamar a la acción, y pasa su
  // size_bytes del Content-Length. No calcula sha256 ni gain_db (se recomputan en el próximo
  // pipeline que las toque); solo re-engancha la canción al fichero ya presente.
  link_audio_by_id(catalog, params) {
    const song = findSong(catalog, params?.song_id);
    if (song.audio) throw new ActionError(409, `link_audio_by_id: la canción ${song.id} ya tiene audio.`);
    const sizeBytes = Number(params?.size_bytes);
    if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > 500 * 1024 * 1024) {
      throw new ActionError(400, 'link_audio_by_id: size_bytes fuera de rango.');
    }
    song.audio = `audio/${song.id}.opus`;
    song.size_bytes = sizeBytes;
    return { kind: 'link_audio_by_id', song_id: song.id, audio: song.audio, size_bytes: sizeBytes };
  },

  // Recortador de audio (ADR-0053): actualiza sha256, duración, tamaño y la ?v= del audio tras un recorte.
  // No cambia el id de la canción (ni la r2Key): «Me gusta» y listas siguen apuntando bien. La `audio` del
  // catálogo se sobreescribe con `audio/S<id>.opus?v=<8 hex de sha256>` para invalidar la caché inmutable.
  replace_song_audio(catalog, params) {
    const song = findSong(catalog, params?.song_id);
    const sha256 = typeof params?.sha256 === 'string' ? params.sha256.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new ActionError(400, 'replace_song_audio: sha256 debe ser 64 hex.');
    const durationS = Number(params?.duration_s);
    if (!Number.isFinite(durationS) || durationS <= 0 || durationS > 36000) {
      throw new ActionError(400, 'replace_song_audio: duration_s fuera de rango (1..36000).');
    }
    const sizeBytes = Number(params?.size_bytes);
    if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > 500 * 1024 * 1024) {
      throw new ActionError(400, 'replace_song_audio: size_bytes fuera de rango.');
    }
    song.sha256 = sha256;
    song.duration_s = durationS;
    song.size_bytes = sizeBytes;
    // Cache-busting: `audio/S<id>.opus?v=<primeros 8 hex de sha256>`. El Worker ignora la query al leer R2
    // (audio.js usa `audioKeyOf(pathname)`), pero el navegador la trata como URL distinta y refetch-ea.
    song.audio = `audio/${song.id}.opus?v=${sha256.slice(0, 8)}`;
    return {
      kind: 'replace_song_audio',
      song_id: song.id,
      sha256,
      duration_s: durationS,
      size_bytes: sizeBytes,
    };
  },
};

function sameSet(left, right) {
  if (left.length !== right.length) return false;
  const seen = new Set(left);
  for (const id of right) if (!seen.has(id)) return false;
  return true;
}

/** Aplica una acción a una copia del catálogo. Devuelve { catalog: nuevo, event }. No muta la entrada. */
export function applyAction(catalog, action, params) {
  const fn = ACTIONS[action];
  if (typeof fn !== 'function') throw new ActionError(400, `Acción no soportada: ${action}`);
  const next = cloneCatalog(catalog);
  const event = fn(next, params);
  return { catalog: next, event };
}

/** Lista las acciones soportadas (para introspección y pruebas). */
export function supportedActions() {
  return Object.keys(ACTIONS);
}

/** Añade una serie de canciones del buzón al catálogo. Rechaza duplicados por sha256. */
/** Tope duro de canciones por petición al buzón (ADR-0052). Un payload más grande probablemente es un error del
 * cliente o un abuso, y escribirlo haría crecer el catálogo a muchos MB en una sola transacción. El Worker rechaza
 * con 400 claro; la UI debería subir en lotes más pequeños si de verdad necesita publicar tanto.
 * 500 da margen al batching de Spotify transfer (ADR-0044 habla de lotes hasta 300).  */
const BUZON_MAX_SONGS_PER_CALL = 500;

/** Una canción con el mismo contenido publicada hace menos que esto es un reintento (se perdió la respuesta), no un duplicado. */
const RETRY_WINDOW_MS = 15 * 60 * 1000;

/** Margen para que el cliente complete con sus datos una canción que publicó antes el reconciliador. Pasado un día, el
 * título puede haberlo corregido alguien a mano y ya no se toca. */
const ENRICH_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Origen de las filas que publica el reconciliador con el nombre del fichero (reconciler.js), a falta de datos mejores. */
export const RECONCILER_SOURCE = 'reconciler-orphan';

const existingOf = (song) => ({ id: song.id, title: song.title, artist: song.artist ?? null });

/** Rango de cordura de la ganancia, igual que loudness.py (GAIN_MIN_DB=-15, GAIN_MAX_DB=12; ADR-0046). */
const validGain = (value) => Number.isFinite(value) && value >= -15 && value <= 12;

/**
 * La carpeta de una canción entrante (null si no lleva). Si no existe, se crea con el id exacto que viene: el import de
 * playlists de YouTube manda folder_id = <id de la playlist> sin crearla antes, y rechazarlo hacía fallar TODAS sus
 * publicaciones (2026-12-14). Si parece una playlist de YouTube, se marca como `youtube_playlist_id`.
 */
function ensureFolder(catalog, incoming) {
  const folderId = incoming?.folder_id ?? null;
  if (folderId === null || catalog.folders.some((folder) => folder.id === folderId)) return folderId;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(folderId)) throw new ActionError(400, `buzon: folder_id inválido: ${folderId}.`);
  const folder = { id: folderId, name: trimmed(incoming?.folder_name) || trimmed(incoming?.album) || folderId, parent_id: null };
  if (/^(PL|OL|RD|UU|FL)/.test(folderId)) folder.youtube_playlist_id = folderId;
  catalog.folders.push(folder);
  return folderId;
}

/**
 * Añade canciones del buzón al catálogo. Rechaza duplicados por sha256 (histórico) y, si `opts.db` es la base D1 de
 * huellas y el cliente adjunta `incoming.fingerprint = {hashes, offsets}`, también por match acústico fichero-vs-fichero
 * con umbrales estrictos (ADR-0048 ampliado, 2026-12-23). Sin `opts.db` o sin `fingerprint`, se comporta igual que antes.
 * Es async para poder consultar la D1.
 *
 * Nota de rendimiento (2026-12-23, tuning post code-review): el filtro acústico SOLO se activa cuando el batch trae
 * UNA canción (`songs.length === 1`). Motivo: cada `findSongByFingerprint` hace hasta 20 SELECTs secuenciales a D1
 * (DB_LOOKUP_BATCH=100 sobre ~2000 hashes únicos), y aplicarlo en bucle a un batch grande (p. ej. Spotify transfer con
 * 300 canciones) dispararía miles de subrequests y arriesgaría el presupuesto CPU/subrequest del Worker. En la
 * práctica todas las subidas de web/APK publican 1 canción por POST (ver `frontend/web/js/app.js:publishToCatalog`
 * → `publishBuzon([payload])`), así que el filtro cubre el 100% de ese flujo. En batches multi-canción (histórico y
 * teórico), el filtro se desactiva: el sha256 dedup sigue cazando re-subidas idénticas, y una paralelización con
 * cap (Promise.all + pLimit) tampoco resolvía la presión de subrequests. Si en el futuro hace falta filtrar batches,
 * el camino limpio es exigir que el cliente llame uno a uno (o abrir un endpoint dedicado con semántica aparte).
 *
 * Devuelve { catalog, event, placements, unchanged } (ADR-0059): placements[i] = { id, title, artist, status } de
 * songs[i], con status «added» (fila nueva), «republished» (estaba retirada), «enriched» (la había puesto el
 * reconciliador con el nombre del fichero) o «existing» (reintento: ya estaba, no hay nada que cambiar). `unchanged` es
 * true si no hay nada que escribir. Los 409 llevan { code: 'duplicate', existing, same_content }.
 *
 * Opciones: `db` (base D1 de huellas), `lookup` (sustituye a findSongByFingerprint; para no repetir la consulta al
 * replanificar), `ids` (id reservado para songs[i]) y `adopted` (Set de ids retirados que vuelven con el audio que llega,
 * porque el suyo ya no estaba).
 */
export async function addBuzonSongs(catalog, songs, opts = {}) {
  if (!Array.isArray(songs) || songs.length === 0) throw new ActionError(400, 'buzon: falta la lista de canciones.');
  if (songs.length > BUZON_MAX_SONGS_PER_CALL) {
    throw new ActionError(400, `buzon: demasiadas canciones en una sola llamada (${songs.length}); el máximo es ${BUZON_MAX_SONGS_PER_CALL}.`);
  }
  const next = cloneCatalog(catalog);
  // Mapa sha256 → canción existente (la referencia dentro de next.songs para poder mutarla).
  const bySha = new Map();
  for (const s of next.songs) if (s.sha256) bySha.set(s.sha256, s);
  const byId = new Map();
  for (const s of next.songs) byId.set(s.id, s);
  const added = [];
  const republished = [];
  const enriched = [];
  const placements = [];
  const place = (song, status) => placements.push({ id: song.id, title: song.title, artist: song.artist ?? null, status });
  /** Vuelve a enseñar una canción oculta. Si su sitio ya lo ocupa otra a la vista (de la que es copia, o con su mismo
   *  audio), no: es una repetida, y el 409 dice cuál es la buena (ADR-0061). */
  const republish = (song, incoming, { sameContent = false } = {}) => {
    const kept = next.songs.find((other) => other.public !== false
      && (other.id === song.duplicate_of || (song.sha256 && other.sha256 === song.sha256)));
    if (kept) {
      throw new ActionError(409, `buzon: la canción ${song.title} ya estaba en la biblioteca como «${kept.title}» (id ${kept.id}).`,
        { code: 'duplicate', existing: existingOf(kept), same_content: sameContent });
    }
    song.public = true;
    delete song.duplicate_of;
    if (opts?.adopted?.has(song.id)) {
      // Su audio ya no estaba y se queda con el que llega: los datos de la fila tienen que ser los de ese fichero.
      song.sha256 = incoming.sha256;
      song.audio = `audio/${song.id}.opus?v=${incoming.sha256.slice(0, 8)}`;
      song.size_bytes = Number.isInteger(incoming.size_bytes) ? incoming.size_bytes : null;
      if (Number.isFinite(incoming.duration_s)) song.duration_s = incoming.duration_s;
      if (validGain(incoming.gain_db)) song.gain_db = incoming.gain_db; else delete song.gain_db;
      delete song.true_peak_db;
    }
    republished.push(song.id);
    place(song, 'republished');
  };
  // Ver nota en el JSDoc: el filtro acústico sólo corre con batches de 1 canción, para acotar subrequests a D1.
  const fingerprintFilterEnabled = songs.length === 1;
  const knownAs = knownArtists(next.songs);
  for (const [index, incoming] of songs.entries()) {
    // Fix 2026-12-25 (import YT «Los del Espacio»): aplicamos clean_song mínimo para no publicar títulos del tipo
    // «Los Del Espacio - LIT killah, Duki, Emilia, …» con artist="Desconocido". Antes lo hacía buzon.yml retirado
    // (ADR-0032), ahora lo hace el Worker. Con el artista puesto, solo quita del título lo que lo
    // repite («KAROL G, Judeline - BbY WOW»). Admite `channel` opcional (del proxy YouTube) para desambiguar el split.
    const cleaned = cleanIncomingSong({
      title: incoming?.title,
      artist: incoming?.artist,
      channel: incoming?.channel,
    }, { knownAs });
    const title = trimmed(cleaned.title);
    const cleanedArtist = trimmed(cleaned.artist);
    if (!title) throw new ActionError(400, 'buzon: una canción no tiene título.');
    const contentId = songIdFor(incoming?.sha256);
    // Mismo contenido: por sha256 o, en las canciones de antes de ADR-0052 (que no lo guardan), por el id, que sale de él.
    const byContentId = contentId ? byId.get(contentId) : null;
    const existing = bySha.get(incoming?.sha256) ?? (byContentId && !byContentId.sha256 ? byContentId : null);
    if (incoming?.sha256 && existing) {
      // ADR-0041 + fix 2026-11-27: si ya existía pero estaba unpublished (public:false), la REPUBLICAMOS en lugar
      // de rechazar con 409. El usuario está intentando subirla claramente con intención de verla; no hay por qué
      // obligarle a saber la diferencia entre unpublish y delete real.
      if (existing.public === false) {
        republish(existing, incoming, { sameContent: true });
        continue;
      }
      const ageMs = Date.now() - Date.parse(existing.added_at); // NaN (y ninguna de las dos ventanas) sin added_at.
      if (existing.source === RECONCILER_SOURCE && ageMs < ENRICH_WINDOW_MS) {
        // El reconciliador se adelantó y la publicó con el nombre del fichero: los datos del cliente son los buenos.
        existing.title = title;
        if (cleanedArtist) existing.artist = cleanedArtist;
        if (Number.isFinite(incoming.duration_s)) existing.duration_s = incoming.duration_s;
        if (validGain(incoming.gain_db)) existing.gain_db = incoming.gain_db;
        if (incoming.folder_id) existing.folder_id = ensureFolder(next, incoming);
        existing.source = incoming.source ?? 'buzon';
        enriched.push(existing.id);
        place(existing, 'enriched');
        continue;
      }
      // Publicar es repetible: si al móvil se le cortó la respuesta y vuelve a pedirlo, la canción que acaba de entrar es
      // la suya. Con un 409 la APK 1.4.84 se quedaba sin saber su id y la fila «Publicándose…» no se iba.
      if (ageMs < RETRY_WINDOW_MS) {
        place(existing, 'existing');
        continue;
      }
      // Si lleva tiempo publicada, el 409 sigue teniendo sentido: es un duplicado real innecesario.
      throw new ActionError(409, `buzon: la canción ${title} ya estaba publicada (sha256 duplicado).`, { code: 'duplicate', existing: existingOf(existing), same_content: true });
    }
    // Dedup «acústico» (ADR-0048 ampliado, 2026-12-23): si la petición trae huella y hay base D1, miramos si la
    // misma GRABACIÓN ya está en la biblioteca con OTROS metadatos (p. ej. renombrada, otro artista, sin sha256
    // previo). Umbrales estrictos para no confundir covers o versiones distintas con «la misma»: solo pasa un
    // match con mucho peso histográmico y confianza alta. Sin huella o sin DB, se continúa normal.
    const fingerprint = incoming?.fingerprint;
    if (fingerprintFilterEnabled && opts?.db && fingerprint && Array.isArray(fingerprint.hashes)
        && Array.isArray(fingerprint.offsets) && fingerprint.hashes.length > 0) {
      const match = await (opts.lookup ?? findSongByFingerprint)({
        db: opts.db,
        hashes: fingerprint.hashes,
        offsets: fingerprint.offsets,
      });
      if (match.matched && match.songId) {
        const alike = byId.get(match.songId);
        if (alike) {
          // Mismo comportamiento que sha256 duplicado: si estaba unpublished, republica; si ya está publicada, 409.
          if (alike.public === false) {
            republish(alike, incoming);
            continue;
          }
          throw new ActionError(409,
            `buzon: la canción ${title} ya estaba en la biblioteca como «${alike.title}» `
            + `(match acústico ${match.votes} votos, confianza ${(match.confidence ?? 0).toFixed(2)}).`,
            { code: 'duplicate', existing: existingOf(alike) });
        }
        // El id devuelto por el matcher no vive en el catálogo actual (la D1 lleva retraso respecto a R2). No
        // bloqueamos: dejamos que el flujo normal lo publique y el próximo `regenerar-huellas` la indexe.
      }
    }
    // Guardia anti-duplicados por título+artista (ADR-0032 ampliado 2026-12-25): si una canción con el mismo
    // título y artista normalizados (regla común frontend/web/js/duplicates.js, ADR-0026) ya está en la biblioteca
    // pública, no creamos una nueva. Si la coincidencia estaba despublicada la republicamos (como con sha256).
    // La dedup por sha256 ya pilla re-subidas idénticas; esto cubre el caso de la misma canción con artista/título
    // normalizados equivalentes pero re-encoded (otro sha) sin huella acústica. Nunca bloquea versiones legítimas
    // (remix/live/acústico) porque la regla común las diferencia.
    const candidateForDup = {
      title,
      artist: cleanedArtist,
      durationS: Number.isFinite(incoming?.duration_s) ? incoming.duration_s : null,
    };
    if (candidateForDup.title && candidateForDup.artist) {
      const dup = next.songs.find((existing) => existing.public !== false
        && isPossibleDuplicate(candidateForDup, {
          title: existing.title,
          artist: existing.artist,
          durationS: existing.duration_s,
        }));
      if (dup) {
        throw new ActionError(409,
          `buzon: la canción «${title}» (${cleanedArtist}) ya estaba en la biblioteca como «${dup.title}» `
          + `— ${dup.artist} (id ${dup.id}).`,
          { code: 'duplicate', existing: existingOf(dup) });
      }
      const dupUnpublished = next.songs.find((existing) => existing.public === false
        && isPossibleDuplicate(candidateForDup, {
          title: existing.title,
          artist: existing.artist,
          durationS: existing.duration_s,
        }));
      if (dupUnpublished) {
        republish(dupUnpublished, incoming);
        continue;
      }
    }
    const folderId = ensureFolder(next, incoming);
    // El id sale del contenido. Si ya lo tiene otra (una canción que se recortó después: conserva el id y cambia de
    // audio), uno al azar. El reservado manda para que, al replanificar, sea el mismo en el que ya está el audio.
    let newSongId = opts?.ids?.[index] ?? contentId;
    while (!newSongId || byId.has(newSongId)) newSongId = nextId('S');
    const song = {
      id: newSongId,
      title,
      // Siempre `audio/<id>.opus`: es donde el Worker deja el audio antes de escribir esta fila (ADR-0059).
      audio: `audio/${newSongId}.opus`,
      artist: cleanedArtist || 'Desconocido',
      year: Number.isInteger(incoming?.year) ? incoming.year : null,
      tags: Array.isArray(incoming?.tags) ? incoming.tags.filter((t) => typeof t === 'string') : [],
      folder_id: folderId,
      sha256: incoming?.sha256 ?? null,
      duration_s: Number.isFinite(incoming?.duration_s) ? incoming.duration_s : null,
      codec: typeof incoming?.codec === 'string' ? incoming.codec : 'opus',
      size_bytes: Number.isInteger(incoming?.size_bytes) ? incoming.size_bytes : null,
      added_at: new Date().toISOString(),
      // Default público (fix 2026-11-27): el buzón es la ruta oficial de "subir para todos" (web/APK). Un
      // cliente que NO envíe `public` sigue entrando como público; solo entra como no-público si lo pide
      // explícitamente con `public:false`. Antes `public: incoming?.public === true` dejaba invisibles las
      // subidas de clientes que no mandaban el campo.
      public: incoming?.public !== false,
    };
    if (incoming?.cover_id) song.cover_id = incoming.cover_id;
    if (incoming?.source) song.source = incoming.source;
    if (incoming?.license) song.license = incoming.license;
    // Normalización de volumen (ADR-0046): si el cliente ya midió y manda `gain_db`, lo aceptamos aquí para
    // evitar tener que lanzar analizar_volumen.py después. Si no viene, lo rellenará ese script. Rango de cordura
    // igual al que valida loudness.py (GAIN_MIN_DB=-15, GAIN_MAX_DB=12).
    if (validGain(incoming?.gain_db)) song.gain_db = incoming.gain_db;
    next.songs.push(song);
    if (song.sha256) bySha.set(song.sha256, song);
    byId.set(song.id, song);
    added.push({ id: song.id, title: song.title });
    place(song, 'added');
  }
  // Memoria entre importaciones (2026-12-23): si en este batch hay canciones NUEVAS cuyo `folder_id` es
  // un YouTube playlist ID, dejamos constancia en catalog.imported_playlists para que el cliente pueda
  // enseñar "importaste esta playlist el DD-MMM; desde entonces han añadido N vídeos nuevos" en
  // próximas importaciones de la misma. `songs_count` acumula las publicadas DESDE la 1ª vez (así no
  // hace falta recomputar escaneando el catálogo entero, y refleja la actividad real de importación).
  // Usamos `added` + `byId` para contar solo las que de verdad se añadieron (las republished y las que
  // reventaron por `throw` no cuentan — a `throw` ni siquiera se llega aquí).
  const byPlaylist = new Map();
  for (const addedRow of added) {
    const song = byId.get(addedRow.id);
    const fid = song?.folder_id;
    // Fix auditoría 2026-12-23: usamos el regex amplio para que CUALQUIER playlist YT que el cliente propague
    // quede registrada. `isYoutubePlaylistId` (prefijo PL/OL/RD/UU/FL) no cubría LM/WL ni ids legacy.
    if (looksLikeYoutubePlaylistFolderId(fid)) byPlaylist.set(fid, (byPlaylist.get(fid) ?? 0) + 1);
  }
  if (byPlaylist.size > 0) {
    if (!Array.isArray(next.imported_playlists)) next.imported_playlists = [];
    const nowIso = new Date().toISOString();
    const byPlaylistId = new Map(next.imported_playlists.map((p) => [p.playlist_id, p]));
    for (const [playlistId, countFromBatch] of byPlaylist) {
      let entry = byPlaylistId.get(playlistId);
      // El folder autocreado de la playlist tiene `name = folder_name ?? album ?? playlistId`; lo reusamos
      // para `name` humano en imported_playlists (si no existe ya una entrada previa).
      const folder = next.folders.find((f) => f.id === playlistId);
      const folderName = folder?.name ?? playlistId;
      if (!entry) {
        entry = {
          playlist_id: playlistId,
          name: folderName,
          first_imported_at: nowIso,
          last_imported_at: nowIso,
          songs_count: countFromBatch,
        };
        next.imported_playlists.push(entry);
        byPlaylistId.set(playlistId, entry);
      } else {
        entry.last_imported_at = nowIso;
        entry.songs_count = (Number.isInteger(entry.songs_count) ? entry.songs_count : 0) + countFromBatch;
        // Actualiza el nombre si el folder se renombró.
        if (folderName) entry.name = folderName;
      }
    }
  }
  const event = {
    kind: 'buzon_publish',
    added,
    ...(republished.length ? { republished } : {}),
    ...(enriched.length ? { enriched } : {}),
  };
  return { catalog: next, event, placements, unchanged: placements.every((placement) => placement.status === 'existing') };
}

export { ActionError };
