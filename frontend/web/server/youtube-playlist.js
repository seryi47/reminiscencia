import { spawn as nodeSpawn } from 'node:child_process';
import { createRequire } from 'node:module';

import {
  MAX_PLAYLIST_ITEMS,
  YoutubeApiError,
  canonicalVideoUrl,
  fetchWithTimeout,
  json,
  publicError,
  videoId,
  youtubeUrl,
} from './youtube-common.js';

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 45_000;
const HTML_TIMEOUT_MS = 30_000;
const MUSIC_TIMEOUT_MS = 8_000;
const MAX_MUSIC_RESPONSE_BYTES = 8 * 1024 * 1024;
const TITLE_TIMEOUT_MS = 8_000;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const require = createRequire(import.meta.url);

function bundledExecutable() {
  try {
    return require('youtube-dl-exec/src/constants').YOUTUBE_DL_PATH;
  } catch {
    return '';
  }
}

export function executable(env) {
  const configured = typeof env?.YTDLP_PATH === 'string' ? env.YTDLP_PATH.trim() : '';
  return configured || bundledExecutable() || 'yt-dlp';
}

export function extractPlaylist({ url, stdout, code, timedOut }) {
  if (timedOut) throw new YoutubeApiError(504, 'YouTube tardó demasiado en responder.');
  if (code !== 0) throw new YoutubeApiError(502, 'No se pudo leer la playlist de YouTube. Puede no existir o no ser accesible.');
  const items = [];
  const seen = new Set();
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    // Formato nuevo (2026-12-25): id\ttitle\tchannel. Mantenemos compatibilidad con el formato antiguo
    // (id\ttitle) para no romper si algún runner tiene un yt-dlp que no imprime channel.
    const fields = line.split('\t');
    if (fields.length < 2) continue;
    const id = fields[0].trim();
    if (!VIDEO_ID.test(id) || seen.has(id)) continue;
    const title = String(fields[1] ?? '').trim().slice(0, 200);
    if (!title) {
      throw new YoutubeApiError(502, 'YouTube no devolvió el título original de un vídeo de la playlist.');
    }
    // `NA` es el placeholder de yt-dlp cuando el campo no existe (p. ej. artist en vídeos no YouTube Music).
    const channelRaw = String(fields[2] ?? '').trim();
    const channel = channelRaw && channelRaw !== 'NA' ? channelRaw.slice(0, 200) : '';
    seen.add(id);
    const item = { url: canonicalVideoUrl(id), title };
    if (channel) item.channel = channel;
    items.push(item);
    if (items.length >= MAX_PLAYLIST_ITEMS) break;
  }
  if (items.length === 0) throw new YoutubeApiError(404, 'No se han encontrado canciones accesibles en la playlist.');
  return items;
}

function runYtdlp(url, { spawnImpl = nodeSpawn, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(executable(env), [
      '--no-warnings',
      '--flat-playlist',
      '--playlist-end', String(MAX_PLAYLIST_ITEMS),
      // 2026-12-25: añadimos channel para que el proxy pueda rellenar el artista cuando yt-dlp no exponga uno
      // estructurado (fix «Los del Espacio»). El consumidor (extractPlaylist) ignora el campo si viene vacío.
      '--print', '%(id)s\t%(title)s\t%(channel)s',
      url.href,
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* el proceso puede haber terminado justo antes */ }
    }, TIMEOUT_MS);
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
      if (Buffer.byteLength(stdout) > MAX_OUTPUT_BYTES) {
        try { child.kill('SIGKILL'); } catch { /* idem */ }
        finish(reject, new YoutubeApiError(413, 'La playlist devuelve demasiados datos.'));
      }
    });
    child.stderr?.on('data', (chunk) => { stderrBytes += Buffer.byteLength(String(chunk)); });
    child.on('error', (error) => {
      if (error?.code === 'ENOENT') finish(reject, new YoutubeApiError(503, 'El servidor no tiene yt-dlp configurado.'));
      else finish(reject, new YoutubeApiError(502, 'No se pudo iniciar la lectura de YouTube.'));
    });
    child.on('close', (code) => finish(resolve, { stdout, code, timedOut, stderrBytes }));
  });
}

