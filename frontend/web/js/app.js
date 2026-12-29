// Arranque de Reminiscencia (ADR-0015): una sola biblioteca pública para todos, sin perfiles ni modos, con la
// distribución del reproductor web de Spotify: barra superior (nombre, Inicio y buscador), tres paneles («Tu
// biblioteca», el contenido y «Reproduciendo») y el reproductor abajo; en el teléfono, barra inferior y
// minirreproductor. Las listas propias y «Me gusta» viven solo en este navegador (js/local-library.js) y las
// canciones subidas aquí, en su propia base (js/cuidador/subida-local.js).
//
// Este módulo guarda el estado, enruta por hash (#/, #/buscar, #/biblioteca, #/album/<id> —también el antiguo
// #/carpeta/<id>—, #/lista/<id>, #/me-gusta, #/canciones, #/locales y #/seccion/<estante>), pinta la pantalla activa y
// «Tu biblioteca», y conecta el reproductor con la interfaz. Al abrir la página no se mueve el foco (el primer Tab
// llega al enlace de salto); al cambiar de pantalla por una acción, el foco va al H1.

import {
  albumYear,
  ALL_SONGS_COLOR,
  buildCatalog,
  childFolders,
  coverColor,
  LIKED_COLOR,
  LOCAL_COLOR,
  localSongsOf,
  pendingSongsOf,
  queueFrom,
  songCountText,
  songCover,
  songThumb,
  songsInFolder,
} from './catalog.js';
import { cachedDominantColor } from './cover-color.js';
import { isSongId } from './cuidador/incidencias.js';
import { openLocalLibrary } from './local-library.js';
import { createPlayer, createPrefsSaver, nextRepeatMode } from './player.js';
import {
  cachedAudioPaths,
  downloadAudioToCache,
  pageHasMedia,
  registerPwa,
  removeOfflineSongs,
  requestPersistentStorage,
  UPDATE_NOTICE,
} from './pwa.js';
import { createOfflineDownloads, downloadResultText, downloadStatusText } from './offline-downloads.js';
import {
  convertToOpus,
  deleteLocalSong as removeLocalRecord,
  loadLocalSongs,
  markLocalPublished,
  readLocalBytes,
  saveUploadCopy,
} from './cuidador/subida-local.js';
import { sendOpusSmart } from './cuidador/subida-publica.js';
import { computeFingerprintForOpus } from './cuidador/fingerprint-opus.js';
import { sha256Hex as sha256HexWeb } from './cuidador/subida-presigned.js';
import { expandSelection } from './cuidador/subida-zip.js';
import { duplicateMessage, findUploadDuplicates } from './duplicates.js';
import { applyPendingEdits, createEditTracker, indicatorText as editsIndicatorText, STATES as EDIT_STATES } from './edit-pending.js';
import { bindCatalogWorker, dataUrlToBytes, fetchEditStatus, publishBuzon, sendCover, sendOrganize } from './edit-remote.js';
import { api, isWorkerResponse } from './api-config.js';
import { createAuthClient, openAuthDialog } from './auth.js';
import { fetchLatestCatalog, FEATURE_CATALOGO_R2, readStoredEtag, writeStoredEtag, readStoredCatalog, writeStoredCatalog, readStoredCatalogPreferIdb, writeStoredCatalogPreferIdb, fetchHistorial, watchCatalog } from './catalog-remote.js';
import { applyCoverIndex, fetchCoverIndex } from './cover-index.js';
import {
  activeCount,
  createUploadTracker,
  indicatorText,
  publishedNotice,
  songsFetcher,
  STATES as UPLOAD_STATES,
  unpublishedItems,
} from './cuidador/subida-estado.js';
import { closeMenu, confirmDialog, el, openDialog, toast } from './ui/dom.js';
import { icon } from './ui/icons.js';
import { DOT, likeButton, setPlayButtonState } from './views/components.js';
import {
  openCoverSheet,
  openCreateAlbumSheet,
  openEditAlbumSheet,
  openEditSongSheet,
  openAddSongsToAlbumSheet,
  openMoveSongsToAlbumSheet,
  openMoveToAlbumSheet,
  openOrderAlbumSheet,
  openPlaylistEditor,
  openRemoveFromAlbumSheet,
  openRemoveSongsFromAlbumSheet,
} from './views/edit.js';
import { renderHome } from './views/home.js';
import { refreshSearchResults, renderSearch } from './views/search.js';
import { downloadState, paintDownloadButton, renderCollection } from './views/collection.js';
import { libraryPanel, renderLibraryPage, renderSection } from './views/library.js';
import { mountPlayerUi } from './views/player-ui.js';
import { silentWav } from './youtube-search.js';
// Hojas modales cargadas BAJO DEMANDA (ADR-0049): solo se ejecuta la descarga/parse cuando el usuario toca el botón
// correspondiente. Ahorro de ~37 KB gzip + 4 peticiones en el primer paint. Tras el primer click se queda en caché del
// service worker y el segundo abrir es instantáneo.
const lazyOpenUpload = (ctx) => import('./views/upload.js').then((m) => m.openUploadSheet(ctx));
// askDuplicate vive en views/upload.js (lazy). Se usa bajo demanda en el flujo de subida, por eso import dinámico.
const askDuplicate = (arg) => import('./views/upload.js').then((m) => m.askDuplicate(arg));
const lazyOpenHomeostasia = (ctx) => import('./views/homeostasia.js').then((m) => m.openHomeostasiaSheet(ctx));
const lazyOpenRecognize = (ctx) => import('./views/recognize.js').then((m) => m.openRecognizeSheet(ctx));
const lazyOpenTransferir = (ctx) => import('./views/transferir.js').then((m) => m.openTransferirSheet(ctx));
const lazyOpenLetter = (ctx, link) => import('./views/letter.js').then((m) => m.openLetter(ctx, link));

const DATA_URLS = Object.freeze({ songs: 'data/songs.json', folders: 'data/folders.json' });
const CATALOG_URL = '/api/catalogo/latest';
const PLAYER_PREFS_KEY = 'reminiscencia.reproductor';
const RECENTS_KEY = 'reminiscencia.recientes';
const LIBRARY_PREFS_KEY = 'reminiscencia.biblioteca';
const APP_NAME = 'Reminiscencia';
const OWNER = 'Reminiscencia';
const LIBRARY_WIDTH = Object.freeze({ min: 280, max: 420, step: 16 });
const RECENTS_MAX = 50;
const COVER_INDEX_WAIT_MS = 1500;

// ---------------------------------------------------------------------------
// Preferencias (solo comodidad: si el navegador no deja guardar, valen durante la visita)
// ---------------------------------------------------------------------------

function readJson(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Almacenamiento bloqueado: no pasa nada.
  }
}

const libraryPrefs = readJson(LIBRARY_PREFS_KEY);

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------

const state = {
  publicSongs: [],
  publicFolders: [],
  // Versión actual del catálogo en R2 (ADR-0052): 0 si no se ha cargado nunca o si el Worker aún no lo ha migrado.
  catalogVersion: 0,
  catalogEtag: null,
  // Índice de portadas de R2 (id → fichero; js/cover-index.js, ADR-0029): manda sobre el «cover» del catálogo.
  coverIndex: new Map(),
  localSongs: [],
  catalog: buildCatalog(),
  loadError: null,
  playlists: [],
  likes: new Map(),
  cached: new Set(),
  recents: new Map(Object.entries(readJson(RECENTS_KEY)).filter(([, time]) => Number.isFinite(time))),
  online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  homeFilter: 'todo',
  libraryFilter: null,
  libraryQuery: '',
  librarySearchOpen: false,
  librarySort: ['recientes', 'alfabetico', 'creador'].includes(libraryPrefs.sort) ? libraryPrefs.sort : 'recientes',
  searchQuery: '',
  searchFilter: 'todo',
  addQuery: '',
  // Modo «Seleccionar» de un álbum: { folderId, ids: Set } o null.
  albumSelection: null,
  route: { name: 'inicio', id: null },
  ready: false,
  // ADR-0049: contador que se incrementa en cada render(). Los selectores cacheados de syncPlaying lo usan para
  // invalidar su caché solo cuando el DOM ha cambiado (en vez de hacer querySelectorAll global en cada tick del player).
  renderGen: 0,
};

let library = null;
let player = null;
let playerUi = null;
let userNavigated = false;
let keepFocusOnce = false;
let persistenceRequested = false;
// Guarda volumen, aleatorio y repetir solo cuando cambian (no con cada avance del tiempo); se crea con el reproductor.
let savePlayerPrefs = () => {};
let lastSync = '';
let uploads = null;
let uploadSignature = '';
// Descargas para escuchar sin conexión (js/offline-downloads.js, ADR-0033): siguen al cambiar de pantalla.
let downloads = null;
// Ediciones de la biblioteca común enviadas desde aquí y aún no confirmadas (js/edit-pending.js, ADR-0027).
let edits = null;
// Copias locales de subidas ya publicadas que se borran en cuanto dejan de sonar (id → URL de su audio).
const retiredCopies = new Map();

const dom = {};

/** Catálogo publicado con las portadas del índice de R2 encima (el índice manda; ADR-0029). */
function publicView() {
  return applyCoverIndex(state.publicSongs, state.publicFolders, state.coverIndex);
}

/**
 * Índice de portadas sin caché: primero por el Worker (lee el bucket al momento) y, si no está o no responde, del
 * bucket público. Si tampoco se puede, se queda el que había.
 */
async function loadCoverIndex() {
  try {
    if (api.usesWorker()) {
      state.coverIndex = await fetchCoverIndex((url, init) => api.workerFetch('/api/portadas', init));
      return true;
    }
  } catch {
    // Se prueba con el bucket.
  }
  try {
    state.coverIndex = await fetchCoverIndex((url, init) => fetch(url, init));
    return true;
  } catch {
    return false;
  }
}

/**
 * Catálogo que se pinta: el real (state.publicSongs y state.publicFolders, que no se tocan) con las ediciones pendientes
 * encima (ADR-0027). Lo editado lleva pendingEdit (marca «Pendiente») y una portada pendiente se ve con su vista previa.
 */
function rebuildCatalog() {
  const pendingEdits = edits?.items() ?? [];
  const published = publicView();
  const view = applyPendingEdits(published.songs, published.folders, pendingEdits);
  state.catalog = buildCatalog(view.songs, view.folders, state.localSongs);
  for (const id of view.songIds) {
    const song = state.catalog.songById.get(id);
    if (song) song.pendingEdit = true;
  }
  for (const id of view.folderIds) {
    const folder = state.catalog.folderById.get(id);
    if (folder) folder.pendingEdit = true;
  }
  for (const edit of pendingEdits) {
    if (edit.kind !== 'cover' || edit.state === EDIT_STATES.ERROR || !edit.preview) continue;
    const target = state.catalog.songById.get(edit.targetId) ?? state.catalog.folderById.get(edit.targetId);
    if (target) target.cover = edit.preview;
  }
}

// ---------------------------------------------------------------------------
// Canciones y colecciones (contextos de reproducción)
// ---------------------------------------------------------------------------

function songColor(song) {
  if (song.local) return LOCAL_COLOR;
  return coverColor(song.folderId ?? song.id);
}

const songCoverSrc = (song) => (song?.local ? null : songCover(state.catalog, song));
/** Miniatura 160×160 de una canción (ADR-0050). null para listas propias, para locales o para las canciones cuyo
 *  catálogo aún no trae el campo (compatibilidad con APK antigua o portadas de R2 sin miniatura). */
const songThumbSrc = (song) => (song?.local ? null : songThumb(state.catalog, song));
/** Qué pasa con una canción de «Tus subidas»: { text, active }. Solo dice «Publicándose…» si de verdad está en marcha. */
function uploadStatus(song) {
  switch (uploads?.byLocalId(song.id)?.state) {
    case UPLOAD_STATES.ERROR: return { text: 'No se ha podido subir', active: false };
    // Nadie la sigue, o lleva más de 10 minutos sin salir en la biblioteca.
    case undefined:
    case UPLOAD_STATES.SLOW: return { text: 'Sin publicar', active: false };
    default: return { text: 'Publicándose…', active: true };
  }
}
const isPendingSong = (song) => Boolean(song && (song.pending ?? state.catalog.songById.get(song.id)?.pending));
const artistOf = (song) => {
  if (isPendingSong(song)) return uploadStatus(song).text;
  return song.artist || (song.local ? 'Subida a este navegador' : 'Artista desconocido');
};
const albumHref = (id) => `#/album/${encodeURIComponent(id)}`;

