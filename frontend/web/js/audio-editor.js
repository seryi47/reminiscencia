// Recortador de audio (ADR-0053 rev. 2026-12-20): editor cliente-side con WaveSurfer.js (waveform +
// regions + timeline) y ffmpeg-wasm. Abre un modal con la onda completa de la canción, deja marcar
// una o varias "regiones a borrar" (principio, medio, final), hace el corte localmente con
// ffmpeg-wasm (`-c copy`, LOSSLESS a nivel de página Opus) y sube el resultado a
// POST /api/song/<id>/replace_audio del Worker, que sobreescribe R2 y actualiza el catálogo.
//
// Rediseño 2026-12-20 (sobre la versión 2026-12-14):
//   - Timeline persistente encima del waveform (plugin oficial de wavesurfer).
//   - Tiempo actual visible junto al botón play ("0:23 / 4:56") que se actualiza en tiempo real.
//   - Zoom (menos / más / ajustar) con botones y rueda del ratón.
//   - Vista previa del resultado: reproduce saltando las regiones rojas, exactamente como quedará
//     el fichero guardado (sin necesidad de ffmpeg).
//   - Inputs numéricos por región (h:m:s) para precisión que no permite el arrastre.
//   - Separación visual clara entre conservado y marcado a borrar (badge + línea).
//
// Carga perezosa (lazy): WaveSurfer y ffmpeg-wasm se descargan solo al abrir el editor (son ~1 MB +
// ~10 MB) desde unpkg (admitido por script-src de la CSP).
//
// Autorización: usa el X-Auth que ya guarda la sesión principal (js/auth.js).

import { api } from './api-config.js';
import { buildHeaders, isValidAuth, STORAGE_KEY as AUTH_STORAGE_KEY, ACTOR_KEY } from './auth.js';
import { el, toast } from './ui/dom.js';

function readStoredAuth() {
  try {
    const value = globalThis.localStorage?.getItem?.(AUTH_STORAGE_KEY);
    return isValidAuth(value) ? value : '';
  } catch {
    return '';
  }
}

function readStoredActor() {
  try {
    const value = globalThis.localStorage?.getItem?.(ACTOR_KEY);
    return typeof value === 'string' && value !== '' ? value : 'recortador';
  } catch {
    return 'recortador';
  }
}

// CDN ESM para WaveSurfer y ffmpeg-wasm. unpkg entrega el módulo ESM listo.
const WAVESURFER_URL = 'https://unpkg.com/wavesurfer.js@7.11.0/dist/wavesurfer.esm.js';
const WAVESURFER_REGIONS_URL = 'https://unpkg.com/wavesurfer.js@7.11.0/dist/plugins/regions.esm.js';
const WAVESURFER_TIMELINE_URL = 'https://unpkg.com/wavesurfer.js@7.11.0/dist/plugins/timeline.esm.js';
const FFMPEG_URL = 'https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/esm/index.js';
const FFMPEG_UTIL_URL = 'https://unpkg.com/@ffmpeg/util@0.12.2/dist/esm/index.js';
// Core (JS) y wasm se cargan como blob porque la CSP admite blob: en script-src/connect-src.
const FFMPEG_CORE_URL = 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.js';
const FFMPEG_WASM_URL = 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.wasm';
// 2026-12-22: el ffmpeg.js del wrapper crea un Web Worker apuntando a su `worker.js` (bundleado
// como ES module). Un `new Worker(url, { type: 'module' })` cross-origin falla si el servidor no
// envía CORS (unpkg SÍ lo envía, pero el User-Agent del Worker dispara otra política). El fix es
// cargar también `worker.js` como blob y pasarlo por el campo `classWorkerURL` de ff.load(), que
// internamente lo usa como constructor del Worker. Sin esto, abrir el recortador en producción
// tiraba: "Failed to construct 'Worker': Script at '…worker.js' cannot be accessed from origin
// 'https://reminiscencia.cometia.es'."
const FFMPEG_WORKER_URL = 'https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/esm/worker.js';

let ffmpegInstance = null;

/** Formato mm:ss, para toda la UI. */
function fmtTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