export function parseAssignedJson(html, marker) {
  const markerAt = String(html ?? '').indexOf(marker);
  if (markerAt < 0) return null;
  const start = markerAt + marker.length;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(html.slice(start, index + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

function decodeHtmlEntities(value) {
  return String(value ?? '').replace(/&(#(?:x[\da-f]+|\d+)|amp|quot|apos|lt|gt|#39);/gi, (match, entity) => {
    const named = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
    if (entity[0] !== '#') return named[entity.toLowerCase()] ?? match;
    const code = entity[1].toLowerCase() === 'x'
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10);
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : match;
  });
}

function metaContent(html, property) {
  const tags = String(html ?? '').matchAll(/<meta\b[^>]*>/gi);
  for (const [tag] of tags) {
    const attributes = Object.fromEntries(
      [...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
        .map(([, name, doubleQuoted, singleQuoted, unquoted]) => [
          name.toLowerCase(),
          doubleQuoted ?? singleQuoted ?? unquoted ?? '',
        ]),
    );
    if ((attributes.property ?? attributes.name ?? '').toLowerCase() === property) {
      return decodeHtmlEntities(attributes.content).trim();
    }
  }
  return '';
}

export function extractVideoTitleHtml(html) {
  const playerResponse = parseAssignedJson(html, 'ytInitialPlayerResponse = ');
  const playerTitle = playerResponse?.videoDetails?.title;
  if (typeof playerTitle === 'string' && playerTitle.trim()) {
    return decodeHtmlEntities(playerTitle).trim().slice(0, 200);
  }

  const openGraphTitle = metaContent(html, 'og:title');
  if (openGraphTitle) return openGraphTitle.slice(0, 200);

  const pageTitle = String(html ?? '').match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const cleanedTitle = decodeHtmlEntities(pageTitle).replace(/\s*-\s*YouTube\s*$/i, '').trim();
  return cleanedTitle && cleanedTitle.toLowerCase() !== 'youtube'
    ? cleanedTitle.slice(0, 200)
    : null;
}

function parseInitialData(html) {
  return parseAssignedJson(html, 'ytInitialData = ');
}

function textFrom(value) {
  if (typeof value?.simpleText === 'string') return value.simpleText;
  if (Array.isArray(value?.runs)) return value.runs.map((run) => run?.text || '').join('');
  return '';
}

function playlistTitleFromHtml(html) {
  const title = metaContent(html, 'og:title')
    || String(html ?? '').match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]
    || '';
  return decodeHtmlEntities(title).replace(/\s*-\s*YouTube Music\s*$/i, '').trim().slice(0, 200);
}

export function extractPlaylistHtml(html) {
  const items = [];
  const seen = new Set();
  const add = (id, title = '') => {
    const originalTitle = String(title ?? '').trim().slice(0, 200);
    if (!VIDEO_ID.test(id) || !originalTitle || seen.has(id) || items.length >= MAX_PLAYLIST_ITEMS) return;
    seen.add(id);
    items.push({ url: canonicalVideoUrl(id), title: originalTitle });
  };
  const visit = (value) => {
    if (items.length >= MAX_PLAYLIST_ITEMS || value === null || value === undefined) return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (typeof value !== 'object') return;
    if (typeof value.videoId === 'string') add(value.videoId, textFrom(value.title) || textFrom(value.videoTitle));
    Object.values(value).forEach(visit);
  };
  visit(parseInitialData(html));
  return items;
}

function findPlaylistShelf(data) {
  if (!data || typeof data !== 'object') return null;
  if (Array.isArray(data)) {
    for (const value of data) {
      const shelf = findPlaylistShelf(value);
      if (shelf) return shelf;
    }
    return null;
  }
  if (data.musicPlaylistShelfRenderer) return data.musicPlaylistShelfRenderer;
  for (const value of Object.values(data)) {
    const shelf = findPlaylistShelf(value);
    if (shelf) return shelf;
  }
  return null;
}

function musicPlaylistItems(data) {
  const items = [];
  const seen = new Set();
  const visit = (value) => {
    if (!value || typeof value !== 'object' || items.length >= MAX_PLAYLIST_ITEMS) return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const renderer = value.musicResponsiveListItemRenderer;
    if (renderer) {
      const id = renderer.playlistItemData?.videoId
        || renderer.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
          ?.playNavigationEndpoint?.watchEndpoint?.videoId;
      const title = textFrom(renderer.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text)
        || textFrom(renderer.title);
      const artist = textFrom(renderer.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text).trim();
      if (VIDEO_ID.test(id ?? '') && title.trim() && !seen.has(id)) {
        seen.add(id);
        items.push({
          url: canonicalVideoUrl(id),
          title: title.trim().slice(0, 200),
          ...(artist ? { artist: Array.from(artist.trim()).slice(0, 200).join('') } : {}),
        });
      }
    }
    Object.values(value).forEach(visit);
  };
  visit(data);
  return items;
}

function continuationFrom(data) {
  if (!data || typeof data !== 'object') return '';
  if (Array.isArray(data)) {
    for (const value of data) {
      const token = continuationFrom(value);
      if (token) return token;
    }
    return '';
  }
  const token = data.nextContinuationData?.continuation
    || data.continuationEndpoint?.continuationCommand?.token
    || data.continuationCommand?.token;
  if (typeof token === 'string' && token) return token;
  for (const value of Object.values(data)) {
    const nested = continuationFrom(value);
    if (nested) return nested;
  }
  return '';
}

async function readPlaylistOembed(url, fetchImpl) {
  const oembedUrl = new URL('https://www.youtube.com/oembed');
  oembedUrl.searchParams.set('url', url.href);
  oembedUrl.searchParams.set('format', 'json');
  const response = await fetchWithTimeout(fetchImpl, oembedUrl.href, {
    headers: { Accept: 'application/json', 'User-Agent': YOUTUBE_USER_AGENT },
  }, TITLE_TIMEOUT_MS);
  if (!response.ok) return '';
  let data;
  try {
    data = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return '';
  }
  return typeof data?.title === 'string' ? data.title.trim().slice(0, 200) : '';
}

async function readPlaylistMusic(url, fetchImpl) {
  const playlistId = url.searchParams.get('list');
  const pageUrl = new URL('https://music.youtube.com/playlist');
  pageUrl.searchParams.set('list', playlistId);
  const page = await fetchWithTimeout(fetchImpl, pageUrl.href, {
    headers: {
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Encoding': 'gzip, deflate',
      'User-Agent': YOUTUBE_USER_AGENT,
    },
  }, HTML_TIMEOUT_MS);
  if (!page.ok) throw new YoutubeApiError(502, 'YouTube Music no ha permitido leer la playlist.');
  const html = await page.text();
  const apiKey = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/)?.[1];
  const clientVersion = html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/)?.[1];
  if (!apiKey || !clientVersion) {
    throw new YoutubeApiError(502, 'YouTube Music no ha devuelto los datos necesarios para leer la playlist.');
  }

  const endpoint = new URL('https://music.youtube.com/youtubei/v1/browse');
  endpoint.searchParams.set('key', apiKey);
  endpoint.searchParams.set('prettyPrint', 'false');
  const context = { client: { clientName: 'WEB_REMIX', clientVersion, hl: 'es', gl: 'ES' } };
  const browse = async (payload) => {
    const response = await fetchWithTimeout(fetchImpl, endpoint.href, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Origin: 'https://music.youtube.com',
        Referer: 'https://music.youtube.com/',
        'User-Agent': YOUTUBE_USER_AGENT,
      },
      body: JSON.stringify({ context, ...payload }),
    }, MUSIC_TIMEOUT_MS);
    if (!response.ok) throw new YoutubeApiError(502, 'YouTube Music no ha devuelto la playlist.');
    const body = await response.text();
    if (Buffer.byteLength(body) > MAX_MUSIC_RESPONSE_BYTES) {
      throw new YoutubeApiError(413, 'La playlist devuelve demasiados datos.');
    }
    try {
      return JSON.parse(body);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new YoutubeApiError(502, 'YouTube Music ha devuelto una respuesta no válida.');
    }
  };

  const data = await browse({ browseId: `VL${playlistId}` });
  const shelf = findPlaylistShelf(data);
  if (!shelf) throw new YoutubeApiError(404, 'No se han encontrado canciones accesibles en la playlist.');

  const items = [];
  const seen = new Set();
  const append = (pageData) => {
    for (const item of musicPlaylistItems(pageData)) {
      const id = videoId(item.url);
      if (!seen.has(id) && items.length < MAX_PLAYLIST_ITEMS) {
        seen.add(id);
        items.push(item);
      }
    }
  };
  append(shelf);
  let token = continuationFrom(shelf) || continuationFrom(data);
  const tokens = new Set();
  while (token && items.length < MAX_PLAYLIST_ITEMS && !tokens.has(token)) {
    tokens.add(token);
    const next = await browse({ continuation: token });
    const nextShelf = findPlaylistShelf(next);
    append(nextShelf ?? next);
    token = continuationFrom(nextShelf ?? next);
  }
  if (items.length === 0) throw new YoutubeApiError(404, 'No se han encontrado canciones accesibles en la playlist.');

  return { items, title: playlistTitleFromHtml(html) };
}