/** Color de una colección para los degradados: el dominante de su portada si ya se conoce; si no, el generado. */
function colorOf(item) {
  const src = item.cover ?? item.mosaic?.[0] ?? null;
  return (src && cachedDominantColor(src)) || item.color;
}

function albumContext(folder) {
  const songs = songsInFolder(state.catalog, folder.id);
  return {
    contextId: `album:${folder.id}`,
    kind: 'album',
    title: folder.name,
    owner: folder.artist || null,
    subtitle: `Álbum${DOT}${folder.artist || OWNER}`,
    cardSubtitle: folder.artist || songCountText(songs.length),
    href: albumHref(folder.id),
    color: coverColor(folder.id),
    iconName: 'album',
    cover: folder.cover,
    thumb: folder.thumb ?? null,  // ADR-0050: miniatura 160×160 para listas y filas.
    mosaic: null,
    year: albumYear(songs),
  };
}

function playlistSongs(list) {
  return list.songIds.map((id) => state.catalog.songById.get(id)).filter(Boolean);
}

/** Portada de una lista: la propia; si no, un mosaico de cuatro portadas distintas o la primera que haya.
 *  Devuelve también `thumb` paralelo (ADR-0050): la miniatura de la lista o el mosaico 4× miniatura, para las
 *  variantes pequeñas (contextCover(..., {small:true})). */
function playlistArt(list, songs) {
  if (list.cover) return { cover: list.cover, thumb: list.thumb ?? null, mosaic: null };
  const pairs = songs
    .map((s) => ({ cover: songCoverSrc(s), thumb: songThumbSrc(s) ?? songCoverSrc(s) }))
    .filter((pair) => pair.cover);
  const seen = new Set();
  const unique = pairs.filter((pair) => (seen.has(pair.cover) ? false : (seen.add(pair.cover), true)));
  if (unique.length >= 4) {
    const first4 = unique.slice(0, 4);
    return { cover: null, thumb: null, mosaic: first4.map((p) => p.cover), mosaicThumb: first4.map((p) => p.thumb) };
  }
  const first = unique[0] ?? null;
  return { cover: first?.cover ?? null, thumb: first?.thumb ?? null, mosaic: null };
}

function playlistContext(list) {
  const songs = playlistSongs(list);
  return {
    contextId: `lista:${list.id}`,
    kind: 'playlist',
    title: list.name,
    owner: OWNER,
    description: list.description || '',
    subtitle: `Lista${DOT}${OWNER}`,
    cardSubtitle: list.description || `Lista${DOT}${songCountText(songs.length)}`,
    href: `#/lista/${encodeURIComponent(list.id)}`,
    color: coverColor(list.id),
    iconName: 'list',
    ...playlistArt(list, songs),
  };
}

function likedSongs() {
  return [...state.likes.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => state.catalog.songById.get(id))
    .filter(Boolean);
}

function likedContext() {
  const count = songCountText(likedSongs().length);
  return {
    contextId: 'me-gusta',
    kind: 'liked',
    title: 'Me gusta',
    owner: OWNER,
    subtitle: `Lista${DOT}${count}`,
    cardSubtitle: `Lista${DOT}${count}`,
    href: '#/me-gusta',
    color: LIKED_COLOR,
    iconName: 'heart-filled',
    cover: null,
    mosaic: null,
  };
}

function allSongsContext() {
  const count = songCountText(state.catalog.songs.length);
  return {
    contextId: 'canciones',
    kind: 'all',
    title: 'Todas las canciones',
    owner: OWNER,
    subtitle: `Biblioteca${DOT}${count}`,
    cardSubtitle: count,
    href: '#/canciones',
    color: ALL_SONGS_COLOR,
    iconName: 'note',
    cover: null,
    mosaic: null,
  };
}

function localContext() {
  const count = songCountText(localSongsOf(state.catalog).length);
  return {
    contextId: 'locales',
    kind: 'local',
    title: 'Subidas a este navegador',
    owner: 'Solo aquí',
    subtitle: `Solo aquí${DOT}${count}`,
    cardSubtitle: count,
    href: '#/locales',
    color: LOCAL_COLOR,
    iconName: 'device',
    cover: null,
    mosaic: null,
  };
}

/** «Tus subidas»: las canciones subidas para todos que todavía se están publicando (suenan desde su copia local). */
function uploadsContext() {
  const songs = pendingSongsOf(state.catalog);
  const count = songCountText(songs.length);
  const label = songs.every((song) => uploadStatus(song).active) ? 'Publicándose…' : 'Subidas';
  return {
    contextId: 'subidas',
    kind: 'uploads',
    title: 'Tus subidas',
    owner: 'Solo aquí',
    subtitle: `${label}${DOT}${count}`,
    cardSubtitle: `${label}${DOT}${count}`,
    href: '#/subidas',
    color: LOCAL_COLOR,
    iconName: 'upload',
    cover: null,
    mosaic: null,
  };
}

/** Álbumes de la raíz (parentId null), de un álbum padre o, con undefined, todos. */
function albumContexts(parentId) {
  const folders = parentId === undefined ? state.catalog.folders : childFolders(state.catalog, parentId);
  return folders.map(albumContext);
}

function playlistContexts() {
  return state.playlists.map(playlistContext);
}

/** Elementos de la biblioteca: «Me gusta», (todas), las subidas aquí, las listas y todos los álbumes. */
function libraryContexts({ includeAll = false } = {}) {
  const items = [likedContext()];
  if (pendingSongsOf(state.catalog).length > 0) items.push(uploadsContext());
  if (includeAll && state.catalog.songs.length > 0) items.push(allSongsContext());
  if (localSongsOf(state.catalog).length > 0) items.push(localContext());
  items.push(...playlistContexts());
  items.push(...albumContexts(undefined));
  return items;
}

/** Colección completa por su id de contexto, con sus canciones, o null si no existe. */
function getContext(contextId) {
  if (typeof contextId !== 'string') return null;
  if (contextId === 'me-gusta') return { ...likedContext(), typeLabel: 'Lista', songs: likedSongs() };
  if (contextId === 'canciones') return { ...allSongsContext(), typeLabel: 'Biblioteca', songs: state.catalog.songs };
  if (contextId === 'locales') return { ...localContext(), typeLabel: 'Canciones locales', songs: localSongsOf(state.catalog) };
  if (contextId === 'subidas') return { ...uploadsContext(), typeLabel: 'Subidas', songs: pendingSongsOf(state.catalog) };
  if (contextId.startsWith('album:')) {
    const folder = state.catalog.folderById.get(contextId.slice('album:'.length));
    if (!folder) return null;
    return {
      ...albumContext(folder),
      typeLabel: 'Álbum',
      folder,
      songs: songsInFolder(state.catalog, folder.id),
      subfolders: childFolders(state.catalog, folder.id).map(albumContext),
    };
  }
  if (contextId.startsWith('lista:')) {
    const list = state.playlists.find((item) => item.id === contextId.slice('lista:'.length));
    if (!list) return null;
    return { ...playlistContext(list), typeLabel: 'Lista', playlist: list, songs: playlistSongs(list) };
  }
  return null;
}

const EXTRA_CONTEXT_NAMES = Object.freeze({ recientes: 'Añadidas recientemente' });

/** Colecciones escuchadas, de la más reciente a la más antigua (solo las que siguen existiendo). */
function recentContexts() {
  return [...state.recents.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => getContext(id))
    .filter(Boolean);
}

/** Accesos rápidos de Inicio: lo escuchado hace poco y, después, «Me gusta», las listas y los álbumes. */
function quickContexts() {
  const seen = new Set();
  return [...recentContexts(), ...libraryContexts({ includeAll: true })].filter((item) => {
    if (seen.has(item.contextId)) return false;
    seen.add(item.contextId);
    return true;
  });
}

/** Orden de «Tu biblioteca». «Me gusta» va siempre arriba (fijada, como en Spotify) y, debajo, «Tus subidas». */
function sortContexts(items, sort) {
  const pinned = items.filter((item) => item.kind === 'liked' || item.kind === 'uploads');
  const rest = items.filter((item) => item.kind !== 'liked' && item.kind !== 'uploads');
  const byTitle = (a, b) => a.title.localeCompare(b.title, 'es', { sensitivity: 'base' });
  if (sort === 'alfabetico') rest.sort(byTitle);
  else if (sort === 'creador') rest.sort((a, b) => (a.owner ?? OWNER).localeCompare(b.owner ?? OWNER, 'es', { sensitivity: 'base' }) || byTitle(a, b));
  else {
    const order = new Map(rest.map((item, index) => [item.contextId, index]));
    rest.sort((a, b) => (state.recents.get(b.contextId) ?? 0) - (state.recents.get(a.contextId) ?? 0) || order.get(a.contextId) - order.get(b.contextId));
  }
  return [...pinned, ...rest];
}

function rememberContext(contextId) {
  if (!getContext(contextId)) return;
  state.recents.set(contextId, Date.now());
  const kept = [...state.recents.entries()].sort((a, b) => b[1] - a[1]).slice(0, RECENTS_MAX);
  state.recents = new Map(kept);
  writeJson(RECENTS_KEY, Object.fromEntries(kept));
}

// ---------------------------------------------------------------------------
// Reproducción
// ---------------------------------------------------------------------------

function isPlayable(song) {
  if (state.online || song.local) return true;
  return state.cached.has(song.audio ?? song.audioUrl);
}

/** ¿Se sirve la canción desde este dispositivo y no por la red? Las descargadas (caché de audio) y las subidas a este
 *  navegador (audio/L….opus, IndexedDB) las sirve el service worker, así que solo cuentan si controla la página. Es una
 *  consulta a un Set: el reproductor la hace al cargar cada canción, no con cada avance del tiempo. */
function isOnDevice(track) {
  if (!navigator.serviceWorker?.controller) return false;
  return track.local === true || state.cached.has(track.audioUrl);
}

function trackOf(song) {
  return {
    id: song.id,
    title: song.title,
    artist: song.artist,
    audioUrl: song.audio,
    folderId: song.folderId,
    // La portada ya resuelta (la de la canción o la de su álbum): la usan la barra y Media Session.
    cover: songCoverSrc(song),
    durationS: song.durationS,
    gainDb: song.gainDb, // normalización de volumen (ADR-0046)
    local: song.local,
    partial: song.partial, // solo «Escuchar» de YouTube: el principio de una canción que aún está llegando
  };
}

// Cuántas veces se ha pedido poner algo: una canción de YouTube que se estaba preparando no interrumpe lo que se pida después.
let playOrders = 0;

function playSongs(songs, index, { contextId = null } = {}) {
  playOrders += 1;
  const name = getContext(contextId)?.title ?? EXTRA_CONTEXT_NAMES[contextId] ?? '';
  rememberContext(contextId);
  player.load(songs.map(trackOf), index, { contextId, contextName: name, autoplay: true });
  // «Recientes» de Tu biblioteca cambia de orden: se vuelve a pintar el panel (no la pantalla).
  if (state.ready && state.librarySort === 'recientes') renderSidebar();
}

/** Pone una canción encontrada buscando y después sigue con las demás de la colección (por defecto, toda la biblioteca), como si se
 *  hubiera pulsado en ella: antes la cola era solo lo encontrado y la música se paraba. */
function playFound(song, contextId = 'canciones') {
  playSongs(queueFrom(getContext(contextId)?.songs ?? [], song), 0, { contextId });
}

// ---- «Escuchar» de YouTube (ADR-0021): suena en el reproductor de siempre; el vídeo no se abre nunca ----

const youtubeTrackId = (videoId) => `yt-${videoId}`;
// La que está en la cola mientras no es una canción de la biblioteca, y las que ya lo son: vídeo → id de la copia o de la publicada.
let youtubeSong = null;
const youtubeSongs = new Map();

/** Pone el audio de un vídeo y después sigue con las demás de la biblioteca, como playFound. Con `partial`, `blob` es solo el
 *  principio de la canción y completeYoutube trae el resto. */
function playYoutube({ videoId, title, artist, durationS, blob, partial = false }) {
  const previous = youtubeSong;
  youtubeSong = { id: youtubeTrackId(videoId), title, artist, audio: URL.createObjectURL(blob), folderId: null, durationS, local: true, partial };
  playSongs([youtubeSong, ...state.catalog.songs], 0, { contextId: 'canciones' });
  if (previous) URL.revokeObjectURL(previous.audio);
}

