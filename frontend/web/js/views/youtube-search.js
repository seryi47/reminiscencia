// Resultados de YouTube dentro del buscador (ADR-0021). Aparecen debajo de los de la biblioteca: solos si la biblioteca
// no tiene la canción y, si la tiene, al pulsar «Buscar en YouTube». «Escuchar» descarga la canción y la pone en el reproductor
// de siempre en cuanto hay bastante audio, y después sigue la biblioteca; el vídeo no se abre nunca. «Descargar» solo la descarga.
// La descarga es la de Homeostasia (importYoutubeVideo).

import {
  YOUTUBE_MIN_QUERY,
  formatClock,
  searchYoutube,
  shouldSearchAutomatically,
  youtubeQuery,
} from '../youtube-search.js';
import { el } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { importYoutubeVideo, youtubeAudio } from './homeostasia.js';

const DEBOUNCE_MS = 700;
const CACHE_LIMIT = 30;

// Estado que sobrevive a repintar los resultados (cada tecla, cada chip).
const cache = new Map();
const downloads = new Map();
let session = null;

// Lo último que se ha pedido escuchar y aún se está preparando: { id, order, unprime }. `order` es la cuenta de lo que se ha
// pedido poner (ctx.playOrder): si entretanto se pone otra cosa, esta ya no suena sola.
let waiting = null;
const isWaiting = (ctx, id) => waiting?.id === id && waiting.order === ctx.playOrder();

function stopWaiting(id) {
  if (waiting?.id !== id) return;
  waiting.unprime();
  waiting = null;
}

// Fila → su función de pintar. Un vídeo puede tener una fila nueva si el buscador se ha repintado a media descarga.
const painters = new WeakMap();
function repaintRows() {
  for (const row of document.querySelectorAll('.yt-row')) painters.get(row)?.();
}

function remember(query, items) {
  cache.delete(query);
  cache.set(query, items);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
}

function endSession() {
  if (!session) return;
  clearTimeout(session.timer);
  session.controller.abort();
  session = null;
}

/** Sección «En YouTube» para el texto buscado. [songCount] son las canciones de la biblioteca que coinciden. */
export function youtubeSection(ctx, rawQuery, songCount) {
  endSession();
  const query = youtubeQuery(rawQuery);
  const section = el('section', { class: 'yt-section', 'aria-labelledby': 'resultados-youtube', 'data-testid': 'youtube-section' },
    el('h2', { class: 'shelf-title', id: 'resultados-youtube' }, 'En YouTube'));
  if (!query) {
    section.append(el('p', { class: 'empty-text', 'data-testid': 'youtube-hint' },
      `Escribe al menos ${YOUTUBE_MIN_QUERY} letras para buscar también en YouTube.`));
    return section;
  }
  const body = el('div', { class: 'yt-body' });
  section.append(body);
  const mine = { controller: new AbortController(), timer: null };
  session = mine;

  const show = (items) => {
    body.replaceChildren(...resultNodes(ctx, items, query));
  };
  const run = async () => {
    body.replaceChildren(el('p', { class: 'empty-text', role: 'status', 'data-testid': 'youtube-loading' }, 'Buscando en YouTube…'));
    try {
      const items = await searchYoutube(query, { signal: mine.controller.signal });
      remember(query, items);
      if (session === mine) show(items);
    } catch (error) {
      if (error?.name === 'AbortError' || session !== mine) return;
      body.replaceChildren(el('div', { class: 'yt-error', role: 'alert', 'data-testid': 'youtube-error' },
        el('p', { class: 'empty-text' }, error.message),
        el('button', { type: 'button', class: 'button button-outline button-small', on: { click: run } }, 'Reintentar')));
    }
  };

  if (cache.has(query)) {
    show(cache.get(query));
  } else if (shouldSearchAutomatically(songCount)) {
    if (navigator.onLine === false) {
      body.replaceChildren(el('p', { class: 'empty-text' }, 'Sin conexión: la búsqueda en YouTube necesita internet.'));
    } else {
      body.replaceChildren(el('p', { class: 'empty-text', role: 'status' }, 'Buscando en YouTube…'));
      mine.timer = setTimeout(() => { if (session === mine) run(); }, DEBOUNCE_MS);
    }
  } else {
    body.replaceChildren(el('button', {
      type: 'button',
      class: 'button button-outline',
      'data-testid': 'youtube-search-button',
      on: { click: run },
    }, icon('search', { size: 18 }), `Buscar «${query}» en YouTube`));
  }
  return section;
}

function resultNodes(ctx, items, query) {
  if (items.length === 0) {
    return [el('p', { class: 'empty-text', 'data-testid': 'youtube-empty' }, `YouTube no ha encontrado canciones para «${query}».`)];
  }
  return [
    el('p', { class: 'sr-only', role: 'status' }, `${items.length} ${items.length === 1 ? 'resultado' : 'resultados'} en YouTube.`),
    el('ul', { class: 'yt-list', 'data-testid': 'youtube-results' }, items.map((item) => resultRow(ctx, item))),
  ];
}