async function readPlaylistHtml(url, fetchImpl) {
  const response = await fetchWithTimeout(fetchImpl, url.href, {
    headers: {
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Encoding': 'gzip, deflate',
      'User-Agent': YOUTUBE_USER_AGENT,
    },
  }, HTML_TIMEOUT_MS);
  if (!response.ok) return { items: [], title: '' };
  const html = await response.text();
  return { items: extractPlaylistHtml(html), title: playlistTitleFromHtml(html) };
}

/**
 * Devuelve `{title, channel}` para un vídeo suelto. El `channel` es el fallback de artista cuando yt-dlp no expone
 * uno estructurado (fix «Los del Espacio», 2026-12-25). oembed da `author_name`, el HTML tiene `ownerChannelName` y
 * yt-dlp da `channel`; cualquiera de los tres sirve.
 */
async function readVideoMeta(url, { fetchImpl, spawnImpl, env }) {
  const id = videoId(url.href);
  const canonicalUrl = canonicalVideoUrl(id);
  const oembedUrl = new URL('https://www.youtube.com/oembed');
  oembedUrl.searchParams.set('url', canonicalUrl);
  oembedUrl.searchParams.set('format', 'json');

  try {
    const response = await fetchWithTimeout(fetchImpl, oembedUrl.href, {
      headers: { Accept: 'application/json', 'User-Agent': YOUTUBE_USER_AGENT },
    }, TITLE_TIMEOUT_MS);
    if (response.ok) {
      let data;
      try {
        data = await response.json();
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (typeof data?.title === 'string' && data.title.trim()) {
        const title = data.title.trim().slice(0, 200);
        const channel = typeof data?.author_name === 'string' ? data.author_name.trim().slice(0, 200) : '';
        return { title, channel };
      }
    }
  } catch (error) {
    if (!(error instanceof YoutubeApiError)) throw error;
  }

  try {
    const response = await fetchWithTimeout(fetchImpl, canonicalUrl, {
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Encoding': 'gzip, deflate',
        'User-Agent': YOUTUBE_USER_AGENT,
      },
    }, HTML_TIMEOUT_MS);
    if (response.ok) {
      const html = await response.text();
      const title = extractVideoTitleHtml(html);
      if (title) {
        const channelMatch = html.match(/"ownerChannelName"\s*:\s*"((?:[^"\\]|\\.){1,200})"/);
        const channel = channelMatch ? JSON.parse(`"${channelMatch[1]}"`) : '';
        return { title, channel };
      }
    }
  } catch (error) {
    if (!(error instanceof YoutubeApiError)) throw error;
  }

  try {
    const result = await runYtdlp(new URL(canonicalUrl), { spawnImpl, env });
    const [item] = extractPlaylist({ url: new URL(canonicalUrl), ...result });
    if (item?.title) return { title: item.title, channel: item.channel || '' };
  } catch (error) {
    if (!(error instanceof YoutubeApiError)) throw error;
  }

  throw new YoutubeApiError(502, 'No se pudo leer el título original del vídeo de YouTube.');
}