/** Ha llegado entera: si está sonando, sigue desde donde iba. Sin `blob`, no va a llegar más que lo que hay. */
function completeYoutube(videoId, blob = null) {
  if (youtubeSong?.id !== youtubeTrackId(videoId) || !youtubeSong.partial) return;
  const start = youtubeSong.audio;
  youtubeSong = { ...youtubeSong, partial: false, audio: blob ? URL.createObjectURL(blob) : start };
  const queued = player.replaceTrack(youtubeSong.id, trackOf(youtubeSong));
  if (blob) URL.revokeObjectURL(start);
  if (!queued) releaseYoutube();
}

function releaseYoutube() {
  URL.revokeObjectURL(youtubeSong.audio);
  youtubeSong = null;
}

/** Ya hay copia de la canción de un vídeo (se está subiendo): el reproductor pasa a tener esa canción sin cortar lo que suena, y
 *  un «Me gusta» dado mientras tanto se queda en ella. */
async function adoptYoutube(videoId, song) {
  youtubeSongs.set(videoId, song.id);
  const id = youtubeTrackId(videoId);
  if (youtubeSong?.id === id) player.replaceTrack(id, trackOf({ ...song, artist: song.artist || youtubeSong.artist }));
  if (!state.likes.has(id)) return;
  await library.replaceSong(id, song.id);
  await refreshLibrary();
}

/** ¿Se puede oír ya la canción de ese vídeo, porque está en el reproductor o en la biblioteca? Si se puede, la pone. */
function resumeYoutube(videoId) {
  const song = state.catalog.songById.get(youtubeSongs.get(videoId));
  const current = player.getState().track?.id;
  if (current === youtubeTrackId(videoId) || (song && current === song.id)) player.play();
  else if (song) playFound(song);
  else return false;
  return true;
}

/** Safari y el iPhone solo dejan sonar lo que se pide en el mismo toque, y lo de YouTube tarda unos segundos en estar listo: con
 *  el reproductor vacío se le da ahora un instante de silencio, y así después puede empezar solo. Devuelve cómo deshacerlo. */
function primeAudio() {
  if (player.getState().track) return () => {};
  const audio = document.getElementById('audio');
  const url = URL.createObjectURL(silentWav());
  audio.src = url;
  audio.play().catch(() => {});
  return () => {
    URL.revokeObjectURL(url);
    if (audio.src === url) audio.removeAttribute('src');
  };
}

// ---- Cartas (ADR-0062) ----

let letterOpen = false;

/** Se abre encima de lo que haya. La dirección no cambia hasta cerrarla: si la página se recarga, la carta sigue ahí. */
function openLetterFromHash() {
  const link = /^#\/sobre\/([\w-]{16,64})$/.exec(location.hash)?.[1];
  if (!link || letterOpen) return;
  letterOpen = true;
  lazyOpenLetter(ctx, link).catch((error) => {
    console.error('carta:', error);
    toast('No se ha podido abrir la carta. Comprueba la conexión y vuelve a entrar en el enlace.');
  }).finally(() => {
    letterOpen = false;
    if (location.hash.startsWith('#/sobre/')) goTo('#/', { replace: true });
  });
}

/** Resuelve cuando la biblioteca está cargada (una carta puede abrirse antes). */
async function whenReady() {
  for (let waited = 0; !state.ready && waited < 20_000; waited += 100) await new Promise((resolve) => { setTimeout(resolve, 100); });
  return state.ready;
}

/** Abre el regalo de una carta y lo pone desde el principio, en su orden. Si en la biblioteca hay un álbum con su nombre, el regalo es ese
 *  álbum: lo que se cambie en él le llega a todo el mundo. Si no, crea la lista en este navegador (o usa la que ya se creó). */
async function openGiftList({ name, description = '', songs, cover = null }) {
  if (!await whenReady()) { toast('La biblioteca no se ha podido cargar. Prueba en un momento.'); return false; }
  const album = state.catalog.folders.find((folder) => folder.name === name && songsInFolder(state.catalog, folder.id).length > 0);
  if (album) {
    goTo(albumHref(album.id), { replace: true });
    player.setShuffle(false);
    playContext(`album:${album.id}`);
    return true;
  }
  const available = songs.filter((id) => state.catalog.songs.some((song) => song.id === id));
  requestPersistence();
  try {
    let list = state.playlists.find((item) => item.name === name && available.every((id) => item.songIds.includes(id)));
    if (!list) {
      list = await library.createPlaylist(name, available);
      await library.updatePlaylist(list.id, { description, cover });
      await refreshLibrary();
    }
    goTo(`#/lista/${encodeURIComponent(list.id)}`, { replace: true });
    player.setShuffle(false);
    playContext(`lista:${list.id}`);
    return true;
  } catch (error) {
    console.error('carta: lista', error);
    toast('No se ha podido crear la lista en este navegador.');
    return false;
  }
}

function playContext(contextId) {
  const context = getContext(contextId);
  if (!context || context.songs.length === 0) return;
  playSongs(context.songs, player.getState().shuffle ? null : 0, { contextId });
}

/** Botón «Aleatorio» de un álbum/colección: activa el aleatorio y reproduce SOLO las canciones de ESE contexto (la cola
 *  pasa a ser la de este álbum), así nunca se cuelan canciones de otros álbumes. Empieza en una pista al azar del álbum. */
function shufflePlayContext(contextId) {
  const context = getContext(contextId);
  if (!context || context.songs.length === 0) return;
  player.setShuffle(true);
  playSongs(context.songs, null, { contextId });
}

function toggleContext(contextId) {
  const current = player.getState();
  if (current.track && current.contextId === contextId) player.toggle();
  else playContext(contextId);
}

function isContextPlaying(contextId) {
  const current = player?.getState();
  return Boolean(current && current.playing && current.contextId === contextId);
}

/** Marca lo que suena: botones verdes, filas, tarjetas y elementos de la biblioteca. Solo trabaja si cambia algo.
 *
 *  ADR-0049: antes hacía 4 `querySelectorAll` globales (~2000 nodos) EN CADA cambio del player (play/pause/seek) →
 *  ~15-25 % CPU en reproducción con la biblioteca abierta. Ahora cacheamos los selectores tras cada `render()` (que
 *  es quien crea los nodos) y reusamos los NodeList salvo que la vista cambie. El contador `_domGen` lo invalida. */
let _playingDomGen = -1;
let _playingDom = { playBtns: [], rows: [], items: [], toggles: [] };
function syncPlaying(force = false) {
  const current = player.getState();
  const signature = `${current.key}|${current.playing}|${current.contextId}|${current.shuffle}|${current.track?.id}`;
  if (!force && signature === lastSync) return;
  lastSync = signature;
  if (_playingDomGen !== state.renderGen) {
    _playingDomGen = state.renderGen;
    _playingDom = {
      playBtns: document.querySelectorAll('[data-play-context]'),
      rows: document.querySelectorAll('.track-row, .card-song'),
      items: document.querySelectorAll('.library-item, .tile'),
      toggles: document.querySelectorAll('[data-shuffle-toggle]'),
    };
  }
  for (const button of _playingDom.playBtns) {
    setPlayButtonState(button, current.playing && current.contextId === button.dataset.playContext);
  }
  const songId = current.track?.id ?? null;
  for (const row of _playingDom.rows) {
    const isCurrent = songId !== null && row.dataset.songId === songId;
    row.classList.toggle('is-current', isCurrent);
    row.classList.toggle('is-playing', isCurrent && current.playing);
  }
  for (const item of _playingDom.items) {
    const isCurrent = current.track && item.dataset.context === current.contextId;
    item.classList.toggle('is-current', Boolean(isCurrent));
    item.classList.toggle('is-playing', Boolean(isCurrent && current.playing));
  }
  for (const toggle of _playingDom.toggles) {
    toggle.classList.toggle('is-active', current.shuffle);
    toggle.setAttribute('aria-pressed', String(current.shuffle));
  }
}

function onPlayerChange(playerState) {
  playerUi?.update(playerState);
  syncPlaying();
  savePlayerPrefs(playerState);
  if (retiredCopies.size > 0) deleteRetiredCopies();
  // El audio de YouTube son decenas de MB: se suelta cuando ya no suena y en la cola está la canción de verdad.
  if (youtubeSong && document.getElementById('audio').src !== youtubeSong.audio && youtubeSongs.has(youtubeSong.id.slice(3))) releaseYoutube();
}

// ---------------------------------------------------------------------------
// Acciones sobre la biblioteca local
// ---------------------------------------------------------------------------

/** Versión nueva de la web con algo cargado en el reproductor: un aviso que no tapa nada y se queda, con «Recargar».
 *  La página no se recarga sola, para no perder la canción, la cola ni la posición. */
function showUpdateNotice() {
  const region = document.querySelector('[data-testid="update-notice"]');
  if (!region || region.childElementCount > 0) return;
  // Como los avisos breves: el contenido llega en el siguiente fotograma para que el lector de pantalla lo anuncie.
  requestAnimationFrame(() => {
    region.replaceChildren(
      el('span', { class: 'update-notice-text' }, UPDATE_NOTICE),
      el('button', {
        type: 'button',
        class: 'update-notice-action',
        'data-testid': 'update-notice-reload',
        on: { click: () => window.location.reload() },
      }, 'Recargar'),
    );
    region.classList.add('is-visible');
  });
}

function requestPersistence() {
  if (persistenceRequested) return;
  persistenceRequested = true;
  requestPersistentStorage().catch(() => {});
}

async function refreshLibrary() {
  state.playlists = await library.listPlaylists();
  state.likes = await library.listLikes();
  render();
  playerUi?.update(player.getState());
}

async function toggleLike(songId) {
  const liked = !state.likes.has(songId);
  requestPersistence();
  try {
    await library.setLiked(songId, liked);
    toast(liked ? 'Se ha guardado en Me gusta.' : 'Se ha quitado de Me gusta.');
  } catch (error) {
    toast('No se ha podido guardar el cambio en este navegador.');
    console.error(error);
  }
  await refreshLibrary();
}

/** «Me gusta» de una colección entera: marca o quita todas sus canciones. */
async function setLikedMany(songIds, liked) {
  requestPersistence();
  try {
    for (const id of songIds) {
      if (state.likes.has(id) !== liked) await library.setLiked(id, liked);
    }
    toast(liked ? 'Se han guardado en Me gusta.' : 'Se han quitado de Me gusta.');
  } catch (error) {
    toast('No se ha podido guardar el cambio en este navegador.');
    console.error(error);
  }
  await refreshLibrary();
}

async function createPlaylist({ songIds = [], navigate = true } = {}) {
  requestPersistence();
  try {
    const list = await library.createPlaylist(null, songIds);
    await refreshLibrary();
    toast(songIds.length > 0 ? `Se ha añadido a «${list.name}».` : `Se ha creado «${list.name}».`);
    if (navigate) goTo(`#/lista/${encodeURIComponent(list.id)}`);
    return list;
  } catch (error) {
    toast(error instanceof Error ? error.message : 'No se ha podido crear la lista.');
    return null;
  }
}

/** Guarda nombre, descripción y portada de una lista. Resuelve true si se ha guardado. */
async function updatePlaylist(id, changes) {
  requestPersistence();
  try {
    await library.updatePlaylist(id, changes);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'No se ha podido guardar la lista.');
    return false;
  }
  await refreshLibrary();
  toast('Se han guardado los cambios.');
  return true;
}

function editPlaylist(id) {
  const list = state.playlists.find((item) => item.id === id);
  if (list) openPlaylistEditor(ctx, list);
}

async function deletePlaylist(id) {
  const list = state.playlists.find((item) => item.id === id);
  if (!list) return;
  const ok = await confirmDialog({
    title: 'Borrar la lista',
    message: `¿Borrar «${list.name}» de este navegador? Las canciones no se borran.`,
    confirmLabel: 'Borrar',
    danger: true,
  });
  if (!ok) return;
  await library.deletePlaylist(id);
  state.recents.delete(`lista:${id}`);
  writeJson(RECENTS_KEY, Object.fromEntries(state.recents));
  if (state.route.name === 'lista' && state.route.id === id) goTo('#/', { replace: true });
  await refreshLibrary();
  toast(`Se ha borrado «${list.name}».`);
}