function resultRow(ctx, item) {
  const meta = [item.artist, item.durationS > 0 ? formatClock(item.durationS) : ''].filter(Boolean).join(' · ');
  const status = el('p', { class: 'yt-status', role: 'status', 'data-testid': 'youtube-status' });
  const listen = el('button', {
    type: 'button',
    class: 'button button-primary button-small yt-listen',
    'aria-label': `Escuchar ${item.title}`,
    'data-testid': 'youtube-listen',
  }, icon('play', { size: 16 }), 'Escuchar');
  const download = el('button', {
    type: 'button',
    class: 'button button-outline button-small yt-download',
    'aria-label': `Descargar ${item.title}`,
    'data-testid': 'youtube-download',
  }, icon('download', { size: 16 }), 'Descargar');
  const progress = el('button', {
    type: 'button',
    class: 'button button-text button-small',
    'data-testid': 'youtube-progress',
    hidden: true,
    on: { click: () => ctx.openUpload() },
  }, 'Ver el progreso');
  const row = el('li', { class: 'yt-row', 'data-testid': 'youtube-result', 'data-video-id': item.id },
    el('div', { class: 'yt-main' },
      el('div', { class: 'yt-info' },
        el('p', { class: 'yt-title' }, item.title),
        el('p', { class: 'yt-meta' }, meta)),
      el('div', { class: 'yt-actions' }, listen, download)),
    status, progress);

  const paint = () => {
    const preparing = isWaiting(ctx, item.id);
    listen.setAttribute('aria-disabled', String(preparing));
    listen.lastChild.textContent = preparing ? 'Preparando…' : 'Escuchar';
    const state = downloads.get(item.id);
    download.disabled = state?.state === 'running' || state?.state === 'queued';
    download.lastChild.textContent = state?.state === 'queued' ? 'En cola' : state?.state === 'running' ? 'Descargando…' : state?.state === 'error' ? 'Reintentar' : 'Descargar';
    const text = [state?.message, preparing ? 'Sonará sola en cuanto esté lista.' : ''].filter(Boolean).join(' ');
    if (status.textContent !== text) status.textContent = text; // es una región viva: solo se anuncia lo que cambia
    progress.hidden = state?.state !== 'queued';
  };

  const play = (audio) => {
    stopWaiting(item.id);
    ctx.playYoutube({ videoId: item.id, title: item.title, artist: item.artist, durationS: audio.seconds ?? item.durationS, blob: audio.blob, partial: audio.partial });
  };

  const startDownload = async () => {
    if (downloads.get(item.id)?.state === 'running' || downloads.get(item.id)?.state === 'queued') return;
    downloads.set(item.id, { state: 'running', message: 'Preparando la descarga…' });
    repaintRows();
    try {
      const result = await importYoutubeVideo(ctx, item.url, {
        title: item.title,
        artist: item.artist ?? '',
        onStatus: (message) => {
          downloads.set(item.id, { state: 'running', message });
          repaintRows();
        },
        onAudio: (audio) => {
          if (isWaiting(ctx, item.id)) play(audio);
          else if (!audio.partial) ctx.completeYoutube(item.id, audio.blob);
          repaintRows();
        },
      });
      downloads.set(item.id, {
        state: 'queued',
        message: result === 'queued'
          ? 'Añadida a la cola de subidas. Estará en la biblioteca cuando se publique.'
          : 'Esta canción ya se había descargado.',
      });
    } catch (error) {
      downloads.set(item.id, { state: 'error', message: error?.message || 'No se pudo descargar la canción.' });
      ctx.completeYoutube(item.id); // si sonaba su principio, no va a llegar más
    }
    stopWaiting(item.id);
    repaintRows();
  };

  const listenNow = async () => {
    if (isWaiting(ctx, item.id) || ctx.resumeYoutube(item.id)) return;
    if (waiting) stopWaiting(waiting.id);
    waiting = { id: item.id, order: ctx.playOrder(), unprime: ctx.primeAudio() };
    repaintRows();
    if (downloads.get(item.id)?.state === 'queued') {
      // Descargada hace un momento y todavía convirtiéndose para subirla: su audio está en este navegador.
      const blob = await youtubeAudio(item.id);
      if (blob) {
        if (isWaiting(ctx, item.id)) play({ blob, partial: false });
        repaintRows();
        return;
      }
      downloads.delete(item.id);
    }
    startDownload();
  };

  listen.addEventListener('click', listenNow);
  download.addEventListener('click', startDownload);
  painters.set(row, paint);
  paint();
  return row;
}