/** Formato mm:ss.dec (1 decimal) para precisión en inputs numéricos. */
export function fmtTimePrecise(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.0';
  const whole = Math.floor(seconds);
  const dec = Math.round((seconds - whole) * 10);
  const m = Math.floor(whole / 60);
  const s = String(whole % 60).padStart(2, '0');
  return `${m}:${s}.${dec}`;
}

/** Parsea "m:ss.d" o "ss.d" o un número → segundos. Null si inválido. */
export function parseTime(text) {
  if (typeof text !== 'string') return null;
  const clean = text.trim();
  if (clean === '') return null;
  const asNumber = Number(clean);
  if (Number.isFinite(asNumber) && asNumber >= 0) return asNumber;
  const match = /^(\d+):([0-5]?\d)(?:\.(\d+))?$/.exec(clean);
  if (!match) return null;
  const m = Number(match[1]);
  const s = Number(match[2]);
  const dec = match[3] ? Number(`0.${match[3]}`) : 0;
  return m * 60 + s + dec;
}

/** Segmentos a CONSERVAR (fuera de las regiones rojas). Se solapan, se recortan a [0, duration]. */
export function keepSegments(duration, regions) {
  const ranges = regions
    .map(({ start, end }) => [Math.max(0, Math.min(duration, Number(start))), Math.max(0, Math.min(duration, Number(end)))])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [a, b] of ranges) {
    if (merged.length === 0 || a > merged[merged.length - 1][1]) merged.push([a, b]);
    else merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], b);
  }
  const keep = [];
  let cursor = 0;
  for (const [a, b] of merged) {
    if (a > cursor) keep.push([cursor, a]);
    cursor = b;
  }
  if (cursor < duration) keep.push([cursor, duration]);
  // Filtra segmentos muy cortos (<100 ms) que ffmpeg -c copy no puede cortar con precisión.
  return keep.filter(([a, b]) => b - a >= 0.1);
}

export function computeTrimmedDuration(duration, regions) {
  return keepSegments(duration, regions).reduce((acc, [a, b]) => acc + (b - a), 0);
}

/** Carga ffmpeg-wasm. onProgress(ratio) permite pintar una barra real durante el corte. */
async function loadFfmpeg(onProgress) {
  const t0 = performance.now();
  if (ffmpegInstance) {
    console.log('[audio-editor] loadFfmpeg: reusing instance');
    if (onProgress) ffmpegInstance.ff.on('progress', ({ progress }) => onProgress(progress));
    return ffmpegInstance;
  }
  console.log('[audio-editor] loadFfmpeg: importing @ffmpeg/ffmpeg y @ffmpeg/util desde unpkg…');
  const [{ FFmpeg }, util] = await Promise.all([
    import(/* @vite-ignore */ FFMPEG_URL),
    import(/* @vite-ignore */ FFMPEG_UTIL_URL),
  ]);
  console.log(`[audio-editor] loadFfmpeg: imports OK (${(performance.now()-t0).toFixed(0)}ms). Instanciando FFmpeg…`);
  const ff = new FFmpeg();
  if (onProgress) ff.on('progress', ({ progress }) => onProgress(progress));
  // 2026-12-22: capturamos stderr/stdout de ffmpeg para diagnosticar cuelgues y darle al user feedback real.
  ff.on('log', ({ type, message }) => {
    try { console.log(`[ffmpeg:${type}] ${message}`); } catch { /* ignora */ }
  });
  console.log('[audio-editor] loadFfmpeg: preparando blobs de core/wasm/worker…');
  const coreURL = await util.toBlobURL(FFMPEG_CORE_URL, 'text/javascript');
  const wasmURL = await util.toBlobURL(FFMPEG_WASM_URL, 'application/wasm');
  const classWorkerURL = await util.toBlobURL(FFMPEG_WORKER_URL, 'text/javascript');
  console.log(`[audio-editor] loadFfmpeg: blobs preparados (${(performance.now()-t0).toFixed(0)}ms). Llamando ff.load()…`);
  await Promise.race([
    ff.load({ coreURL, wasmURL, classWorkerURL }),
    new Promise((_, reject) => setTimeout(
      () => reject(new Error('ff.load() tardó más de 60 s cargando el wasm (10 MB desde unpkg)')),
      60000,
    )),
  ]);
  console.log(`[audio-editor] loadFfmpeg: ff.load() OK (${(performance.now()-t0).toFixed(0)}ms total)`);
  ffmpegInstance = { ff, util };
  return ffmpegInstance;
}

