// Lo que las cartas (ADR-0062) no pueden dibujar solas: su sonido, los dibujos de la web en WebP para la app y la imagen de la
// notificación.
//
//   node scripts/web/generar_carta.mjs      (necesita ffmpeg, Chrome y `npm ci` en tests/web-e2e)
//
// Escribe frontend/web/carta/carta.mp3 y aviso.jpg, y mobile/assets/carta/. Los dibujos se cambian en frontend/web/carta/*.svg. Todo es propio: del
// juego que lo inspira no hay ni un dibujo ni un sonido.

import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from '../../tests/web-e2e/helpers/navegador.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WEB = path.join(ROOT, 'frontend/web/carta');
const APP = path.join(ROOT, 'mobile/assets/carta');
const RATE = 44100;

/** Los tiempos son los de la animación (css/app.css, .letter-opening; en la app, LetterPage). */
function sound() {
  const out = new Float64Array(Math.round(RATE * 3.6));
  let seed = 7;
  const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 1073741823.5 - 1; };
  const add = (at, seconds, wave) => {
    const from = Math.round(at * RATE);
    for (let i = 0; i < seconds * RATE && from + i < out.length; i += 1) out[from + i] += wave(i / RATE);
  };
  /** Un tono que va de una frecuencia a otra. */
  const slide = (at, seconds, f0, f1, volume, decay) => {
    let phase = 0;
    add(at, seconds, (t) => {
      phase += (2 * Math.PI * (f0 * (f1 / f0) ** (t / seconds))) / RATE;
      return Math.sin(phase) * volume * Math.min(1, t / 0.004) * Math.exp(-t / decay) * Math.min(1, (seconds - t) / 0.01);
    });
  };
  /** Papel: ruido agudo a rachas. */
  const paper = (at, seconds, volume) => {
    let last = 0;
    let gust = 0;
    add(at, seconds, (t) => {
      if (noise() > 0.9965) gust = 0.5 + 0.5 * Math.abs(noise());
      gust *= 0.9985;
      const white = noise();
      const sharp = white - last;
      last = white;
      return sharp * volume * gust * Math.sin((Math.PI * t) / seconds);
    });
  };
  /** Una lámina de madera, como las de una marimba. */
  const bar = (at, frequency, volume) => add(at, 1.4, (t) => volume * Math.min(1, t / 0.002) * (
    Math.sin(2 * Math.PI * frequency * t) * Math.exp(-t / 0.32)
    + 0.32 * Math.sin(2 * Math.PI * frequency * 3.93 * t) * Math.exp(-t / 0.06)
    + 0.1 * Math.sin(2 * Math.PI * frequency * 9.6 * t) * Math.exp(-t / 0.02)));

  slide(0, 0.16, 250, 110, 0.7, 0.05); // el buzón
  slide(0.12, 0.42, 420, 1150, 0.14, 0.5); // el sobre sale volando
  slide(0.95, 0.07, 620, 1500, 0.45, 0.04); // salta el sello
  paper(1.02, 0.5, 0.3); // la solapa
  paper(1.42, 0.62, 0.24); // la carta
  [[2.1, 784], [2.185, 1046.5], [2.27, 1318.5], [2.355, 1568], [2.53, 2093]].forEach(([at, frequency]) => bar(at, frequency, 0.3));

  const peak = out.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
  const pcm = Buffer.alloc(out.length * 2);
  out.forEach((value, i) => pcm.writeInt16LE(Math.round((value / peak) * 0.8 * 32767), i * 2));
  return pcm;
}

const raw = path.join(tmpdir(), `carta-${process.pid}.pcm`);
await mkdir(APP, { recursive: true });
await writeFile(raw, sound());
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', raw, '-b:a', '64k', '-map_metadata', '-1', path.join(WEB, 'carta.mp3')]);
await rm(raw);
await copyFile(path.join(WEB, 'carta.mp3'), path.join(APP, 'carta.mp3'));

// Al triple de como se ven, para que salgan nítidos en cualquier teléfono. La isla, menos: es grande y de colores lisos.
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  for (const [name, width, height, scale] of [['buzon', 224, 266, 3], ['regalo', 112, 112, 3], ['cenefa', 160, 64, 3], ['escena', 600, 800, 2]]) {
    await page.setViewport({ width, height, deviceScaleFactor: scale });
    const svg = await readFile(path.join(WEB, `${name}.svg`));
    await page.setContent(`<body style="margin:0"><img style="display:block;width:${width}px;height:${height}px" src="data:image/svg+xml;base64,${svg.toString('base64')}">`);
    await page.waitForFunction(() => document.images[0].complete);
    await page.screenshot({ path: path.join(APP, `${name}.webp`), type: 'webp', quality: 92, omitBackground: true });
  }
  // La de la notificación (worker/src/fcm.js, sendNotice). Plegada solo se ve el centro: ahí va el buzón, con su carta asomando.
  const drawing = async (name) => `data:image/svg+xml;base64,${(await readFile(path.join(WEB, `${name}.svg`))).toString('base64')}`;
  await page.setViewport({ width: 1024, height: 512, deviceScaleFactor: 1 });
  await page.setContent(`<body style="margin:0;height:512px;background:url(${await drawing('escena')}) 50% 82% / auto 800px repeat-x">
    <div style="position:absolute;left:356px;top:62px;width:312px;height:370px">
      <img style="display:block;width:100%;height:100%" src="${await drawing('buzon')}">
      <div style="position:absolute;left:30%;top:6%;width:40%;height:28.5%;overflow:hidden">
        <svg viewBox="0 0 120 80" style="position:absolute;left:8%;bottom:-26%;width:84%;transform:rotate(-5deg)">
          <rect width="120" height="80" rx="5" fill="#fff2d6"/><path d="M0 0h120L60 51z" fill="#f3d49f"/><circle cx="60" cy="48" r="11.5" fill="#ff7f8e"/>
          <path d="M60 54c-12-8-5-16 0-9.500c5-6.500 12 1.500 0 9.500" fill="#fff"/>
        </svg>
      </div>
    </div>`);
  await page.waitForFunction(() => document.images[0].complete);
  await page.screenshot({ path: path.join(WEB, 'aviso.jpg'), type: 'jpeg', quality: 88 });
} finally {
  await browser.close();
}