export async function handlePlaylist(request, { spawnImpl = nodeSpawn, env = process.env, fetchImpl = globalThis.fetch } = {}) {
  try {
    if (request.method !== 'GET') throw new YoutubeApiError(405, 'Solo se admite GET.');
    const value = new URL(request.url).searchParams.get('url') ?? '';
    const playlistUrl = youtubeUrl(value, { playlist: true });
    const url = playlistUrl || youtubeUrl(value);
    if (!url) throw new YoutubeApiError(400, 'La URL de YouTube no es válida.');

    // OEmbed es la fuente primaria del título; la página y yt-dlp son alternativas
    // para los vídeos que no devuelven metadatos por esa vía.
    if (!playlistUrl) {
      const meta = await readVideoMeta(url, { fetchImpl, spawnImpl, env });
      const item = { url: url.href, title: meta.title };
      if (meta.channel) item.channel = meta.channel;
      return json(200, { items: [item] });
    }

    let title = '';
    try {
      title = await readPlaylistOembed(url, fetchImpl);
    } catch (error) {
      if (!(error instanceof YoutubeApiError)) throw error;
    }

    let items = [];
    let ytdlpError = null;
    try {
      const result = await runYtdlp(url, { spawnImpl, env });
      items = extractPlaylist({ url, ...result });
    } catch (error) {
      if (!(error instanceof YoutubeApiError) || ![404, 413, 502, 503, 504].includes(error.status)) throw error;
      ytdlpError = error;
    }

    let musicError = null;
    if (items.length === 0 || !title || items.some((item) => !item.artist)) {
      try {
        const music = await readPlaylistMusic(url, fetchImpl);
        if (items.length === 0) {
          items = music.items;
        } else {
          const artistsById = new Map(music.items.map((item) => [videoId(item.url), item.artist]));
          items = items.map((item) => {
            const artist = item.artist || artistsById.get(videoId(item.url));
            return artist ? { ...item, artist } : item;
          });
        }
        if (!title) title = music.title;
      } catch (error) {
        if (!(error instanceof YoutubeApiError)) throw error;
        musicError = error;
      }
    }

    if (items.length === 0 || !title) {
      const page = await readPlaylistHtml(url, fetchImpl);
      if (items.length === 0) items = page.items;
      if (!title) title = page.title;
    }
    if (items.length === 0) {
      throw ytdlpError ?? musicError ?? new YoutubeApiError(404, 'No se han encontrado canciones accesibles en la playlist.');
    }
    if (!title) {
      throw new YoutubeApiError(502, 'YouTube no ha devuelto el nombre original de la playlist.');
    }
    return json(200, { items, playlist: { id: url.searchParams.get('list'), title } });
  } catch (error) {
    return publicError(error);
  }
}

export function GET(request) {
  return handlePlaylist(request, { env: process.env, fetchImpl: globalThis.fetch });
}