/** Recorta un ArrayBuffer .opus dejando solo los `segments` indicados. `-c copy` = lossless (~20 ms granularidad).
 * Si `-c copy` falla con Opus (los puntos de corte pueden caer entre páginas Ogg), se reintenta con
 * re-encoding `-c:a libopus -b:a 128k` que es preciso al milisegundo (ligera pérdida de calidad).
 * Cada ffmpeg-exec tiene timeout de 90s para no colgarse indefinidamente. */
export async function trimOpus(inputBuffer, segments, onProgress) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error('No queda nada que guardar: todos los trozos están marcados para borrar.');
  }
  const { ff } = await loadFfmpeg(onProgress);
  const input = new Uint8Array(inputBuffer);
  console.log(`[audio-editor] trimOpus: ${segments.length} segmentos, input=${input.length} bytes`);
  await ff.writeFile('in.opus', input);

  // Timeout por operación para que un cuelgue del worker no deje la UI con "Recortando…" eterno.
  async function execWithTimeout(args, label, timeoutMs = 90000) {
    console.log(`[audio-editor] ffmpeg ${label}: ${args.join(' ')}`);
    return Promise.race([
      ff.exec(args),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error(`ffmpeg ${label} tardó más de ${timeoutMs / 1000} s`)),
        timeoutMs,
      )),
    ]);
  }

  const segFiles = [];
  for (let i = 0; i < segments.length; i++) {
    const [start, end] = segments[i];
    const name = `seg_${i}.opus`;
    // Intento 1: -c copy (rápido, lossless, pero puede dar error si el corte cae mal en Ogg).
    try {
      await execWithTimeout(
        ['-y', '-ss', start.toFixed(3), '-to', end.toFixed(3), '-i', 'in.opus', '-c', 'copy', name],
        `copy seg ${i}`,
      );
    } catch (err1) {
      console.warn(`[audio-editor] -c copy falló para seg ${i}: ${err1.message}; reintento con re-encoding`);
      // Intento 2: re-encode con libopus — más lento pero siempre produce output válido.
      await execWithTimeout(
        ['-y', '-ss', start.toFixed(3), '-to', end.toFixed(3), '-i', 'in.opus', '-c:a', 'libopus', '-b:a', '128k', name],
        `re-encode seg ${i}`,
        180000,  // re-encoding de un segmento largo puede tardar más
      );
    }
    segFiles.push(name);
  }

  let outName;
  if (segFiles.length === 1) {
    outName = segFiles[0];
  } else {
    const list = segFiles.map((n) => `file '${n}'`).join('\n') + '\n';
    await ff.writeFile('list.txt', new TextEncoder().encode(list));
    outName = 'out.opus';
    try {
      await execWithTimeout(
        ['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', outName],
        'concat copy',
      );
    } catch (err) {
      console.warn(`[audio-editor] concat -c copy falló: ${err.message}; reintento con re-encoding`);
      await execWithTimeout(
        ['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c:a', 'libopus', '-b:a', '128k', outName],
        'concat re-encode',
        180000,
      );
    }
  }

  const data = await ff.readFile(outName);
  console.log(`[audio-editor] trimOpus OK: output=${data instanceof Uint8Array ? data.length : data.byteLength} bytes`);
  for (const n of segFiles) try { await ff.deleteFile(n); } catch { /* ignora */ }
  try { await ff.deleteFile('in.opus'); } catch { /* ignora */ }
  if (outName === 'out.opus') try { await ff.deleteFile('list.txt'); try { await ff.deleteFile(outName); } catch { /* */ } } catch { /* */ }
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

// ----------------------------------------------------------------------------
// UI
// ----------------------------------------------------------------------------

function iconSvg(path, { size = 20 } = {}) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', path);
  svg.appendChild(p);
  return svg;
}

