// Lógica pura del modo sin conexión: nombres de caché, rutas del shell y de audio,
// planificación de descargas, rangos de audio y formato de tamaños.
// No usa DOM ni APIs del navegador, así que se prueba directamente en node
// (tests/web-unit/offline-core.test.mjs).

import { normalizeApiBase, WORKER_API_BASE } from './api-config.js';

/** Versión del shell (HTML, CSS, JS, fuentes, datos e iconos). Súbela cuando cambie el shell
 *  de forma que las copias guardadas dejen de servir: el service worker crea una
 *  caché nueva y borra las versiones anteriores al activarse. */
export const SHELL_VERSION = 97;

/** Origen público del bucket de audio en Cloudflare R2 por r2.dev (ADR-0020): las portadas y, desde ADR-0031, el
 *  respaldo del audio. Debe coincidir con media-src, connect-src e img-src de vercel.json y _headers. */
export const AUDIO_ORIGIN = 'https://pub-8a005187082e401abad47cdee4ec88ab.r2.dev';

/** Origen del Worker que sirve el audio público (ADR-0031): el mismo del API, WORKER_API_BASE de js/api-config.js (no
 *  se repite aquí), o '' si no hay Worker (entonces el audio va a r2.dev, como antes). vercel.json redirige
 *  /audio/:file a este origen y lo admite en media-src; tests/web-unit/cabeceras.test.mjs comprueba que coinciden. */
export const WORKER_AUDIO_ORIGIN = normalizeApiBase(WORKER_API_BASE);

/** ¿Es la ruta de un audio de la biblioteca que se pide fuera (no una canción subida a este navegador, L<16 hex)? */
function remoteAudioPath(url) {
  const path = pathOf(url);
  if (path === null || !AUDIO_PATTERN.test(path) || LOCAL_AUDIO_PATTERN.test(path)) return null;
  return path;
}

/** URL en R2 (r2.dev) de un audio de la biblioteca (/audio/<id>.opus), o null si no lo es. Las canciones subidas a
 *  este navegador (L<16 hex) no están en R2. */
export function r2AudioUrl(url) {
  const path = remoteAudioPath(url);
  return path === null ? null : `${AUDIO_ORIGIN}${path}`;
}

/** Dónde pedir un audio de la biblioteca, por orden (ADR-0031): el Worker (si hay) y r2.dev. El service worker prueba
 *  cada una y, si todas fallan, el propio origen (que vercel.json redirige al Worker). [] si no es de la biblioteca o es
 *  una canción subida a este navegador. workerOrigin es inyectable para las pruebas. */
export function remoteAudioUrls(url, workerOrigin = WORKER_AUDIO_ORIGIN) {
  const path = remoteAudioPath(url);
  if (path === null) return [];
  const worker = normalizeApiBase(workerOrigin);
  return [...(worker ? [`${worker}${path}`] : []), `${AUDIO_ORIGIN}${path}`];
}

/** Tiempo para que el Worker o r2.dev empiecen a responder antes de pasar al siguiente (solo cabeceras: una vez
 *  empezada, la descarga no tiene límite). */
export const AUDIO_HEADERS_TIMEOUT_MS = 10_000;

/** Prefijo de las cachés del shell; sirve para reconocer las antiguas al limpiar. */
export const SHELL_CACHE_PREFIX = 'reminiscencia-shell-';

const AUDIO_CACHE = 'reminiscencia-audio-v1';
const COVER_CACHE = 'reminiscencia-portadas-v1';

// Base para resolver rutas relativas. Solo se usa el pathname.
const BASE = 'http://localhost/';

// Canciones: el id va en el nombre del fichero, así que solo se admiten caracteres seguros.
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

const SHELL_PATHS = new Set(['/', '/index.html', '/manifest.webmanifest']);
const SHELL_PATTERNS = [
  /^\/js\/(?:[^/]+\/)*[^/]+\.js$/, // módulos, también los de js/ui/, js/views/ y js/cuidador/
  /^\/css\/[^/]+\.css$/,
  /^\/fonts\/[^/]+\.woff2$/,
  /^\/data\/[^/]+\.json$/,
  /^\/icons\/[^/]+\.png$/,
];
const DATA_PATTERN = /^\/data\/[^/]+\.json$/;
const CATALOG_PATTERN = /^\/api\/catalogo\/(latest|historial)(?:$|\?)/;
const AUDIO_PATTERN = /^\/audio\/[^/]+\.opus$/;
const LOCAL_AUDIO_PATTERN = /^\/audio\/(L[0-9a-f]{16})\.opus$/;
const COVER_PATTERN = /^\/covers\/[A-Za-z0-9_-]{1,64}\.jpg$/;
// ADR-0050: miniaturas 160×160 de las portadas, para listas y filas (compiladas por el backend junto a covers/).
const THUMB_PATTERN = /^\/thumbs\/[A-Za-z0-9_-]{1,64}\.jpg$/;