async function addToPlaylist(id, songIds) {
  const list = state.playlists.find((item) => item.id === id);
  if (!list) return;
  const added = await library.addToPlaylist(id, songIds);
  await refreshLibrary();
  toast(added > 0 ? `Se ha añadido a «${list.name}».` : `Ya estaba en «${list.name}».`);
}

async function removeFromPlaylist(id, songId) {
  const list = state.playlists.find((item) => item.id === id);
  if (!list) return;
  await library.removeFromPlaylist(id, songId);
  await refreshLibrary();
  toast(`Se ha quitado de «${list.name}».`);
}

function addToQueue(song) {
  player.addToQueue(trackOf(song));
  toast('Se ha añadido a la cola.');
}

function addManyToQueue(songs) {
  for (const song of songs) player.addToQueue(trackOf(song));
  toast(songs.length === 1 ? 'Se ha añadido a la cola.' : `Se han añadido ${songs.length} canciones a la cola.`);
}

/** Borra una canción subida a este navegador, tras confirmarlo. Resuelve true si se borra. */
async function deleteLocalSong(song) {
  const ok = await confirmDialog({
    title: 'Borrar canción',
    message: '¿Borrar esta canción de este navegador? No se puede deshacer.',
    confirmLabel: 'Borrar',
    danger: true,
  });
  if (!ok) return false;
  try {
    await removeLocalRecord(song.id);
  } catch (error) {
    toast(error instanceof Error ? error.message : 'No se ha podido borrar la canción.');
    return false;
  }
  await library.forgetSong(song.id);
  if (player.getState().track?.id === song.id) player.load([]);
  state.localSongs = state.localSongs.filter((item) => item.id !== song.id);
  rebuildCatalog();
  await refreshLibrary();
  toast(`Se ha borrado «${song.title}» de este navegador.`);
  return true;
}

/** Cuántas canciones subidas aún no están en la biblioteca: las que sigue el gestor y las copias que no siga nadie. */
function unpublishedUploads() {
  const items = unpublishedItems(uploads?.items());
  const tracked = new Set(items.map((item) => item.localId));
  return items.length + state.localSongs.filter((song) => song.pending && !tracked.has(song.id)).length;
}

/**
 * «Vaciar historial» de «Tus subidas», tras confirmarlo: quita lo que no ha llegado a publicarse, con su copia de este
 * navegador, y para lo que esté en marcha. No toca la biblioteca ni las canciones que solo están aquí («Subidas a este
 * navegador», ADR-0012), que viven en la misma base.
 */
async function clearUploads() {
  const count = unpublishedUploads();
  const ok = await confirmDialog({
    title: 'Vaciar historial',
    message: `${count === 1
      ? 'La canción sin publicar se quita de este navegador y no se publicará.'
      : `Las ${count} canciones sin publicar se quitan de este navegador y no se publicarán.`} Las que ya están en tu biblioteca no se tocan.`,
    confirmLabel: 'Vaciar',
    danger: true,
  });
  if (!ok) return;
  const copies = state.localSongs.filter((song) => song.pending);
  state.localSongs = state.localSongs.filter((song) => !song.pending);
  rebuildCatalog();
  if (copies.some((song) => song.id === player.getState().track?.id)) player.load([]);
  uploads.clearAll(); // avisa del cambio (onUploadsChange), y la página se pinta ya sin ellas
  toast('Se ha vaciado el historial de subidas.');
  try {
    for (const { id } of copies) {
      await removeLocalRecord(id);
      await library.forgetSong(id);
    }
  } catch (error) {
    console.error('Reminiscencia: no se han podido borrar las copias de las subidas.', error);
    toast('No se han podido borrar todas las copias de este navegador. Recarga la página y vuelve a intentarlo.', { ms: 8000 });
  }
  await refreshLibrary();
  // El botón pulsado ya no está: el foco no se queda en ninguna parte, pasa al título, como al cambiar de pantalla.
  if (document.activeElement === document.body) document.querySelector('#view h1')?.focus({ preventScroll: true });
}

/** Elimina una canción de la biblioteca común: la despublica (ADR-0041), tras confirmarlo. Reversible (el audio sigue en
 *  el bucket privado). Desaparece al instante como edición pendiente; el Worker lo manda a GitHub con su token. */
async function deleteSong(song) {
  const ok = await confirmDialog({
    title: 'Eliminar canción',
    message: `¿Eliminar «${song.title}» de la biblioteca? Dejará de verse para todos. Se puede volver a publicar.`,
    confirmLabel: 'Eliminar',
    danger: true,
  });
  if (!ok) return false;
  edits.submit({ op: 'delete_song', song_id: song.id });
  if (player.getState().track?.id === song.id) player.load([]);
  // Limpia el tracker de «Tus subidas» para esta canción (evita el icono "No se ha podido subir" huérfano).
  try { uploads?.forgetBySongIds?.([song.id]); } catch { /* el tracker aún no existe */ }
  // Purga «Me gusta» y listas locales que apuntaran a esta canción (misma pasada que deleteLocalSong, ADR-0027).
  try { await library?.forgetSong?.(song.id); } catch { /* biblioteca local aún no cargada */ }
  toast(`Se eliminará «${song.title}» de la biblioteca.`);
  return true;
}

/** Elimina un álbum (carpeta) de la biblioteca común (delete_folder), tras confirmarlo. Las canciones NO se borran:
 *  suben al nivel superior. Desaparece al instante como edición pendiente; el Worker lo manda a GitHub con su token. */
async function deleteAlbum(folder) {
  const ok = await confirmDialog({
    title: 'Eliminar álbum',
    message: `¿Eliminar el álbum «${folder.name}»? Sus canciones NO se borran: quedarán sueltas en la biblioteca.`,
    confirmLabel: 'Eliminar',
    danger: true,
  });
  if (!ok) return false;
  edits.submit({ op: 'delete_folder', folder_id: folder.id });
  toast(`Se eliminará el álbum «${folder.name}».`);
  return true;
}

/** Descargar, cancelar la descarga en marcha o quitar la descarga de una colección (ADR-0033). */
async function toggleDownload(contextId, songs, done) {
  if (downloads.isRunning(contextId)) {
    downloads.cancel(contextId);
    return;
  }
  if (done) {
    await removeOfflineSongs(songs);
    state.cached = await cachedAudioPaths();
    render();
    toast('Se ha quitado la descarga.');
    return;
  }
  if (typeof caches === 'undefined') {
    toast('Este navegador no permite guardar canciones para escuchar sin conexión.');
    return;
  }
  requestPersistence();
  // Aviso corto: el progreso se ve en el propio botón y en la línea «Descargando 3 de 8» (un aviso largo los tapaba).
  toast('Descargando…', { ms: 2500 });
  watchDownload(downloads.start(contextId, songs));
  paintDownloads();
}

/** Al terminar una descarga (o cancelarla): avisa y pinta la página con lo guardado. */
function watchDownload(promise) {
  promise.then(async (result) => {
    state.cached = await cachedAudioPaths();
    if (result.total > 0) toast(downloadResultText(result), { ms: 6000 });
    if (state.ready) render();
  }).catch((error) => {
    console.error('Reminiscencia: fallo en una descarga.', error);
    toast('No se ha podido descargar. Comprueba la conexión y el espacio libre.');
  });
}

/** Pone al día, en su sitio, los botones de descarga que se ven (no se vuelve a pintar la página en cada canción). */
function paintDownloads() {
  for (const button of document.querySelectorAll('[data-download-context]')) {
    const contextId = button.dataset.downloadContext;
    const context = getContext(contextId);
    if (!context) continue;
    const songs = context.songs.filter((song) => !song.local);
    const status = button.parentElement?.querySelector('[data-testid="collection-download-status"]') ?? null;
    paintDownloadButton(button, status, downloadState(ctx, contextId, songs));
  }
}

function createDownloads() {
  const manager = createOfflineDownloads({
    listCached: () => cachedAudioPaths(),
    download: (url, options) => downloadAudioToCache(url, options),
    storage: safeLocalStorage(),
    // Cada canción guardada ya se puede escuchar sin conexión, sin releer la caché.
    onSaved: (url) => state.cached.add(url),
  });
  manager.subscribe(paintDownloads);
  return manager;
}

/** Retoma las descargas que quedaron a medias al cerrar la página (sin conexión, cuando vuelva). */
function resumeDownloads() {
  if (!state.online || typeof caches === 'undefined') return;
  for (const promise of downloads.resume().values()) watchDownload(promise);
  paintDownloads();
}

// ---------------------------------------------------------------------------
// Rutas
// ---------------------------------------------------------------------------