// Paths de iconos (Material Symbols simplificados).
const ICON_PLAY = 'M8 5v14l11-7z';
const ICON_PAUSE = 'M6 5h4v14H6zM14 5h4v14h-4z';
const ICON_CLOSE = 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z';
const ICON_PLUS = 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6z';
const ICON_CHECK = 'M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z';
const ICON_TRASH = 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14z';
const ICON_ZOOM_IN = 'M15.5 14h-.79l-.28-.27A6.471 6.471 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19zM9.5 14C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14zM12 10h-2v2H9v-2H7V9h2V7h1v2h2z';
const ICON_ZOOM_OUT = 'M15.5 14h-.79l-.28-.27A6.471 6.471 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19zM9.5 14C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14zM7 9h5v1H7z';
const ICON_FIT = 'M9 11H7v2h2v2H7v-1H5v3h4v2H5a2 2 0 01-2-2v-3h2v-1H3V9h2V8H3V5a2 2 0 012-2h4v2H5v3h2V8h2zM15 3h4a2 2 0 012 2v3h-2V5h-4zM19 11h2v3a2 2 0 01-2 2h-4v-2h4z';
const ICON_PREVIEW = 'M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17a5 5 0 110-10 5 5 0 010 10zm0-8a3 3 0 100 6 3 3 0 000-6z';

