// Recortador de audio (ADR-0053): editor cliente-side con WaveSurfer.js + ffmpeg-wasm. Abre un modal con la onda
// completa de la canción, deja marcar una o varias "regiones a borrar" (principio, medio, final), hace el corte
// localmente con ffmpeg-wasm (`-c copy`, LOSSLESS a nivel de página Opus) y sube el resultado a
// POST /api/song/<id>/replace_audio del Worker, que sobreescribe R2 y actualiza el catálogo.
//
// Carga perezosa (lazy): WaveSurfer y ffmpeg-wasm se descargan solo al abrir el editor (son ~1 MB + ~10 MB) y
// desde cdnjs (lo admite la CSP: script-src 'self', pero se importan como módulos ESM de ESM-CDN para no
// contagiar al bundle; si cdnjs cambia, el ADR explica cómo mover a self-host).
//
// Autorización: usa el X-Auth que ya guarda la sesión principal (js/auth.js). El usuario no teclea nada nuevo.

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
  // Fusiona solapadas.
  const merged = [];
  for (const [a, b] of ranges) {
    if (merged.length === 0 || a > merged[merged.length - 1][1]) merged.push([a, b]);
    else merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], b);
  }
  // Complementario: lo que queda fuera de las rojas.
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

async function loadFfmpeg() {
  if (ffmpegInstance) return ffmpegInstance;
  const [{ FFmpeg }, util] = await Promise.all([
    import(/* @vite-ignore */ FFMPEG_URL),
    import(/* @vite-ignore */ FFMPEG_UTIL_URL),
  ]);
  const ff = new FFmpeg();
  await ff.load({
    coreURL: await util.toBlobURL(FFMPEG_CORE_URL, 'text/javascript'),
    wasmURL: await util.toBlobURL(FFMPEG_WASM_URL, 'application/wasm'),
  });
  ffmpegInstance = { ff, util };
  return ffmpegInstance;
}

/** Recorta un ArrayBuffer .opus dejando solo los `segments` indicados. `-c copy` = lossless (~20 ms granularidad). */
export async function trimOpus(inputBuffer, segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error('No queda nada que guardar: todos los trozos están marcados para borrar.');
  }
  const { ff, util } = await loadFfmpeg();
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
  // Limpieza para que la siguiente sesión no herede ficheros viejos.
  for (const n of segFiles) try { await ff.deleteFile(n); } catch { /* ignora */ }
  try { await ff.deleteFile('in.opus'); } catch { /* ignora */ }
  if (outName === 'out.opus') try { await ff.deleteFile('list.txt'); try { await ff.deleteFile(outName); } catch { /* */ } } catch { /* */ }
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

