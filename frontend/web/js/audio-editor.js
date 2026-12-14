// Recortador de audio (ADR-0053): editor cliente-side con WaveSurfer.js + ffmpeg-wasm. Abre un modal con la onda
// completa de la canción, deja marcar una o varias "regiones a borrar" (principio, medio, final), hace el corte
// localmente con ffmpeg-wasm (`-c copy`, LOSSLESS a nivel de página Opus) y sube el resultado a
// POST /api/song/<id>/replace_audio del Worker, que sobreescribe R2 y actualiza el catálogo.
//
// Carga perezosa (lazy): WaveSurfer y ffmpeg-wasm se descargan solo al abrir el editor (son ~1 MB + ~10 MB)
// desde unpkg (admitido por script-src de la CSP).
//
// Autorización: usa el X-Auth que ya guarda la sesión principal (js/auth.js). El usuario no teclea nada nuevo.
//
// Nota (2026-12-14): esta revisión arregla 2 bugs que impedían el funcionamiento en producción.
//   1) `el()` usaba `className` y `onclick:` como atributos sueltos: eso termina en setAttribute, que la CSP
//      bloquea como "inline event handler" y el Spotify-style no mapea `className`→`class`. Ahora usamos
//      `class` y el canal `on: { click: ... }`.
//   2) WaveSurfer hace fetch() a una Blob URL para cargar el audio; `connect-src` de _headers no incluía
//      `blob:`. Se añadió en el mismo commit; sin él WaveSurfer lanzaba "Failed to fetch".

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
const FFMPEG_URL = 'https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/esm/index.js';
const FFMPEG_UTIL_URL = 'https://unpkg.com/@ffmpeg/util@0.12.2/dist/esm/index.js';
const FFMPEG_CORE_URL = 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.js';
const FFMPEG_WASM_URL = 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.wasm';

let ffmpegInstance = null;

function fmtTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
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
  if (ffmpegInstance) {
    if (onProgress) ffmpegInstance.ff.on('progress', ({ progress }) => onProgress(progress));
    return ffmpegInstance;
  }
  const [{ FFmpeg }, util] = await Promise.all([
    import(/* @vite-ignore */ FFMPEG_URL),
    import(/* @vite-ignore */ FFMPEG_UTIL_URL),
  ]);
  const ff = new FFmpeg();
  if (onProgress) ff.on('progress', ({ progress }) => onProgress(progress));
  await ff.load({
    coreURL: await util.toBlobURL(FFMPEG_CORE_URL, 'text/javascript'),
    wasmURL: await util.toBlobURL(FFMPEG_WASM_URL, 'application/wasm'),
  });
  ffmpegInstance = { ff, util };
  return ffmpegInstance;
}