function parseRoute(hash) {
  const [path] = String(hash ?? '').replace(/^#\/?/, '').split('?');
  const [name = '', rawId = null] = path.split('/');
  let id = null;
  try {
    id = rawId === null ? null : decodeURIComponent(rawId);
  } catch {
    id = null;
  }
  const simple = { '': 'inicio', buscar: 'buscar', biblioteca: 'biblioteca', 'me-gusta': 'me-gusta', canciones: 'canciones', locales: 'locales', subidas: 'subidas', historial: 'historial' };
  if (name in simple) return { name: simple[name], id: null };
  // #/carpeta/<id> es la ruta anterior de un álbum: se conserva para los enlaces guardados.
  if ((name === 'album' || name === 'carpeta') && id) return { name: 'album', id };
  if ((name === 'lista' || name === 'seccion') && id) return { name, id };
  return { name: 'inicio', id: null };
}

function activeContextId() {
  const { name, id } = state.route;
  if (name === 'album') return `album:${id}`;
  if (name === 'lista') return `lista:${id}`;
  if (name === 'me-gusta' || name === 'canciones' || name === 'locales' || name === 'subidas') return name;
  return null;
}

function goTo(hash, { replace = false, keepFocus = false } = {}) {
  userNavigated = true;
  keepFocusOnce = keepFocus;
  if (replace) {
    history.replaceState(null, '', hash);
    onRoute();
  } else if (location.hash === hash) {
    onRoute();
  } else {
    location.hash = hash;
  }
}

function goBack() {
  if (userNavigated && history.length > 1) history.back();
  else goTo('#/');
}

// Sección de la navegación que se marca como activa (teléfono: tres destinos; barra superior: Inicio y Explorar).
function navSection(route) {
  if (route.name === 'buscar') return 'buscar';
  if (['biblioteca', 'lista', 'me-gusta', 'locales', 'subidas'].includes(route.name)) return 'biblioteca';
  if (route.name === 'inicio') return 'inicio';
  return null;
}

function updateNav() {
  const section = navSection(state.route);
  for (const link of document.querySelectorAll('[data-nav]')) {
    const active = link.dataset.nav === section;
    link.classList.toggle('is-active', active);
    if (active && link.dataset.nav === state.route.name) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    const iconSlot = link.querySelector('[data-icon-active]');
    if (iconSlot) {
      // Los SVG no tienen la propiedad hidden: se cambia el atributo.
      iconSlot.querySelector('.nav-icon-off').toggleAttribute('hidden', active);
      iconSlot.querySelector('.nav-icon-on').toggleAttribute('hidden', !active);
    }
  }
}

function syncTopSearch() {
  if (document.activeElement !== dom.topInput && dom.topInput.value !== state.searchQuery) dom.topInput.value = state.searchQuery;
  dom.topClear.hidden = dom.topInput.value === '';
}

function pageTitle() {
  const { name } = state.route;
  if (name === 'buscar') return 'Buscar';
  if (name === 'biblioteca') return 'Tu biblioteca';
  if (name === 'historial') return 'Historial de cambios';
  if (name === 'seccion') return document.querySelector('#view h1')?.textContent ?? 'Inicio';
  const context = getContext(activeContextId());
  return context ? context.title : 'Inicio';
}

/**
 * Historial del catálogo (ADR-0052): últimas 200 líneas del `history/latest.jsonl` que lleva el Worker. Cada evento
 * trae fecha, actor, acción y qué cambió. Vista sencilla (una fila por evento) para auditar y poder revertir.
 */
function renderHistorial(view) {
  const h1 = el('h1', { class: 'page-title', tabindex: '-1' }, 'Historial de cambios');
  const status = el('p', { class: 'empty-text', 'data-testid': 'historial-status', role: 'status' }, 'Cargando el historial…');
  const list = el('ul', { class: 'historial-list', 'data-testid': 'historial-list' });
  const page = el('section', { class: 'page page-historial' }, h1, status, list);
  view.replaceChildren(page);
  if (!FEATURE_CATALOGO_R2) {
    status.textContent = 'El historial en R2 no está activo todavía.';
    return;
  }
  fetchHistorial({ limit: 200 })
    .then(({ events }) => {
      list.replaceChildren();
      if (!events || events.length === 0) {
        status.textContent = 'No hay cambios registrados todavía.';
        return;
      }
      status.textContent = `${events.length} ${events.length === 1 ? 'cambio' : 'cambios'} registrados`;
      // Más reciente arriba (el Worker ya los da así; refuerzo por si cambia).
      const ordered = [...events].sort((a, b) => (b?.ts ?? 0) - (a?.ts ?? 0));
      for (const evento of ordered) {
        const when = typeof evento?.ts === 'number' ? new Date(evento.ts).toLocaleString('es-ES') : '';
        const by = typeof evento?.by === 'string' ? evento.by : '';
        const kind = typeof evento?.kind === 'string' ? evento.kind : (evento?.action ?? 'cambio');
        const before = Number.isInteger(evento?.version_before) ? evento.version_before : null;
        const after = Number.isInteger(evento?.version_after) ? evento.version_after : null;
        const summary = el('summary', { class: 'historial-row-head' },
          el('span', { class: 'historial-when' }, when),
          el('span', { class: 'historial-kind' }, kind),
          el('span', { class: 'historial-actor' }, by || 'desconocido'),
          before !== null && after !== null ? el('span', { class: 'historial-version' }, `v${before} → v${after}`) : null,
        );
        const detalle = el('pre', { class: 'historial-json' }, JSON.stringify(evento, null, 2));
        const details = el('details', { class: 'historial-row', 'data-testid': 'historial-item' }, summary, detalle);
        list.appendChild(details);
      }
    })
    .catch((error) => {
      console.error('Reminiscencia: no se ha podido cargar el historial.', error);
      status.textContent = 'No se ha podido cargar el historial.';
    });
}

/** Marca la cabecera de las tablas cuando se queda fija arriba (fondo y borde, como en Spotify). */
function updateStickyHeads() {
  const top = dom.main.getBoundingClientRect().top;
  for (const head of dom.view.querySelectorAll('.track-table thead')) {
    const rect = head.parentElement.getBoundingClientRect();
    head.classList.toggle('is-stuck', rect.top < top - 1 && rect.bottom > top + 60);
  }
}

/** Pinta «Tu biblioteca» en el panel izquierdo, conservando su desplazamiento y el foco. */
function renderSidebar() {
  const sidebarScroll = dom.sidebar.querySelector('.library-list')?.scrollTop ?? 0;
  const active = document.activeElement;
  const focusKey = dom.sidebar.contains(active) ? active.closest?.('[data-key]')?.dataset.key ?? null : null;
  dom.sidebar.replaceChildren(...libraryPanel(ctx, 'sidebar'), dom.uploadIndicator, dom.resize);
  const list = dom.sidebar.querySelector('.library-list');
  if (list) list.scrollTop = sidebarScroll;
  // Bump de renderGen porque acabamos de reemplazar los .library-item del sidebar: sin esto, syncPlaying
  // reusa el NodeList cacheado con nodos huérfanos y el álbum/lista que suena NO recibe `is-playing`
  // (regresión detectada en los E2E «botón verde» y «aleatorio de álbum», 2026-12-14).
  state.renderGen = (state.renderGen + 1) | 0;
  syncPlaying(true);
  if (focusKey) focusByKey(focusKey);
}

/** Pinta la pantalla activa y «Tu biblioteca», conservando el foco y el desplazamiento si la ruta no cambia. */
function render({ routeChanged = false } = {}) {
  closeMenu({ restoreFocus: false });
  state.renderGen = (state.renderGen + 1) | 0; // invalidar selectores cacheados de syncPlaying (ADR-0049)
  // El modo «Seleccionar» de un álbum no sobrevive a un cambio de página.
  if (routeChanged) state.albumSelection = null;
  const active = document.activeElement;
  const focusKey = active?.closest?.('[data-key]')?.dataset.key ?? null;
  const selection = active && 'selectionStart' in active && typeof active.selectionStart === 'number'
    ? [active.selectionStart, active.selectionEnd]
    : null;
  const scroll = dom.main.scrollTop;

  const { name, id } = state.route;
  if (!state.ready) {
    // Mientras se leen el catálogo y la biblioteca local (unas décimas de segundo), sin contenido a medias.
    const loading = document.createElement('p');
    loading.className = 'page empty-text';
    loading.setAttribute('role', 'status');
    loading.textContent = 'Cargando la biblioteca…';
    dom.view.replaceChildren(loading);
  } else if (name === 'historial') renderHistorial(dom.view);
  else if (name === 'buscar') renderSearch(dom.view, ctx);
  else if (name === 'biblioteca') renderLibraryPage(dom.view, ctx);
  else if (name === 'seccion') {
    if (!renderSection(dom.view, ctx, id)) renderHome(dom.view, ctx);
  } else if (name === 'inicio') renderHome(dom.view, ctx);
  else renderCollection(dom.view, ctx, activeContextId());
  renderSidebar();
  updateNav();
  syncTopSearch();
  dom.offline.hidden = state.online;
  document.title = name === 'inicio' ? APP_NAME : `${pageTitle()} · ${APP_NAME}`;
  syncPlaying(true);

  if (routeChanged) {
    dom.main.scrollTop = 0;
    // Quien escribe en el buscador de la barra superior sigue en él al llegar a Buscar.
    if (userNavigated && !keepFocusOnce && document.activeElement !== dom.topInput) document.querySelector('#view h1')?.focus({ preventScroll: true });
    keepFocusOnce = false;
    updateStickyHeads();
    return;
  }
  dom.main.scrollTop = scroll;
  updateStickyHeads();
  if (focusKey) focusByKey(focusKey, selection);
}

function focusByKey(key, selection = null) {
  const target = [...document.querySelectorAll('[data-key]')].find((node) => node.dataset.key === key && node.getClientRects().length > 0);
  if (!target || target === document.activeElement) return;
  target.focus({ preventScroll: true });
  if (selection && 'setSelectionRange' in target) {
    try {
      target.setSelectionRange(selection[0], selection[1]);
    } catch {
      // Algunos tipos de campo no admiten selección.
    }
  }
}

function onRoute() {
  const next = parseRoute(location.hash);
  const changed = next.name !== state.route.name || next.id !== state.route.id;
  state.route = next;
  if (changed) state.addQuery = '';
  render({ routeChanged: changed || userNavigated });
}

// ---------------------------------------------------------------------------
// Buscador de la barra superior y ancho de «Tu biblioteca»
// ---------------------------------------------------------------------------

function setSearchQuery(value) {
  state.searchQuery = value;
  syncTopSearch();
  if (state.route.name !== 'buscar') {
    if (value.trim() !== '') goTo('#/buscar', { keepFocus: true });
    return;
  }
  refreshSearchResults(dom.view, ctx);
  syncPlaying(true);
}

function mountTopSearch() {
  dom.topInput.addEventListener('input', () => setSearchQuery(dom.topInput.value));
  dom.topInput.closest('form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (state.route.name !== 'buscar') goTo('#/buscar', { keepFocus: true });
  });
  dom.topInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && dom.topInput.value !== '') {
      event.preventDefault();
      dom.topInput.value = '';
      setSearchQuery('');
    }
  });
  dom.topClear.addEventListener('click', () => {
    dom.topInput.value = '';
    setSearchQuery('');
    dom.topInput.focus();
  });
}

function setLibraryWidth(width, { save = true } = {}) {
  const value = Math.round(Math.min(LIBRARY_WIDTH.max, Math.max(LIBRARY_WIDTH.min, width)));
  dom.app.style.setProperty('--lib-w', `${value}px`);
  dom.resize.setAttribute('aria-valuenow', String(value));
  if (save) {
    libraryPrefs.width = value;
    writeJson(LIBRARY_PREFS_KEY, libraryPrefs);
  }
}

/** Separador entre «Tu biblioteca» y el contenido: se arrastra o se mueve con las flechas (de 280 a 420 px). */
function mountResize() {
  if (Number.isFinite(libraryPrefs.width)) setLibraryWidth(libraryPrefs.width, { save: false });
  const current = () => dom.sidebar.getBoundingClientRect().width;
  dom.resize.setAttribute('aria-valuenow', String(Math.round(current()) || LIBRARY_WIDTH.min));
  dom.resize.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    dom.resize.setPointerCapture?.(event.pointerId);
    const left = dom.sidebar.getBoundingClientRect().left;
    const move = (moveEvent) => setLibraryWidth(moveEvent.clientX - left, { save: false });
    const up = (upEvent) => {
      dom.resize.removeEventListener('pointermove', move);
      dom.resize.removeEventListener('pointerup', up);
      dom.resize.removeEventListener('pointercancel', up);
      setLibraryWidth(upEvent.clientX - left);
    };
    dom.resize.addEventListener('pointermove', move);
    dom.resize.addEventListener('pointerup', up);
    dom.resize.addEventListener('pointercancel', up);
  });
  dom.resize.addEventListener('keydown', (event) => {
    const width = current();
    const moves = { ArrowLeft: width - LIBRARY_WIDTH.step, ArrowRight: width + LIBRARY_WIDTH.step, Home: LIBRARY_WIDTH.min, End: LIBRARY_WIDTH.max };
    if (!(event.key in moves)) return;
    event.preventDefault();
    setLibraryWidth(moves[event.key]);
  });
}

// ---------------------------------------------------------------------------
// Contexto que reciben las pantallas
// ---------------------------------------------------------------------------