/** Abre el modal del editor. song es la canción normalizada (con id, title, audio). */
export async function openAudioEditor(song, { onReplaced } = {}) {
  if (!song?.id || !song?.audio) {
    toast('No se puede recortar: falta la canción o su audio.');
    return;
  }
  // Reusa el X-Auth que ya guardó la sesión principal (ADR-0052). Si no está, pide al usuario que vuelva al inicio
  // y pegue la contraseña: lo mismo que ocurre con las demás ediciones (editar título, mover a álbum, etc.).
  const auth = readStoredAuth();
  if (!auth) {
    toast('Para recortar necesitas provisionar la contraseña del catálogo primero (#auth=...).');
    return;
  }
  const actor = readStoredActor();

  const audioUrl = song.audio.startsWith('http') || song.audio.startsWith('/') ? song.audio : `/${song.audio}`;
  const dialog = el('dialog', { className: 'dialog audio-editor', 'aria-label': `Recortar audio de ${song.title}` });
  const header = el('div', { className: 'audio-editor-header' },
    el('h2', { className: 'dialog-title' }, `Recortar «${song.title}»`),
    el('button', { type: 'button', className: 'icon-btn', 'aria-label': 'Cerrar', onclick: () => dialog.close() }, '×'),
  );
  const info = el('div', { className: 'audio-editor-info' }, 'Cargando onda…');
  const waveformHost = el('div', { className: 'audio-editor-waveform', style: 'min-height:140px' });
  const controls = el('div', { className: 'audio-editor-controls' },
    el('button', { type: 'button', className: 'btn', id: 'ae-play' }, '▶ Reproducir'),
    el('button', { type: 'button', className: 'btn', id: 'ae-add-region' }, '+ Nueva región a borrar'),
    el('span', { className: 'audio-editor-meta', id: 'ae-meta' }, ''),
  );
  const regionsListEl = el('ul', { className: 'audio-editor-regions' });
  const actions = el('div', { className: 'audio-editor-actions' },
    el('button', { type: 'button', className: 'btn', id: 'ae-cancel' }, 'Cancelar'),
    el('button', { type: 'button', className: 'btn btn-primary', id: 'ae-save' }, 'Guardar cambios'),
  );
  const status = el('p', { className: 'audio-editor-status', 'aria-live': 'polite' }, '');
  dialog.append(header, info, waveformHost, controls, regionsListEl, actions, status);
  document.body.appendChild(dialog);
  dialog.showModal();

  let wavesurfer = null;
  let regionsPlugin = null;
  let totalDuration = 0;
  let audioBuffer = null;
  const regionState = new Map();

  function paintMeta() {
    const regs = Array.from(regionState.values());
    const kept = computeTrimmedDuration(totalDuration, regs);
    document.getElementById('ae-meta').textContent = `Original ${fmtTime(totalDuration)} → Nuevo ${fmtTime(kept)}`;
    regionsListEl.innerHTML = '';
    regs.forEach((r, i) => {
      const li = el('li', {},
        `#${i + 1}: ${fmtTime(r.start)} – ${fmtTime(r.end)} `,
        el('button', { type: 'button', className: 'linkish', onclick: () => {
          try { r.region.remove(); } catch { /* ya removida */ }
          regionState.delete(r.region);
          paintMeta();
        } }, 'Quitar'),
      );
      regionsListEl.appendChild(li);
    });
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
      waveColor: '#8ab',
      progressColor: '#5cf',
      cursorColor: '#fff',
      height: 140,
      url: blobUrl,
      plugins: [regionsPlugin],
    });
    wavesurfer.on('ready', () => {
      totalDuration = wavesurfer.getDuration();
      info.textContent = `Haz clic en «+ Nueva región a borrar» para marcar un trozo. Puedes arrastrar sus bordes.`;
      paintMeta();
    });
    wavesurfer.on('error', (err) => {
      status.textContent = `Error en la onda: ${err?.message ?? err}`;
    });
    regionsPlugin.on('region-created', (region) => {
      region.setOptions({ color: 'rgba(220, 60, 60, 0.35)' });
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

    document.getElementById('ae-play').addEventListener('click', () => wavesurfer.playPause());
    document.getElementById('ae-add-region').addEventListener('click', () => {
      const cur = wavesurfer.getCurrentTime();
      const start = Math.max(0, cur);
      const end = Math.min(totalDuration, start + 2);
      regionsPlugin.addRegion({ start, end, drag: true, resize: true, color: 'rgba(220, 60, 60, 0.35)' });
    });
    document.getElementById('ae-cancel').addEventListener('click', () => dialog.close());
    document.getElementById('ae-save').addEventListener('click', async () => {
      const saveBtn = document.getElementById('ae-save');
      saveBtn.disabled = true;
      status.textContent = 'Recortando con ffmpeg…';
      try {
        const segments = keepSegments(totalDuration, Array.from(regionState.values()));
        if (segments.length === 0) {
          status.textContent = 'No queda nada después del recorte.';
          saveBtn.disabled = false;
          return;
        }
        // Si no hay regiones, los segmentos conservados son [0, duration]: no tiene sentido guardar lo mismo.
        if (regionState.size === 0) {
          status.textContent = 'No has marcado ningún trozo a borrar. Nada que guardar.';
          saveBtn.disabled = false;
          return;
        }
        const outBytes = await trimOpus(audioBuffer, segments);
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
        status.textContent = `Hecho. Nueva duración: ${fmtTime(data.duration_s)}.`;
        toast('Canción recortada ✓');
        if (typeof onReplaced === 'function') onReplaced(data);
        setTimeout(() => dialog.close(), 800);
      } catch (error) {
        status.textContent = `Error: ${error?.message ?? error}`;
        saveBtn.disabled = false;
      }
    });
  } catch (error) {
    info.textContent = `No se ha podido abrir el editor: ${error?.message ?? error}`;
  }

  dialog.addEventListener('close', () => {
    try { wavesurfer?.destroy(); } catch { /* */ }
    try { dialog.remove(); } catch { /* */ }
  });
}