/** Rutas desde la raíz del sitio que el service worker precarga al instalarse. Las que
 *  no existen (por ejemplo, ficheros de otras ramas) se omiten sin error. Al añadir una hoja,
 *  una fuente, un módulo, un dato o un icono, añádelo aquí: la prueba de cobertura de
 *  tests/web-unit/offline-core.test.mjs falla si falta alguno. */
export const SHELL_ASSETS = Object.freeze([
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/css/tokens.css',
  '/css/app.css',
  '/css/audio-editor.css',
  '/fonts/figtree-400.woff2',
  '/fonts/figtree-600.woff2',
  '/fonts/figtree-700.woff2',
  '/fonts/figtree-800.woff2',
  '/js/app.js',
  '/js/api-config.js',
  '/js/auth.js',
  '/js/catalog.js',
  '/js/catalog-remote.js',
  '/js/idb-catalog-store.js',
  '/js/cover-prefetch.js',
  '/js/youtube-search.js',
  '/js/youtube-dedup.js',
  '/js/cover-color.js',
  '/js/cover-image.js',
  '/js/cover-index.js',
  '/js/duplicates.js',
  '/js/edit-pending.js',
  '/js/edit-remote.js',
  '/js/library-match.js',
  '/js/local-library.js',
  '/js/offline-core.js',
  '/js/offline-downloads.js',
  '/js/virtual-list.js',
  '/js/player.js',
  '/js/pwa.js',
  '/js/intake.js',
  '/js/spotify-transfer.js',
  '/js/spotify-webplayer.js',
  '/js/ui/dom.js',
  '/js/ui/icons.js',
  '/js/views/collection.js',
  '/js/views/components.js',
  '/js/views/edit.js',
  '/js/views/home.js',
  '/js/views/library.js',
  '/js/views/player-ui.js',
  '/js/views/search.js',
  '/js/views/youtube-search.js',
  // Hojas modales + sus dependencias (ADR-0049): fuera del shell inicial. Se cargan bajo demanda y entran en la caché
  // con staleWhileRevalidate al primer uso. Ahorro medido: ~0.6-0.8 MB en la instalación del service worker.
  //
  //   '/js/views/upload.js',
  //   '/js/views/homeostasia.js',
  //   '/js/views/transferir.js',
  //   '/js/views/recognize.js',
  //   '/js/views/letter.js' y '/fonts/nunito-700.woff2',
  //   '/js/cuidador/incidencias.js',
  //   '/js/cuidador/subida-local.js',
  //   '/js/cuidador/subida-publica.js',
  //   '/js/cuidador/subida-estado.js',
  //   '/js/cuidador/subida-zip.js',
  //   '/js/cuidador/zip.js',
  '/data/songs.json',
  '/data/folders.json',
  '/data/catalog.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
]);

/** Nombre de la caché del shell para una versión: 'reminiscencia-shell-v<N>'. */
export function shellCacheName(version = SHELL_VERSION) {
  if (!Number.isInteger(version) || version < 1) {
    throw new RangeError(`Versión de shell no válida: ${version}`);
  }
  return `${SHELL_CACHE_PREFIX}v${version}`;
}

/** Nombre de la caché de portadas (covers/<id>.jpg): se guardan al verse y sobreviven a los cambios de shell. */
export function coverCacheName() {
  return COVER_CACHE;
}

/** ¿Es una portada publicada (/covers/<id>.jpg)? */
export function isCoverRequest(url) {
  const path = pathOf(url);
  return path !== null && COVER_PATTERN.test(path);
}

/** ¿Es una miniatura publicada (/thumbs/<id>.jpg)? ADR-0050. Se cachea junto a las portadas (son derivadas del
 *  mismo contenido inmutable; no vale la pena una caché aparte). */
export function isThumbRequest(url) {
  const path = pathOf(url);
  return path !== null && THUMB_PATTERN.test(path);
}

/** Nombre de la caché de audio guardado para escuchar sin conexión. */
export function audioCacheName() {
  return AUDIO_CACHE;
}

/** Ruta (sin origen ni query) de una URL o ruta, o null si no se puede interpretar. */
function pathOf(url) {
  try {
    return new URL(String(url), BASE).pathname;
  } catch {
    return null;
  }
}