/** Recorta un ArrayBuffer .opus dejando solo los `segments` indicados. `-c copy` = lossless (~20 ms granularidad). */
export async function trimOpus(inputBuffer, segments, onProgress) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error('No queda nada que guardar: todos los trozos están marcados para borrar.');
  }
  const { ff } = await loadFfmpeg(onProgress);
  const input = new Uint8Array(inputBuffer);
  await ff.writeFile('in.opus', input);
  const segFiles = [];
  for (let i = 0; i < segments.length; i++) {
    const [start, end] = segments[i];
    const name = `seg_${i}.opus`;
    await ff.exec(['-y', '-ss', start.toFixed(3), '-to', end.toFixed(3), '-i', 'in.opus', '-c', 'copy', name]);
    segFiles.push(name);
  }
  let outName;
  if (segFiles.length === 1) {
    outName = segFiles[0];
  } else {
    const list = segFiles.map((n) => `file '${n}'`).join('\n') + '\n';
    await ff.writeFile('list.txt', new TextEncoder().encode(list));
    outName = 'out.opus';
    await ff.exec(['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', outName]);
  }
  const data = await ff.readFile(outName);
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

  const infoLine = el('p', { class: 'ae-info', 'data-testid': 'ae-info' }, 'Cargando onda…');
  const waveformHost = el('div', { class: 'ae-waveform', 'data-testid': 'ae-waveform' });

  // Contador de duración estilizado: original → nuevo.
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

  const playBtn = el('button', { type: 'button', class: 'ae-btn ae-btn-icon', 'data-testid': 'ae-play', 'aria-label': 'Reproducir' },
    iconSvg(ICON_PLAY, { size: 20 }),
    el('span', { class: 'ae-btn-label' }, 'Reproducir'),
  );
  const addBtn = el('button', { type: 'button', class: 'ae-btn ae-btn-icon', 'data-testid': 'ae-add-region' },
    iconSvg(ICON_PLUS, { size: 20 }),
    el('span', { class: 'ae-btn-label' }, 'Marcar trozo a borrar'),
  );

  const toolbar = el('div', { class: 'ae-toolbar' }, playBtn, addBtn, durationBox);

  const regionsHint = el('p', { class: 'ae-hint' }, 'Los trozos marcados en rojo se quitarán de la canción.');
  const regionsListEl = el('ul', { class: 'ae-regions-list', 'data-testid': 'ae-regions-list' });
  const regionsEmpty = el('li', { class: 'ae-regions-empty' }, 'No hay trozos marcados todavía.');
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
    waveformHost,
    toolbar,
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

  function setPlayButton(playing) {
    playBtn.replaceChildren(
      iconSvg(playing ? ICON_PAUSE : ICON_PLAY, { size: 20 }),
      el('span', { class: 'ae-btn-label' }, playing ? 'Pausar' : 'Reproducir'),
    );
    playBtn.setAttribute('aria-label', playing ? 'Pausar' : 'Reproducir');
  }

  function paintMeta() {
    const regs = Array.from(regionState.values());
    const kept = computeTrimmedDuration(totalDuration, regs);
    origValue.textContent = fmtTime(totalDuration);
    newValue.textContent = fmtTime(kept);
    newValue.classList.toggle('ae-duration-dim', kept === totalDuration);

    regionsListEl.replaceChildren();
    if (regs.length === 0) {
      regionsListEl.appendChild(regionsEmpty);
      return;
    }
    regs
      .slice()
      .sort((a, b) => a.start - b.start)
      .forEach((r, i) => {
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
          el('span', { class: 'ae-region-time' }, `${fmtTime(r.start)} – ${fmtTime(r.end)}`),
          el('span', { class: 'ae-region-length' }, `(${fmtTime(r.end - r.start)})`),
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

    const [{ default: WaveSurfer }, { default: RegionsPlugin }] = await Promise.all([
      import(/* @vite-ignore */ WAVESURFER_URL),
      import(/* @vite-ignore */ WAVESURFER_REGIONS_URL),
    ]);
    regionsPlugin = RegionsPlugin.create();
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
      plugins: [regionsPlugin],
    });

    wavesurfer.on('ready', () => {
      totalDuration = wavesurfer.getDuration();
      infoLine.textContent = 'Pulsa «Marcar trozo a borrar» en el punto donde quieres quitar un trozo. Puedes arrastrar sus bordes y crear varios.';
      paintMeta();
    });
    wavesurfer.on('error', (err) => {
      status.textContent = `Error en la onda: ${err?.message ?? err}`;
    });
    wavesurfer.on('play', () => setPlayButton(true));
    wavesurfer.on('pause', () => setPlayButton(false));
    wavesurfer.on('finish', () => setPlayButton(false));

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
    saveBtn.addEventListener('click', async () => {
      if (regionState.size === 0) {
        status.textContent = 'No has marcado ningún trozo a borrar. Nada que guardar.';
        return;
      }
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      playBtn.disabled = true;
      addBtn.disabled = true;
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
        hideProgress();
      }
    });
  } catch (error) {
    infoLine.textContent = `No se ha podido abrir el editor: ${error?.message ?? error}`;
  }

  dialog.addEventListener('close', () => {
    try { wavesurfer?.destroy(); } catch { /* */ }
    try { dialog.remove(); } catch { /* */ }
  });
}