const ctx = {
  state,
  get player() {
    return player;
  },
  songColor,
  songCoverSrc,
  songThumbSrc,
  artistOf,
  uploadStatus,
  unpublishedUploads,
  clearUploads,
  colorOf,
  folderName: (id) => state.catalog.folderById.get(id)?.name ?? null,
  albumContext,
  playlistContext,
  albumContexts,
  playlistContexts,
  libraryContexts,
  quickContexts,
  recentContexts,
  sortContexts,
  getContext,
  activeContextId,
  localSongs: () => localSongsOf(state.catalog),
  isPlayable,
  isLiked: (songId) => state.likes.has(songId),
  isEditableSong: (song) => !song.local && isSongId(song.id),
  likeButtonFor: (track, testid, size) => likeButton(ctx, track, { testid, size }),
  isContextPlaying,
  toggleContext,
  playSongs,
  playFound,
  playYoutube,
  completeYoutube,
  resumeYoutube,
  primeAudio,
  openGiftList,
  playOrder: () => playOrders,
  playEntry: (key) => {
    playOrders += 1;
    player.playEntry(key);
  },
  shufflePlayContext,
  toggleShuffle: () => player.setShuffle(!player.getState().shuffle),
  cycleRepeat: () => player.setRepeat(nextRepeatMode(player.getState().repeat)),
  setVolume: (value) => player.setVolume(value),
  toggleLike,
  setLikedMany,
  createPlaylist,
  updatePlaylist,
  editPlaylist,
  deletePlaylist,
  addToPlaylist,
  removeFromPlaylist,
  addToQueue,
  addManyToQueue,
  deleteLocalSong,
  deleteSong,
  deleteAlbum,
  toggleDownload,
  downloadProgress: (contextId) => downloads?.progress(contextId) ?? null,
  downloadStatusText,
  editSong: (song) => openEditSongSheet(ctx, song),
  moveSongToAlbum: (song) => openMoveToAlbumSheet(ctx, song),
  removeSongFromAlbum: (song, folderId) => {
    const folder = state.catalog.folderById.get(folderId);
    return folder ? openRemoveFromAlbumSheet(ctx, song, folder) : null;
  },
  addSongsToAlbum: (folder) => openAddSongsToAlbumSheet(ctx, folder),
  // Modo «Seleccionar» de la página de un álbum (ADR-0026).
  startAlbumSelection: (folderId) => {
    state.albumSelection = { folderId, ids: new Set() };
    render();
    focusByKey('album-select-all');
  },
  endAlbumSelection: () => {
    state.albumSelection = null;
    render();
    focusByKey('album-select');
  },
  removeSongsFromAlbum: (folder, songIds) => openRemoveSongsFromAlbumSheet(ctx, folder, songIds, { onDone: () => ctx.endAlbumSelection() }),
  moveSongsToAlbum: (folder, songIds) => openMoveSongsToAlbumSheet(ctx, folder, songIds, { onDone: () => ctx.endAlbumSelection() }),
  orderAlbum: (folder) => openOrderAlbumSheet(ctx, folder),
  createAlbum: () => openCreateAlbumSheet(ctx),
  editAlbum: (folder) => openEditAlbumSheet(ctx, folder),
  // Ediciones de la biblioteca común (ADR-0027): se envían, quedan pendientes y se ven al momento.
  saveEdit: (payload) => edits.submit(payload),
  saveCoverEdit: (cover) => edits.submitCover(cover),
  pendingEditsButton: (prefix) => pendingEditsButton(prefix),
  uploadsButton: (prefix) => uploadsButton(prefix),
  openPendingEdits: () => openPendingEditsSheet(),
  changeCover: (target) => openCoverSheet(ctx, target),
  // Recortador de audio (ADR-0053): carga perezosa del editor (WaveSurfer + ffmpeg-wasm).
  trimAudio: async (song) => {
    try {
      // Cache-busting por SHELL_VERSION (ADR-0053 rev. 2026-12-22): los módulos ES del browser
      // se cachean por URL indefinidamente. Si editamos audio-editor.js y bumpeamos SHELL_VERSION,
      // el shell nuevo se instala pero el browser sigue usando el módulo viejo en memoria hasta
      // que se cierran todas las pestañas. Añadir `?v=<shell>` a la URL del import rompe esa
      // caché y asegura que el recortador siempre usa la versión del shell actual.
      const { SHELL_VERSION } = await import('./offline-core.js');
      const mod = await import(`./audio-editor.js?v=${SHELL_VERSION}`);
      await mod.openAudioEditor(song, {
        onReplaced: async () => {
          // Fuerza la próxima descarga del audio y el próximo render usando la nueva ?v=.
          try { await loadPublicCatalog(); rebuildCatalog(); render(); } catch { /* el siguiente ciclo lo refresca */ }
        },
      });
    } catch (error) {
      console.error('No se pudo abrir el recortador:', error);
      toast('No se pudo abrir el recortador de audio.');
    }
  },
  openUpload: () => lazyOpenUpload(ctx),
  openHomeostasia: () => lazyOpenHomeostasia(ctx),
  openTransferir: () => lazyOpenTransferir(ctx),
  openRecognize: () => lazyOpenRecognize(ctx),
  // Canciones publicadas de la biblioteca, para el dedup de «Transferir música» (ADR-0044).
  librarySongs: () => state.catalog?.songs ?? [],
  // Álbumes (carpetas) publicados, para recolocar en su álbum lo que ya tienes al transferir (ADR-0044).
  libraryFolders: () => state.catalog?.folders ?? [],
  addUploads: (files, options) => addUploads(files, options),
  get uploads() {
    return uploads;
  },
  /** Reproduce una canción ya publicada desde la hoja de subida o desde «Reconocer canción». */
  playSongById: (songId) => {
    const song = state.catalog.songById.get(songId);
    if (!song) return false;
    playFound(song);
    return true;
  },
  setSearchQuery,
  setSearchFilter: (filter) => {
    state.searchFilter = filter;
    refreshSearchResults(dom.view, ctx);
    syncPlaying(true);
    focusByKey(`search-chip-${filter}`);
  },
  setHomeFilter: (filter) => {
    state.homeFilter = filter;
    render();
  },
  setLibraryFilter: (filter) => {
    state.libraryFilter = filter;
    render();
  },
  setLibrarySort: (sort) => {
    state.librarySort = sort;
    libraryPrefs.sort = sort;
    writeJson(LIBRARY_PREFS_KEY, libraryPrefs);
    render();
  },
  setLibrarySearch: ({ open, query, focus = null }) => {
    state.librarySearchOpen = open;
    state.libraryQuery = query;
    render();
    if (focus) focusByKey(focus);
  },
  navigate: (hash) => goTo(hash),
  goBack,
};

// ---------------------------------------------------------------------------
// Subidas para todos (js/cuidador/subida-estado.js): siguen aunque se cierre la hoja
// ---------------------------------------------------------------------------

function safeLocalStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Indicador discreto de «Tu biblioteca» (barra lateral): «Publicándose 1 canción». Abre la hoja. */
function createUploadIndicator() {
  const text = el('span', { class: 'upload-indicator-text' });
  const button = el('button', {
    type: 'button',
    class: 'upload-indicator',
    'data-testid': 'upload-indicator',
    hidden: true,
    on: { click: () => lazyOpenUpload(ctx) },
  }, el('span', { class: 'upload-indicator-dot', 'aria-hidden': 'true' }), icon('upload', { size: 16 }), text);
  return { button, text };
}

/**
 * Indicador de subidas en marcha de la página «Tu biblioteca» del teléfono, que no tiene barra lateral (ADR-0033): el
 * mismo texto que el de la barra lateral y abre la hoja. null si no hay ninguna en marcha.
 */
function uploadsButton(prefix) {
  const count = activeCount(uploads?.items() ?? []);
  if (count === 0) return null;
  return el('button', {
    type: 'button',
    class: 'upload-indicator upload-indicator-page',
    'data-testid': `${prefix}-uploads`,
    'data-key': `${prefix}-uploads`,
    'data-upload-indicator': '',
    'aria-label': `${indicatorText(count)}. Ver las subidas`,
    on: { click: () => lazyOpenUpload(ctx) },
  }, el('span', { class: 'upload-indicator-dot', 'aria-hidden': 'true' }), icon('upload', { size: 16 }),
  el('span', { class: 'upload-indicator-text' }, indicatorText(count)));
}

function onUploadsChange(items) {
  const count = activeCount(items);
  dom.uploadIndicatorText.textContent = indicatorText(count);
  dom.uploadIndicator.hidden = count === 0;
  dom.uploadIndicator.setAttribute('aria-label', `${indicatorText(count)}. Ver las subidas`);
  for (const button of document.querySelectorAll('[data-upload-indicator]')) {
    button.querySelector('.upload-indicator-text').textContent = indicatorText(count);
    button.setAttribute('aria-label', `${indicatorText(count)}. Ver las subidas`);
  }
  // Solo los cambios de estado (no los porcentajes) cambian las etiquetas de la biblioteca.
  const signature = items.map((item) => `${item.localId}:${item.state}`).join('|');
  if (signature !== uploadSignature) {
    uploadSignature = signature;
    if (state.ready) render();
  }
}

/** Borra las copias locales de subidas ya publicadas que no estén sonando. */
function deleteRetiredCopies() {
  const current = document.getElementById('audio')?.src ?? '';
  for (const [id, url] of [...retiredCopies]) {
    if (url && current === new URL(url, location.href).href) continue;
    retiredCopies.delete(id);
    removeLocalRecord(id).catch(() => {});
  }
}

/**
 * Las subidas que ya están en /data/songs.json: la biblioteca se pone al día sin recargar, la copia local se
 * sustituye por la canción pública (en «Me gusta», en las listas y en el reproductor, sin cortar lo que suena) y se
 * avisa: «“<título>” ya está en la biblioteca».
 */
async function applyPublished(found, songs) {
  if (Array.isArray(songs)) state.publicSongs = songs;
  // ADR-0052: tras publicar, refrescamos el catálogo entero de una vez (incluye folders). Si está apagado, caemos a
  // /data/folders.json como antes.
  if (FEATURE_CATALOGO_R2) {
    try {
      await loadPublicCatalog();
    } catch {
      // Si falla, valen las carpetas de antes.
    }
  } else {
    try {
      const folders = await fetchJson(DATA_URLS.folders, { cache: 'no-store' });
      if (Array.isArray(folders)) state.publicFolders = folders;
    } catch {
      // Sin carpetas nuevas: valen las de antes.
    }
  }
  const replaced = [];
  for (const { item, song } of found) {
    if (!item.localId) continue;
    const copy = state.localSongs.find((local) => local.id === item.localId);
    state.localSongs = state.localSongs.filter((local) => local.id !== item.localId);
    replaced.push({ localId: item.localId, songId: song.id, audio: copy?.audio ?? null });
  }
  rebuildCatalog();
  for (const { localId, songId, audio } of replaced) {
    const publicSong = state.catalog.songById.get(songId);
    if (publicSong) player.replaceTrack(localId, trackOf(publicSong));
    for (const [videoId, id] of youtubeSongs) if (id === localId) youtubeSongs.set(videoId, songId);
    try {
      await library.replaceSong(localId, songId);
    } catch (error) {
      console.error('Reminiscencia: no se han podido pasar los «Me gusta» y las listas a la canción publicada.', error);
    }
    await markLocalPublished(localId, songId);
    retiredCopies.set(localId, audio);
  }
  deleteRetiredCopies();
  await refreshLibrary();
  toast(publishedNotice(found.map(({ song }) => song.title)), { ms: 6000 });
}

function createUploads(auth) {
  const authFetch = auth.authorizedFetch((path, init) => api.fetch(path, init));
  return createUploadTracker({
    convert: (file, { onProgress }) => convertToOpus(file, { limits: false, checkStorage: false, onProgress }),
    saveCopy: (data) => saveUploadCopy(data),
    readCopy: (id) => readLocalBytes(id),
    dropCopy: (id) => removeLocalRecord(id),
    // «Vaciar historial»: borra del servidor lo que llegó y no se publicó (worker/src/rescate.js). Con 404 ya no estaba, si lo
    // dice el Worker y no otro servidor. Si no hay contraseña guardada no se pide ahora: se avisa como cualquier otro fallo.
    discardUpload: async (id) => {
      if (!auth.get()) throw new Error('Falta la contraseña del Worker.');
      const response = await api.fetch(`/api/admin/rescate/descartar?uploadId=${encodeURIComponent(id)}`, await auth.withAuth({ method: 'POST' }));
      if (!isWorkerResponse(response) || (!response.ok && response.status !== 404)) throw new Error(`HTTP ${response.status}`);
    },
    onDiscardFailed: () => toast('El servidor no responde: alguna de las canciones que has quitado aún podría publicarse.', { ms: 8000 }),
    // Camino preferido (ADR-0052): sendOpusSmart intenta primero PUT directo a R2 con URL firmada (sin pasar por el
    // Worker) y, si no está configurado o el PUT falla, cae al flujo clásico por trozos (/api/subir, ADR-0029). El
    // uploadId es UUID v7 en el orden de la cola (ADR-0030); el gestor envía hasta dos archivos a la vez.
    send: async (bytes, { fileName, uploadId, album, artist, onChunk, onUploadId }) => {
      const target = await api.uploadTarget();
      return sendOpusSmart(bytes, {
        fileName, uploadId, album, artist, onChunk, onUploadId,
        authFetch, fetchImpl: target.fetch, chunkBytes: target.chunkBytes,
        // target.fetch prepone WORKER_API_BASE: válido para /api/subir (chunks) pero rompe el PUT presigned
        // a https://*.r2.cloudflarestorage.com (URL absoluta). Para el PUT usamos fetch nativo.
        putFetchImpl: globalThis.fetch.bind(globalThis),
      });
    },
    // Tras subir el Opus al bucket privado se publica con POST /api/buzon/publish (ADR-0052 y ADR-0059): deja el audio en
    // su sitio y añade la canción. Devuelve su id para reconocerla al momento.
    publishToCatalog: FEATURE_CATALOGO_R2
      ? async ({ bytes, sha256, sizeBytes, storageUploadId, r2Key, item, converted }) => {
          const hash = sha256 ?? (bytes ? await sha256HexWeb(bytes) : null);
          if (!hash) throw new Error('No se ha podido calcular la huella del archivo.');
          // ADR-0048 Fase B (2026-12-23): calculamos la huella acústica del Opus que acabamos de subir y la mandamos
          // al Worker. Si la misma GRABACIÓN ya está en la biblioteca (misma huella, otro sha256 por recompresión o
          // metadatos distintos), el Worker la rechaza con 409 o republica si estaba despublicada. Un fallo aquí no
          // bloquea: se publica sin el campo y el filtro queda inerte para esa canción.
          const fingerprint = bytes ? await computeFingerprintForOpus(bytes) : null;
          const payload = {
            sha256: hash,
            title: item.title,
            duration_s: converted?.durationS ?? null,
            size_bytes: sizeBytes ?? (bytes?.length ?? null),
            codec: 'opus',
            source: 'web-buzon',
            // ADR-0052: las subidas por el buzón web/APK son públicas por defecto. Sin esta línea entraban como
            // public:false y no aparecían en la biblioteca hasta editarlas a mano (2026-11-27).
            public: true,
            ...(item.artist ? { artist: item.artist } : {}),
            // 2026-12-25 (fix «Los del Espacio»): propagamos `channel` cuando el proxy YT lo trae, para que el
            // Worker aplique clean_song con la pista correcta y no acabe el título con el artista pegado.
            ...(item.channel ? { channel: item.channel } : {}),
            ...(item.album?.id ? { folder_id: item.album.id } : {}),
            // 2026-12-14: si la carpeta no existe aún en el catálogo (import de playlist YouTube/Spotify donde el
            // cliente no la crea antes), el Worker la auto-crea a partir del folder_id en el payload. Mandar
            // `folder_name` con el título real de la playlist evita que la carpeta quede con nombre feo
            // (sería el id PL... sin más). Ver catalog-actions.js:addBuzonSongs.
            ...(item.album?.name ? { folder_name: item.album.name } : {}),
            // Dónde está el audio en el bucket privado: `upload_id` (la carpeta, `entrada/<upload_id>/`) y `r2_key` (la clave
            // completa, si subió por URL firmada). Con esto el Worker va directo; sin ello lo busca por su suma (ADR-0059).
            ...(storageUploadId ? { upload_id: storageUploadId } : {}),
            ...(r2Key ? { r2_key: r2Key } : {}),
            ...(fingerprint ? { fingerprint } : {}),
          };
          try {
            const { songs } = await publishBuzon([payload]);
            return { songId: songs[0]?.id ?? null };
          } catch (error) {
            // 409: la canción ya está en la biblioteca (quizá con otro nombre). No es un error: se reconoce por su id.
            if (error?.status === 409) return { songId: error.existing?.id ?? null };
            throw error;
          }
        }
      : null,
    fetchSongs: FEATURE_CATALOGO_R2
      // Camino nuevo: lee /api/catalogo/latest (del Worker), devuelve solo el array songs; mismo contrato que tenía
      // songsFetcher (lista plana de canciones) para que la máquina de estados del buzón no cambie.
      ? (async () => {
          const { catalog, notMigrated } = await fetchLatestCatalog({ etag: null });
          if (notMigrated) return [];
          state.catalogVersion = Number.isInteger(catalog?.version) ? catalog.version : state.catalogVersion;
          return Array.isArray(catalog?.songs) ? catalog.songs : [];
        })
      : songsFetcher((url, init) => fetch(url, init), DATA_URLS.songs),
    currentIds: () => state.publicSongs.map((song) => song?.id),
    onCopy: (song, file) => {
      // La canción sale ya en la biblioteca, con la etiqueta «Publicándose…», y se puede escuchar.
      state.localSongs = [...state.localSongs, song];
      rebuildCatalog();
      if (file?.youtubeId) {
        adoptYoutube(file.youtubeId, state.catalog.songById.get(song.id)).catch((error) => {
          console.error('Reminiscencia: no se ha podido pasar el «Me gusta» a la canción descargada.', error);
        });
      }
      if (state.ready) render();
    },
    onPublished: applyPublished,
    storage: safeLocalStorage(),
  });
}