/** Abre el modal del editor. song es la canción normalizada (con id, title, audio). */
export async function openAudioEditor(song, { onReplaced } = {}) {
  if (!song?.id || !song?.audio) {
    toast('No se puede recortar: falta la canción o su audio.');
    return;
  }
  const auth = readStoredAuth();
  if (!auth) {
    toast('Para recortar necesitas provisionar la contraseña del catálogo primero (#auth=...).');
    return;
  }
  const actor = readStoredActor();

  const audioUrl = song.audio.startsWith('http') || song.audio.startsWith('/') ? song.audio : `/${song.audio}`;

  // ---- Construcción del modal ----
  const dialog = el('dialog', { class: 'dialog audio-editor', 'aria-label': `Recortar audio de ${song.title}`, 'data-testid': 'audio-editor' });

  const closeBtn = el('button', {
    type: 'button',
    class: 'ae-icon-btn',
    'aria-label': 'Cerrar',
    'data-testid': 'ae-close',
    on: { click: () => dialog.close() },
  }, iconSvg(ICON_CLOSE, { size: 20 }));

  const titleHost = el('div', { class: 'ae-title-wrap' },
    el('p', { class: 'ae-eyebrow' }, 'Recortar audio'),
    el('h2', { class: 'ae-title' }, song.title),
  );
  const header = el('header', { class: 'ae-header' }, titleHost, closeBtn);

  // Línea de ayuda (se completa cuando la onda está lista).
  const infoLine = el('p', { class: 'ae-info', 'data-testid': 'ae-info' }, 'Cargando onda…');

  // Timeline encima + waveform (WaveSurfer pinta su timeline dentro del dialog).
  const timelineHost = el('div', { class: 'ae-timeline', 'data-testid': 'ae-timeline' });
  const waveformHost = el('div', { class: 'ae-waveform', 'data-testid': 'ae-waveform' });
  const waveformWrap = el('div', { class: 'ae-waveform-wrap' }, timelineHost, waveformHost);

  // Lector de tiempo: 1:23 / 4:56 — grande, tabular-nums.
  const timeNow = el('span', { class: 'ae-time-now', 'data-testid': 'ae-time-now' }, '0:00');
  const timeTotal = el('span', { class: 'ae-time-total', 'data-testid': 'ae-time-total' }, '0:00');
  const timeDisplay = el('div', { class: 'ae-time' }, timeNow, el('span', { class: 'ae-time-sep' }, '/'), timeTotal);

  // Botón play principal (grande, redondo, estilo Spotify).
  const playBtn = el('button', {
    type: 'button',
    class: 'ae-play-btn',
    'data-testid': 'ae-play',
    'aria-label': 'Reproducir',
  }, iconSvg(ICON_PLAY, { size: 22 }));

  // Zoom.
  const zoomOutBtn = el('button', { type: 'button', class: 'ae-icon-btn ae-icon-btn-sm', 'data-testid': 'ae-zoom-out', 'aria-label': 'Reducir zoom' }, iconSvg(ICON_ZOOM_OUT, { size: 18 }));
  const zoomInBtn = el('button', { type: 'button', class: 'ae-icon-btn ae-icon-btn-sm', 'data-testid': 'ae-zoom-in', 'aria-label': 'Aumentar zoom' }, iconSvg(ICON_ZOOM_IN, { size: 18 }));
  const zoomFitBtn = el('button', { type: 'button', class: 'ae-icon-btn ae-icon-btn-sm', 'data-testid': 'ae-zoom-fit', 'aria-label': 'Ajustar a la ventana' }, iconSvg(ICON_FIT, { size: 18 }));
  const zoomGroup = el('div', { class: 'ae-zoom-group', role: 'group', 'aria-label': 'Zoom' }, zoomOutBtn, zoomFitBtn, zoomInBtn);

  // Vista previa del resultado (saltando regiones rojas).
  const previewBtn = el('button', { type: 'button', class: 'ae-btn ae-btn-ghost ae-btn-icon', 'data-testid': 'ae-preview', 'aria-label': 'Previsualizar resultado' },
    iconSvg(ICON_PREVIEW, { size: 18 }),
    el('span', { class: 'ae-btn-label' }, 'Vista previa'),
  );

  // Contador de duración: original → nuevo.
  const origValue = el('span', { class: 'ae-duration-value', 'data-testid': 'ae-duration-orig' }, '0:00');
  const newValue = el('span', { class: 'ae-duration-value ae-duration-new', 'data-testid': 'ae-duration-new' }, '0:00');
  const durationBox = el('div', { class: 'ae-duration' },
    el('span', { class: 'ae-duration-label' }, 'Duración'),
    el('span', { class: 'ae-duration-row' },
      origValue,
      el('span', { class: 'ae-arrow' }, '→'),
      newValue,
    ),
  );

  const transportLeft = el('div', { class: 'ae-transport-left' }, playBtn, timeDisplay);
  const transportRight = el('div', { class: 'ae-transport-right' }, zoomGroup, previewBtn, durationBox);
  const transport = el('div', { class: 'ae-transport' }, transportLeft, transportRight);

  // Botón añadir región.
  const addBtn = el('button', { type: 'button', class: 'ae-btn ae-btn-primary-outline ae-btn-icon', 'data-testid': 'ae-add-region' },
    iconSvg(ICON_PLUS, { size: 18 }),
    el('span', { class: 'ae-btn-label' }, 'Marcar trozo a borrar'),
  );
  const addBar = el('div', { class: 'ae-add-bar' }, addBtn);

  const regionsHint = el('p', { class: 'ae-hint' }, 'Los trozos marcados en rojo se quitarán de la canción. Arrastra los bordes o escribe el inicio y el final.');
  const regionsListEl = el('ul', { class: 'ae-regions-list', 'data-testid': 'ae-regions-list' });
  const regionsEmpty = el('li', { class: 'ae-regions-empty' }, 'Todavía no has marcado ningún trozo.');
  regionsListEl.appendChild(regionsEmpty);

  const progressBar = el('div', { class: 'ae-progress', hidden: '' },
    el('div', { class: 'ae-progress-bar', 'data-testid': 'ae-progress-bar', style: 'width:0%' }),
  );
  const status = el('p', { class: 'ae-status', 'aria-live': 'polite', 'data-testid': 'ae-status' }, '');

  const cancelBtn = el('button', { type: 'button', class: 'ae-btn ae-btn-ghost', 'data-testid': 'ae-cancel', on: { click: () => dialog.close() } }, 'Cancelar');
  const saveBtn = el('button', { type: 'button', class: 'ae-btn ae-btn-primary', 'data-testid': 'ae-save' },
    iconSvg(ICON_CHECK, { size: 20 }),
    el('span', {}, 'Guardar cambios'),
  );
  const actions = el('footer', { class: 'ae-actions' }, cancelBtn, saveBtn);

  dialog.append(
    header,
    infoLine,
    waveformWrap,
    transport,
    addBar,
    regionsHint,
    regionsListEl,
    progressBar,
    status,
    actions,
  );
  document.body.appendChild(dialog);
  dialog.showModal();

  // ---- Estado dinámico ----
  let wavesurfer = null;
  let regionsPlugin = null;
  let totalDuration = 0;
  let audioBuffer = null;
  const regionState = new Map();

  // Preview saltos: el loop checa currentTime contra regiones ordenadas y salta a su final.
  let previewActive = false;
  function sortedRemoveRanges() {
    return Array.from(regionState.values())
      .map(({ start, end }) => [start, end])
      .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
      .sort((a, b) => a[0] - b[0]);
  }
  function maybeSkipDeletedRegion() {
    if (!previewActive || !wavesurfer) return;
    const t = wavesurfer.getCurrentTime();
    for (const [a, b] of sortedRemoveRanges()) {
      if (t >= a && t < b) {
        try { wavesurfer.setTime(Math.min(totalDuration, b)); } catch { /* ignora */ }
        return;
      }
    }
  }

  function setPlayButton(playing) {
    playBtn.replaceChildren(iconSvg(playing ? ICON_PAUSE : ICON_PLAY, { size: 22 }));
    playBtn.setAttribute('aria-label', playing ? 'Pausar' : 'Reproducir');
  }

  function updatePreviewLabel() {
    const label = previewBtn.querySelector('.ae-btn-label');
    if (label) label.textContent = previewActive ? 'Vista previa: ON' : 'Vista previa';
    previewBtn.classList.toggle('ae-btn-ghost-active', previewActive);
    previewBtn.setAttribute('aria-pressed', previewActive ? 'true' : 'false');
  }

  function paintMeta() {
    const regs = Array.from(regionState.values());
    const kept = computeTrimmedDuration(totalDuration, regs);
    origValue.textContent = fmtTime(totalDuration);
    newValue.textContent = fmtTime(kept);
    newValue.classList.toggle('ae-duration-dim', kept === totalDuration);
    timeTotal.textContent = fmtTime(totalDuration);

    regionsListEl.replaceChildren();
    if (regs.length === 0) {
      regionsListEl.appendChild(regionsEmpty);
      return;
    }
    regs
      .slice()
      .sort((a, b) => a.start - b.start)
      .forEach((r, i) => {
        // Inputs numéricos editables (con blur revalidating).
        const startInput = el('input', {
          type: 'text',
          class: 'ae-region-input',
          value: fmtTimePrecise(r.start),
          'aria-label': `Inicio del trozo ${i + 1}`,
          'data-testid': `ae-region-start-${i}`,
        });
        const endInput = el('input', {
          type: 'text',
          class: 'ae-region-input',
          value: fmtTimePrecise(r.end),
          'aria-label': `Final del trozo ${i + 1}`,
          'data-testid': `ae-region-end-${i}`,
        });
        function commitInputs() {
          const newStart = parseTime(startInput.value);
          const newEnd = parseTime(endInput.value);
          if (newStart == null || newEnd == null) {
            startInput.value = fmtTimePrecise(r.start);
            endInput.value = fmtTimePrecise(r.end);
            return;
          }
          const clampedStart = Math.max(0, Math.min(totalDuration, newStart));
          const clampedEnd = Math.max(clampedStart + 0.1, Math.min(totalDuration, newEnd));
          try { r.region.setOptions({ start: clampedStart, end: clampedEnd }); } catch { /* ignora */ }
          r.start = clampedStart;
          r.end = clampedEnd;
          paintMeta();
        }
        startInput.addEventListener('blur', commitInputs);
        endInput.addEventListener('blur', commitInputs);
        startInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); commitInputs(); } });
        endInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); commitInputs(); } });

        const remove = el('button', {
          type: 'button',
          class: 'ae-region-remove',
          'aria-label': `Quitar trozo ${i + 1}`,
          'data-testid': 'ae-region-remove',
          on: { click: () => {
            try { r.region.remove(); } catch { /* ya removida */ }
            regionState.delete(r.region);
            paintMeta();
          } },
        }, iconSvg(ICON_TRASH, { size: 16 }));

        const li = el('li', { class: 'ae-region' },
          el('span', { class: 'ae-region-badge' }, String(i + 1)),
          el('span', { class: 'ae-region-range' },
            startInput,
            el('span', { class: 'ae-region-sep' }, '→'),
            endInput,
          ),
          el('span', { class: 'ae-region-length' }, `${fmtTime(r.end - r.start)}`),
          remove,
        );
        regionsListEl.appendChild(li);
      });
  }

  function setProgress(ratio) {
    const pct = Math.max(0, Math.min(100, Math.round((Number.isFinite(ratio) ? ratio : 0) * 100)));
    progressBar.hidden = false;
    progressBar.querySelector('.ae-progress-bar').style.setProperty('width', `${pct}%`);
  }

  function hideProgress() {
    progressBar.hidden = true;
    progressBar.querySelector('.ae-progress-bar').style.setProperty('width', '0%');
  }

  try {
    // Carga el audio original PRIMERO como buffer: necesario para ffmpeg-wasm y para pintar la onda offline.
    const resp = await api.fetch(audioUrl);
    if (!resp.ok) throw new Error(`No se puede descargar el audio (código ${resp.status}).`);
    audioBuffer = await resp.arrayBuffer();
    const blob = new Blob([audioBuffer], { type: 'audio/ogg' });
    const blobUrl = URL.createObjectURL(blob);

    const [{ default: WaveSurfer }, { default: RegionsPlugin }, { default: TimelinePlugin }] = await Promise.all([
      import(/* @vite-ignore */ WAVESURFER_URL),
      import(/* @vite-ignore */ WAVESURFER_REGIONS_URL),
      import(/* @vite-ignore */ WAVESURFER_TIMELINE_URL),
    ]);
    regionsPlugin = RegionsPlugin.create();
    const timelinePlugin = TimelinePlugin.create({
      container: timelineHost,
      height: 18,
      timeInterval: 10,
      primaryLabelInterval: 30,
      style: 'font-size:10px;color:var(--text-2);',
    });
    wavesurfer = WaveSurfer.create({
      container: waveformHost,
      waveColor: 'rgba(179, 179, 179, 0.75)',
      progressColor: 'var(--accent)',
      cursorColor: '#ffffff',
      cursorWidth: 2,
      barWidth: 2,
      barGap: 1.5,
      barRadius: 1,
      height: 160,
      url: blobUrl,
      minPxPerSec: 20,
      plugins: [regionsPlugin, timelinePlugin],
    });

    wavesurfer.on('ready', () => {
      totalDuration = wavesurfer.getDuration();
      infoLine.textContent = 'Marca los trozos que quieres quitar y pulsa «Guardar cambios». La «Vista previa» reproduce cómo quedará.';
      paintMeta();
    });
    wavesurfer.on('error', (err) => {
      status.textContent = `Error en la onda: ${err?.message ?? err}`;
    });
    wavesurfer.on('play', () => setPlayButton(true));
    wavesurfer.on('pause', () => setPlayButton(false));
    wavesurfer.on('finish', () => setPlayButton(false));
    wavesurfer.on('audioprocess', (seconds) => {
      timeNow.textContent = fmtTime(seconds);
      maybeSkipDeletedRegion();
    });
    wavesurfer.on('seeking', (seconds) => {
      timeNow.textContent = fmtTime(seconds);
    });
    wavesurfer.on('interaction', (seconds) => {
      timeNow.textContent = fmtTime(seconds);
    });

    regionsPlugin.on('region-created', (region) => {
      region.setOptions({ color: 'rgba(233, 20, 41, 0.35)' });
      regionState.set(region, { region, start: region.start, end: region.end });
      paintMeta();
    });
    regionsPlugin.on('region-updated', (region) => {
      const r = regionState.get(region);
      if (r) { r.start = region.start; r.end = region.end; paintMeta(); }
    });
    regionsPlugin.on('region-removed', (region) => {
      regionState.delete(region);
      paintMeta();
    });

    playBtn.addEventListener('click', () => {
      try { wavesurfer.playPause(); } catch { /* ignora */ }
    });
    addBtn.addEventListener('click', () => {
      const cur = wavesurfer.getCurrentTime();
      const start = Math.max(0, cur);
      const end = Math.min(totalDuration, start + 2);
      regionsPlugin.addRegion({ start, end, drag: true, resize: true, color: 'rgba(233, 20, 41, 0.35)' });
    });
    zoomInBtn.addEventListener('click', () => {
      try { wavesurfer.zoom(Math.min(400, (wavesurfer.options.minPxPerSec ?? 20) * 1.5)); wavesurfer.options.minPxPerSec = Math.min(400, (wavesurfer.options.minPxPerSec ?? 20) * 1.5); } catch { /* ignora */ }
    });
    zoomOutBtn.addEventListener('click', () => {
      try { const z = Math.max(10, (wavesurfer.options.minPxPerSec ?? 20) / 1.5); wavesurfer.zoom(z); wavesurfer.options.minPxPerSec = z; } catch { /* ignora */ }
    });
    zoomFitBtn.addEventListener('click', () => {
      try {
        const w = waveformHost.clientWidth || 600;
        const fit = Math.max(10, Math.floor(w / Math.max(1, totalDuration)));
        wavesurfer.zoom(fit); wavesurfer.options.minPxPerSec = fit;
      } catch { /* ignora */ }
    });
    previewBtn.addEventListener('click', () => {
      previewActive = !previewActive;
      updatePreviewLabel();
      if (previewActive) maybeSkipDeletedRegion();
    });

    saveBtn.addEventListener('click', async () => {
      console.log('[audio-editor] Guardar cambios pulsado, regiones:', regionState.size);
      if (regionState.size === 0) {
        status.textContent = 'No has marcado ningún trozo a borrar. Nada que guardar.';
        return;
      }
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      playBtn.disabled = true;
      addBtn.disabled = true;
      previewBtn.disabled = true;
      status.textContent = 'Recortando con ffmpeg…';
      setProgress(0);
      try {
        const segments = keepSegments(totalDuration, Array.from(regionState.values()));
        if (segments.length === 0) {
          status.textContent = 'No queda nada después del recorte.';
          saveBtn.disabled = false;
          cancelBtn.disabled = false;
          playBtn.disabled = false;
          addBtn.disabled = false;
          previewBtn.disabled = false;
          hideProgress();
          return;
        }
        const outBytes = await trimOpus(audioBuffer, segments, (ratio) => setProgress(ratio * 0.8));
        setProgress(0.85);
        status.textContent = `Subiendo ${(outBytes.length / 1024).toFixed(1)} KB al servidor…`;
        const form = new FormData();
        form.append('audio', new Blob([outBytes], { type: 'audio/ogg' }), `${song.id}.opus`);
        const headers = buildHeaders({}, { password: auth, actor });
        const upload = await api.fetch(`/api/song/${encodeURIComponent(song.id)}/replace_audio`, {
          method: 'POST',
          body: form,
          headers,
        });
        const data = await upload.json().catch(() => ({}));
        if (!upload.ok) throw new Error(data?.error ?? `HTTP ${upload.status}`);
        setProgress(1);
        status.textContent = `Hecho. Nueva duración: ${fmtTime(data.duration_s)}.`;
        toast('Canción recortada ✓');
        if (typeof onReplaced === 'function') onReplaced(data);
        setTimeout(() => dialog.close(), 900);
      } catch (error) {
        status.textContent = `Error: ${error?.message ?? error}`;
        saveBtn.disabled = false;
        cancelBtn.disabled = false;
        playBtn.disabled = false;
        addBtn.disabled = false;
        previewBtn.disabled = false;
        hideProgress();
      }
    });
  } catch (error) {
    infoLine.textContent = `No se ha podido abrir el editor: ${error?.message ?? error}`;
  }

  updatePreviewLabel();

  dialog.addEventListener('close', () => {
    try { wavesurfer?.destroy(); } catch { /* */ }
    try { dialog.remove(); } catch { /* */ }
  });
}