/** ¿Es una petición del shell (páginas, CSS, fuentes, JS, datos o iconos)? Mira solo la ruta:
 *  el service worker filtra antes el origen. */
export function isShellRequest(url) {
  const path = pathOf(url);
  if (path === null) return false;
  return SHELL_PATHS.has(path) || SHELL_PATTERNS.some((pattern) => pattern.test(path));
}

/** ¿Es un fichero de datos (data/*.json)? Se pide primero a la red y, si falla, a la caché. */
export function isDataRequest(url) {
  const path = pathOf(url);
  return path !== null && DATA_PATTERN.test(path);
}

/** ¿Es una lectura del catálogo o el historial del Worker (ADR-0052)? Se trata como /data/*.json:
 *  network-first con caché de respaldo para quien esté sin conexión. */
export function isCatalogApiRequest(url) {
  if (typeof url !== 'string') url = String(url ?? '');
  const path = pathOf(url) ?? '';
  // El Worker expone `/api/catalogo/latest` y `/api/catalogo/historial`; dejamos fuera las escrituras.
  if (!CATALOG_PATTERN.test(path)) return false;
  return true;
}

/** Identificador de una canción subida a este navegador si la ruta es /audio/L<16 hex>.opus (la sirve el service
 *  worker desde IndexedDB; ADR-0015), o null. */
export function localAudioId(url) {
  const path = pathOf(url);
  const match = path === null ? null : LOCAL_AUDIO_PATTERN.exec(path);
  return match ? match[1] : null;
}

/** ¿Es un audio de la biblioteca (/audio/<id>.opus)? */
export function isAudioRequest(url) {
  const path = pathOf(url);
  return path !== null && AUDIO_PATTERN.test(path);
}

/** Rutas relativas 'audio/<id>.opus' de las canciones, sin repetir. Ignora entradas
 *  sin id válido. */
export function listAudioUrls(songs) {
  if (!Array.isArray(songs)) return [];
  const paths = new Set();
  for (const song of songs) {
    // Las canciones subidas desde este dispositivo (ADR-0012) no están en el servidor: no se descargan.
    if (song && song.local === true) continue;
    const id = song && typeof song === 'object' ? song.id : undefined;
    if (typeof id === 'string' && SAFE_ID.test(id)) {
      paths.add(`audio/${id}.opus`);
    }
  }
  return [...paths];
}

/** Separa las rutas de audio pendientes de descargar de las que ya están en caché.
 *  cachedUrls puede mezclar rutas relativas y URL absolutas. */
export function planOfflineDownload(songs, cachedUrls = []) {
  const cached = new Set();
  for (const url of cachedUrls ?? []) {
    const path = pathOf(url);
    if (path !== null) cached.add(path.replace(/^\//, ''));
  }
  const toDownload = [];
  const alreadyCached = [];
  for (const relative of listAudioUrls(songs)) {
    if (cached.has(relative)) alreadyCached.push(relative);
    else toDownload.push(relative);
  }
  return { toDownload, alreadyCached };
}

/** Interpreta una cabecera Range de un único tramo ('bytes=a-b', 'bytes=a-', 'bytes=-n').
 *  Devuelve null si no hay que atender un rango (cabecera ausente, mal formada, con varios
 *  tramos o invertida), 'unsatisfiable' si el rango queda fuera del fichero, o
 *  {start, end} con end inclusivo ya acotado a size - 1. */
export function parseRange(header, size) {
  if (typeof header !== 'string' || !header.startsWith('bytes=')) return null;
  const spec = header.slice('bytes='.length).trim();
  if (spec.includes(',')) return null;
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (!(size > 0)) return 'unsatisfiable';

  const [, first, last] = match;
  if (first === '') {
    // Sufijo: los últimos n bytes del fichero.
    const suffix = Number(last);
    if (suffix === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last === '' ? Infinity : Number(last);
  if (end < start) return null; // rango invertido: la cabecera se ignora
  if (start >= size) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** Tamaño legible en español: '512 B', '1,5 KB', '12 MB'. Devuelve '—' si el valor
 *  no es un número finito no negativo. */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  let text = formatNumber(value, unit);
  // Al redondear puede llegar a 1024 (por ejemplo 1023,9 KB): pasa a la unidad siguiente.
  if (Number(text.replace(',', '.')) >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
    text = formatNumber(value, unit);
  }
  return `${text} ${UNITS[unit]}`;
}

function formatNumber(value, unit) {
  const rounded = unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return String(rounded).replace('.', ',');
}