// Las selecciones se preparan en orden (abrir el directorio de un ZIP es asíncrono): así, una segunda selección hecha
// mientras se abre un ZIP grande no se cuela delante.
let pendingSelection = Promise.resolve();

/**
 * Archivos elegidos en la hoja: a la cola de subidas, con el título del nombre del archivo. Cada ZIP se abre aquí (solo
 * su directorio) y cada canción suya entra como una subida de su grupo (subida-zip.js); el ZIP no se sube.
 */
function addUploads(files, { album = null, trackArtists = [], checkDuplicates = false } = {}) {
  requestPersistence();
  const list = Array.from(files ?? []);
  const run = pendingSelection.then(async () => {
    const sources = await expandSelection(list);
    if (!checkDuplicates) return uploads.addSources(sources, { album, trackArtists });
    const keep = await reviewDuplicates(sources);
    const artists = trackArtists.length === sources.length ? trackArtists.filter((_, index) => keep[index]) : [];
    return uploads.addSources(sources.filter((_, index) => keep[index]), { album, trackArtists: artists });
  });
  pendingSelection = run.catch((error) => console.error('Reminiscencia: fallo al preparar la selección de archivos.', error));
  return run;
}

// Archivos más grandes no se decodifican solo para saber su duración (la conversión los rechaza igual).
const PROBE_MAX_BYTES = 60 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 8000;

/**
 * Duración en segundos de un archivo de audio elegido, o null si no se sabe. Se decodifica con Web Audio (sin URL
 * blob:, que la política de contenido no admite en media-src). Las canciones de un ZIP no se abren aquí: sin duración,
 * la regla de duplicados compara el título y el artista.
 */
async function probeDurationS(file) {
  const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AudioContextClass || typeof Blob === 'undefined' || !(file instanceof Blob) || file.size > PROBE_MAX_BYTES) return null;
  let audioContext = null;
  try {
    audioContext = new AudioContextClass();
    const decoded = await Promise.race([
      file.arrayBuffer().then((data) => audioContext.decodeAudioData(data)),
      new Promise((resolve) => { setTimeout(() => resolve(null), PROBE_TIMEOUT_MS); }),
    ]);
    return decoded && Number.isFinite(decoded.duration) && decoded.duration > 0 ? decoded.duration : null;
  } catch {
    return null;
  } finally {
    audioContext?.close?.().catch(() => {});
  }
}

/**
 * Aviso de posibles duplicados antes de poner archivos en la cola (ADR-0026): cada archivo se compara con la
 * biblioteca y con los anteriores de la misma tanda (js/duplicates.js). Por cada parecido se pregunta «Subir
 * igualmente» o «Quitar de la cola». Devuelve, por posición, si el archivo se sube.
 */
async function reviewDuplicates(sources) {
  const keep = sources.map(() => true);
  const positions = [];
  const batch = [];
  for (const [index, source] of sources.entries()) {
    if (source?.error || !source?.file) continue;
    positions.push(index);
    batch.push({ title: source.title ?? '', artist: source.artist ?? '', durationS: await probeDurationS(source.file) });
  }
  const library = state.catalog.songs.map((song) => ({ title: song.title, artist: song.artist, durationS: song.durationS }));
  for (const found of findUploadDuplicates(batch, library)) {
    const index = positions[found.index];
    keep[index] = await askDuplicate({ name: sources[index].name, message: duplicateMessage(found) });
  }
  return keep;
}

// ---------------------------------------------------------------------------
// Ediciones pendientes (js/edit-pending.js, ADR-0027)
// ---------------------------------------------------------------------------

function createEdits() {
  return createEditTracker({
    sendOrganize: (payload) => sendOrganize(payload),
    sendCover: (id, bytes) => sendCover(id, bytes),
    fetchStatus: (issue) => fetchEditStatus(issue),
    // El catálogo con el índice de portadas encima: así una portada enviada por el Worker se confirma en segundos.
    fetchCatalog: async () => {
      if (FEATURE_CATALOGO_R2) {
        const { catalog } = await fetchLatestCatalog({ etag: null });
        await loadCoverIndex();
        if (!catalog) throw new Error('El catálogo no es una lista.');
        state.catalogVersion = Number.isInteger(catalog.version) ? catalog.version : state.catalogVersion;
        return applyCoverIndex(catalog.songs ?? [], catalog.folders ?? [], state.coverIndex);
      }
      const [songs, folders] = await Promise.all([
        fetchJson(DATA_URLS.songs, { cache: 'no-store' }),
        fetchJson(DATA_URLS.folders, { cache: 'no-store' }),
        loadCoverIndex(),
      ]);
      if (!Array.isArray(songs) || !Array.isArray(folders)) throw new Error('El catálogo no es una lista.');
      return applyCoverIndex(songs, folders, state.coverIndex);
    },
    catalog: () => publicView(),
    previewBytes: (dataUrl) => dataUrlToBytes(dataUrl),
    // Lo leído al revisar es el catálogo real más reciente: la biblioteca se pone al día con él.
    onCatalog: (songs, folders) => {
      state.publicSongs = songs;
      state.publicFolders = folders;
      // Purga «Me gusta» y canciones en listas locales cuyo id ya no está en el catálogo (otra sesión/APK la borró).
      // Sin esto, los stores de IndexedDB iban acumulando referencias rotas. Idempotente y silencioso.
      if (library && Array.isArray(songs)) {
        const valid = new Set([...songs.map((s) => s.id), ...state.localSongs.map((s) => s.id)]);
        library.pruneOrphans(valid).catch(() => { /* silencioso: no bloqueamos el refresco por esto */ });
      }
    },
    onNotice: ({ type, text }) => toast(text, { ms: type === 'failed' ? 8000 : 4000 }),
    storage: safeLocalStorage(),
  });
}

function onEditsChange() {
  rebuildCatalog();
  if (state.ready) render();
}

/** Botón de Tu biblioteca: «2 cambios pendientes» o «No se ha podido guardar 1 cambio». Abre la lista. Null sin nada. */
function pendingEditsButton(prefix) {
  const items = edits?.items() ?? [];
  const text = editsIndicatorText(items);
  if (!text) return null;
  const failed = items.some((item) => item.state === EDIT_STATES.ERROR);
  return el('button', {
    type: 'button',
    class: `edits-indicator${failed ? ' has-error' : ''}`,
    'data-testid': `${prefix}-edits`,
    'data-key': `${prefix}-edits`,
    'aria-label': `${text}. Ver los cambios`,
    on: { click: () => openPendingEditsSheet() },
  }, icon(failed ? 'alert' : 'clock', { size: 16 }), el('span', { class: 'edits-indicator-text' }, text));
}

/** Lista de cambios pendientes y fallidos, con «Reintentar» y «Descartar» en los fallidos. Se pone al día sola. */
function openPendingEditsSheet() {
  let unsubscribe = () => {};
  const done = openDialog({
    title: 'Cambios pendientes',
    testid: 'edits-sheet',
    className: 'dialog-edit',
    render: (body) => {
      const list = el('ul', { class: 'edits-list', 'data-testid': 'edits-list' });
      const status = el('p', { class: 'edit-status', role: 'status', 'data-testid': 'edits-status' });
      const act = async (button, run) => {
        if (button.getAttribute('aria-disabled') === 'true') return;
        button.setAttribute('aria-disabled', 'true');
        status.textContent = 'Guardando…';
        try {
          status.textContent = (await run()) ?? '';
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : 'No se ha podido guardar.';
          button.setAttribute('aria-disabled', 'false');
        }
      };
      const paint = (items) => {
        const rows = items.map((item) => {
          const failed = item.state === EDIT_STATES.ERROR;
          const retry = failed ? el('button', {
            type: 'button',
            class: 'button button-light button-small',
            'data-testid': 'edits-retry',
            'aria-label': `Reintentar «${item.label}»`,
          }, 'Reintentar') : null;
          retry?.addEventListener('click', () => act(retry, () => edits.retry(item.key)));
          return el('li', { class: `edits-row${failed ? ' is-error' : ''}`, 'data-testid': 'edits-item', 'data-state': item.state },
            el('span', { class: 'edits-text' },
              el('span', { class: 'edits-label' }, `«${item.label}»`),
              el('span', { class: 'edits-detail' }, item.action),
              el('span', { class: `badge ${failed ? 'badge-error' : 'badge-edit'}`, 'data-testid': 'edits-state' }, failed ? 'No se ha podido guardar' : 'Pendiente')),
            failed ? el('span', { class: 'edits-actions' },
              retry,
              el('button', {
                type: 'button',
                class: 'button button-secondary button-small',
                'data-testid': 'edits-discard',
                'aria-label': `Descartar «${item.label}»`,
                on: { click: () => edits.discard(item.key) },
              }, 'Descartar')) : null);
        });
        if (rows.length === 0) rows.push(el('li', { class: 'empty-text', 'data-testid': 'edits-empty' }, 'No hay cambios pendientes.'));
        // Si el foco estaba en la lista (en un botón que desaparece al pintar), pasa al primer «Reintentar» o a «Cerrar».
        const hadFocus = list.contains(document.activeElement);
        list.replaceChildren(...rows);
        if (hadFocus) (list.querySelector('[data-testid="edits-retry"]') ?? list.closest('dialog')?.querySelector('.dialog-close'))?.focus();
      };
      paint(edits.items());
      unsubscribe = edits.subscribe(paint);
      body.append(
        el('p', { class: 'dialog-text' }, 'Los cambios se guardan al momento en el catálogo y se ven en toda la biblioteca. Esta lista se pone al día sola.'),
        list,
        status);
    },
    initialFocus: (dialog) => dialog.querySelector('[data-testid="edits-retry"]') ?? dialog.querySelector('.dialog-close'),
  });
  done.finally(() => unsubscribe());
  return done;
}

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

async function fetchJson(url, init = undefined) {
  const response = await fetch(url, init);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response.json();
}

async function loadPublicCatalog() {
  // Camino nuevo (ADR-0052): el catálogo entero en un GET al Worker, con ETag para 304.
  if (FEATURE_CATALOGO_R2) {
    try {
      // Cache-first (ADR-0052): si tenemos catálogo guardado (IndexedDB > localStorage), lo cargamos ya en memoria
      // para pintar la biblioteca al instante incluso con red lenta o nula. Luego revalidamos con 304.
      if (!Array.isArray(state.publicSongs) || state.publicSongs.length === 0) {
        const stored = await readStoredCatalogPreferIdb();
        if (stored) {
          state.publicSongs = stored.songs;
          state.publicFolders = stored.folders;
          state.catalogVersion = stored.version;
        }
      }
      // Solo mandamos If-None-Match si YA tenemos el catálogo en memoria. Un 304 sin catálogo local nos dejaría
      // la biblioteca a 0 canciones; con el cache-first anterior, el catálogo ya está presente tras la primera
      // visita, así que el If-None-Match es seguro de aquí en adelante.
      const haveLocal = Array.isArray(state.publicSongs) && state.publicSongs.length > 0;
      const etagForRequest = haveLocal ? (readStoredEtag() ?? state.catalogEtag) : null;
      const { catalog, etag, notModified, notMigrated } = await fetchLatestCatalog({ etag: etagForRequest });
      if (notModified) {
        // 304: no cambió; mantenemos lo que ya hay. El ETag lo refrescamos por si el servidor lo renumeró.
        if (typeof etag === 'string' && etag !== '') {
          state.catalogEtag = etag;
          writeStoredEtag(etag);
        }
        state.loadError = null;
        return;
      }
      if (notMigrated) {
        // El Worker aún no tiene el catálogo: esto es temporal, mientras corre la migración one-shot.
        state.publicSongs = [];
        state.publicFolders = [];
        state.catalogVersion = 0;
        state.catalogEtag = null;
        state.loadError = 'La biblioteca está pasándose al Worker. Vuelve en unos minutos.';
        return;
      }
      state.publicSongs = Array.isArray(catalog?.songs) ? catalog.songs : [];
      state.publicFolders = Array.isArray(catalog?.folders) ? catalog.folders : [];
      state.catalogVersion = Number.isInteger(catalog?.version) ? catalog.version : 0;
      state.catalogEtag = typeof etag === 'string' ? etag : null;
      writeStoredEtag(state.catalogEtag);
      // Guardamos también el cuerpo entero (IndexedDB > localStorage) para servirlo cache-first en la próxima apertura.
      writeStoredCatalogPreferIdb(catalog).catch(() => writeStoredCatalog(catalog));
      state.loadError = null;
      return;
    } catch (error) {
      console.warn('Reminiscencia: catálogo del Worker no disponible, caigo a /data/*.json.', error);
      // Fallback al camino viejo si el Worker no responde: el propio Worker sirve /data/songs.json
      // como asset estático (ADR-0034, Vercel retirado en commit 1582535). Ese JSON se regenera cada
      // 6h desde R2 por .github/workflows/sync-data.yml (2026-12-20).
    }
  }
  const [songs, folders] = await Promise.allSettled([fetchJson(DATA_URLS.songs, { cache: 'no-cache' }), fetchJson(DATA_URLS.folders, { cache: 'no-cache' })]);
  state.publicSongs = songs.status === 'fulfilled' && Array.isArray(songs.value) ? songs.value : [];
  state.publicFolders = folders.status === 'fulfilled' && Array.isArray(folders.value) ? folders.value : [];
  state.loadError = songs.status === 'fulfilled' ? null : 'No se ha podido cargar la biblioteca. Comprueba la conexión y vuelve a intentarlo.';
}

async function start() {
  dom.app = document.getElementById('app');
  dom.main = document.getElementById('main');
  dom.view = document.getElementById('view');
  dom.sidebar = document.getElementById('sidebar');
  dom.resize = document.getElementById('library-resize');
  dom.offline = document.getElementById('offline-banner');
  dom.topInput = document.getElementById('top-search-input');
  dom.topClear = document.getElementById('top-search-clear');
  // ADR-0052: cliente de autorización del Worker. Lee ?auth=<base64> si viene (provisionamiento desde la Mac).
  const auth = createAuthClient({
    locationLike: typeof window !== 'undefined' ? window.location : null,
    replaceUrl: (clean) => { try { history.replaceState(null, '', clean); } catch { /* sandbox */ } },
    promptPassword: () => openAuthDialog(),
  });
  // Enlace al Worker para edit-remote.js: authorizedFetch añade X-Auth; reloadLatest se usa para reintentos en 412.
  if (FEATURE_CATALOGO_R2) {
    bindCatalogWorker({
      authorizedFetch: auth.authorizedFetch((path, init) => api.fetch(path, init)),
      getVersion: () => state.catalogVersion,
      reloadLatest: async () => {
        await loadPublicCatalog();
        return { version: state.catalogVersion };
      },
    });
  }
  const indicator = createUploadIndicator();
  dom.uploadIndicator = indicator.button;
  dom.uploadIndicatorText = indicator.text;
  uploads = createUploads(auth);
  uploads.subscribe(onUploadsChange);
  downloads = createDownloads();
  edits = createEdits();
  edits.subscribe(onEditsChange);
  // Lo enviado antes de recargar sigue pendiente (y se ve) hasta que se confirme o falle.
  edits.restore();
  // Cerrar la página con un archivo convirtiéndose o subiéndose lo perdería: el navegador lo pregunta antes.
  window.addEventListener('beforeunload', (event) => {
    if (!uploads.busy()) return;
    event.preventDefault();
    event.returnValue = '';
  });

  const prefs = readJson(PLAYER_PREFS_KEY);
  player = createPlayer({
    audio: document.getElementById('audio'),
    isAvailable: (track) => isPlayable({ ...track, audio: track.audioUrl }),
    isOnDevice,
    onChange: onPlayerChange,
    onNotice: (text) => toast(text),
    volume: prefs.volume ?? 1,
    shuffle: prefs.shuffle === true,
    repeat: prefs.repeat ?? 'off',
  });
  savePlayerPrefs = createPrefsSaver((next) => writeJson(PLAYER_PREFS_KEY, next), player.getState());
  playerUi = mountPlayerUi(ctx, {
    bar: document.getElementById('player-bar'),
    mini: document.getElementById('mini-player'),
    nowPanel: document.getElementById('now-panel'),
  });
  playerUi.update(player.getState());
  mountTopSearch();
  mountResize();

  // El enlace de salto no cambia el hash (que es la ruta): solo lleva el foco al contenido.
  document.querySelector('.skip-link')?.addEventListener('click', (event) => {
    event.preventDefault();
    dom.main.focus();
  });
  window.addEventListener('hashchange', () => {
    userNavigated = true;
    // «Transferir música» (ADR-0044) es una hoja, no una ruta: al volver del login de Spotify (returnTo = #transferir) se
    // abre sobre la vista actual y se limpia el hash para que no se reabra al recargar.
    if (location.hash === '#transferir') {
      history.replaceState(null, '', '#/');
      lazyOpenTransferir(ctx);
    }
    openLetterFromHash();
    onRoute();
  });
  // Un clic en un enlace interno cuenta como navegación (aunque lleve al mismo hash).
  document.addEventListener('click', (event) => {
    const link = event.target.closest?.('a[href^="#/"], a[href="#/"]');
    if (link) userNavigated = true;
  }, true);
  dom.main.addEventListener('scroll', updateStickyHeads, { passive: true });
  const setOnline = () => {
    state.online = navigator.onLine !== false;
    render();
    playerUi.update(player.getState());
    // Al volver la conexión, las ediciones pendientes se revisan enseguida (ADR-0027) y siguen las descargas.
    if (state.online) {
      edits.check();
      if (state.ready) resumeDownloads();
    }
  };
  window.addEventListener('online', setOnline);
  window.addEventListener('offline', setOnline);
  // Y también al volver a la pestaña.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') edits.check();
  });

  const openTransferirOnLoad = location.hash === '#transferir'; // vuelta del login de Spotify (ADR-0044)
  if (openTransferirOnLoad) history.replaceState(null, '', '#/');
  state.route = parseRoute(location.hash);
  render();
  if (openTransferirOnLoad) lazyOpenTransferir(ctx);
  openLetterFromHash();

  registerPwa({
    // Con una canción cargada (sonando o en pausa) o preparándose («Escuchar»), o leyendo una carta, una versión nueva no
    // recarga la página.
    hasMedia: () => Boolean(player?.getState().track) || pageHasMedia() || letterOpen,
    onUpdate: showUpdateNotice,
  }).catch(() => {});
  library = await openLocalLibrary();
  // El índice de portadas (ADR-0029) no retrasa la apertura más de COVER_INDEX_WAIT_MS: si tarda, se aplica al llegar.
  const coverIndexReady = loadCoverIndex();
  const [, localSongs, cached] = await Promise.all([loadPublicCatalog(), loadLocalSongs(), cachedAudioPaths()]);
  await Promise.race([coverIndexReady, new Promise((resolve) => { setTimeout(resolve, COVER_INDEX_WAIT_MS); })]);
  state.localSongs = localSongs;
  state.cached = cached;
  // Lo que el catálogo recién cargado ya refleja deja de estar pendiente.
  const reconcilePublished = () => {
    if (state.loadError) return;
    const published = publicView();
    edits.reconcile(published.songs, published.folders);
  };
  reconcilePublished();
  coverIndexReady.then((loaded) => {
    if (!loaded || state.coverIndex.size === 0) return;
    reconcilePublished();
    rebuildCatalog();
    if (state.ready) render();
  });
  rebuildCatalog();
  // Tiempo real sin coste (ADR-0052): long-poll al Worker para repintar en cuanto cambie el catálogo en R2.
  // Se pausa solo cuando la pestaña está en background. Si cae la conexión, backoff y sigue.
  if (FEATURE_CATALOGO_R2) {
    watchCatalog({
      getVersion: () => state.catalogVersion ?? 0,
      onUpdate: (catalog) => {
        if (!catalog || !Array.isArray(catalog.songs) || !Array.isArray(catalog.folders)) return;
        state.publicSongs = catalog.songs;
        state.publicFolders = catalog.folders;
        state.catalogVersion = Number.isInteger(catalog.version) ? catalog.version : state.catalogVersion;
        if (Number.isInteger(catalog.version)) {
          const etag = `W/"v${catalog.version}"`;
          state.catalogEtag = etag;
          writeStoredEtag(etag);
        }
        // Mantener el storage del catálogo sincronizado con el long-poll (IndexedDB > localStorage) para que el
        // próximo arranque también parta de la versión más reciente conocida.
        writeStoredCatalogPreferIdb(catalog).catch(() => writeStoredCatalog(catalog));
        state.loadError = null;
        try { reconcilePublished(); } catch { /* UI se adapta sola en el siguiente ciclo */ }
        try { rebuildCatalog(); } catch { /* idem */ }
        // Las subidas que esperaban a salir en el catálogo se dan por publicadas ya, sin esperar al sondeo.
        uploads.checkNow();
        if (state.ready) { try { render(); } catch { /* idem */ } }
      },
      onError: () => { /* el backoff lo hace watchCatalog, no mostramos nada en UI */ },
    });
  }
  state.playlists = await library.listPlaylists();
  state.likes = await library.listLikes();
  if (!library.persistent) toast('Este navegador no deja guardar las listas: se perderán al cerrar la página.', { ms: 8000 });
  state.ready = true;
  uploads.restore({ pendingCopies: state.localSongs.filter((song) => song.pending) });
  render();
  resumeDownloads();
  playerUi.update(player.getState());
  document.documentElement.dataset.ready = 'true';
}

start().catch((error) => {
  console.error('Reminiscencia: fallo al arrancar.', error);
  const view = document.getElementById('view');
  if (view) view.textContent = 'No se ha podido abrir Reminiscencia. Recarga la página.';
});
