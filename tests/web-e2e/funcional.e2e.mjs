// Pruebas funcionales de la interfaz sin usuarios (ADR-0015) con la distribución de Spotify: abre en Inicio sin pedir
// nada, reproduce, busca desde la barra superior, abre álbumes (con portadas publicadas), panel «Reproduciendo», crea y
// edita listas locales (nombre, descripción y foto), «Me gusta», cola, hojas de edición de canciones y álbumes
// (incidencias de GitHub), «Subir canciones» para todos (conversión real a Opus y envío por trozos a /api/subir, con la
// función simulada en el servidor de pruebas; ADR-0017; también desde archivos ZIP), canciones locales de antes (suenan y se borran), «Importar
// desde Internet Archive» y escucha sin conexión. Catálogo de prueba ficticio (helpers/catalogo-prueba.mjs).
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { crc32, deflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createTestCatalogOverrides } from "./helpers/catalogo-prueba.mjs";
import { clickTestid, isVisible, TEST_TIMEOUT_MS, textOf, waitHidden, waitVisible, wcagViolations } from "./helpers/elementos.mjs";
import {
  countLocalSongs,
  createMenu,
  createPlaylist,
  fillField,
  goSection,
  saveEdit,
  openApp,
  openCollection,
  openCollectionMenu,
  openRowMenu,
  openUpload,
  opusUnsupportedText,
  pickMenu,
  playRow,
  search,
  seedLocalSong,
  waitServiceWorker,
} from "./helpers/flujos.mjs";
import { capture, launchBrowser, VIEWPORTS, withPage } from "./helpers/navegador.mjs";
import { startStaticServer } from "./helpers/servidor.mjs";
import { buildZip } from "./helpers/zip.mjs";
import { handleLetterRoute } from "../../worker/src/letters.js";

let server;
let browser;

// Función /api/subir simulada: guarda cada trozo recibido y responde como la de Vercel (frontend/web/api/subir.js).
// Un nombre de archivo que contiene «falla» recibe el error de un archivo que no es Ogg Opus; uno con «una-vez», solo
// la primera vez (para «Reintentar»), y uno con «lenta» tarda en responder (para cerrar la hoja con la subida a medias).
const subidas = [];
const fallidasUnaVez = new Set();
async function fakeUploadFunction({ headers, body }) {
  const name = decodeURIComponent(headers["x-nombre-archivo"] ?? "");
  const index = Number(headers["x-parte"]);
  const total = Number(headers["x-partes"]);
  subidas.push({ name, id: headers["x-subida-id"], index, total, type: headers["content-type"], body });
  if (name.includes("lenta")) await new Promise((resolve) => setTimeout(resolve, 2500));
  if (name.includes("una-vez") && !fallidasUnaVez.has(name)) {
    fallidasUnaVez.add(name);
    return { status: 415, json: { ok: false, error: "El archivo no es Ogg Opus." } };
  }
  if (name.includes("falla")) return { status: 415, json: { ok: false, error: "El archivo no es Ogg Opus." } };
  const complete = index === total - 1;
  return {
    json: {
      ok: true, parte: index, partes: total, completa: complete, repetido: false,
      nombre: complete ? `${name.replace(/\.[^.]*$/, "")}.opus` : null,
      mensaje: complete ? "Subida al momento a la biblioteca." : `Trozo ${index + 1} de ${total} recibido.`,
    },
  };
}

// Función /api/editar simulada (frontend/web/api/editar.js): guarda lo que recibe la web, sin tocar GitHub. Cada
// petición de organizar recibe un número de incidencia; GET /api/editar?incidencia=N responde su estado (ADR-0027):
// 'abierta' salvo que la prueba ponga otro en estadosEdicion.
const ediciones = [];
const estadosEdicion = new Map();
const consultasEstado = [];
let ultimaIncidencia = 500;
async function fakeEditFunction({ method, headers, body, query }) {
  if (method === "GET") {
    const numero = Number(query.get("incidencia"));
    consultasEstado.push(numero);
    return { json: { ok: true, incidencia: numero, estado: estadosEdicion.get(numero) ?? "abierta" } };
  }
  const type = headers["content-type"] ?? "";
  if (type.startsWith("image/")) {
    ediciones.push({ kind: "portada", id: headers["x-portada-id"], type, bytes: body.length, jpeg: body[0] === 0xff && body[1] === 0xd8 });
    return { json: { ok: true, mensaje: "Guardado al momento en el catálogo." } };
  }
  ediciones.push({ kind: "organizar", ...JSON.parse(body.toString("utf8")) });
  ultimaIncidencia += 1;
  return { json: { ok: true, incidencia: ultimaIncidencia, mensaje: "Guardado al momento en el catálogo." } };
}
fakeEditFunction.acceptsGet = true;

// Una prueba puede añadir otra función al servidor mientras dura.
const funciones = new Map([["/api/subir", fakeUploadFunction], ["/api/editar", fakeEditFunction]]);

// El catálogo de prueba se puede cambiar durante una prueba: así se simula que el workflow publica una subida.
let catalogo;
let cancionesBase;

before(async () => {
  catalogo = createTestCatalogOverrides();
  cancionesBase = catalogo.get("/data/songs.json").body;
  // Búsqueda de YouTube simulada (ADR-0021): el servidor de pruebas ignora la query y siempre devuelve estos resultados.
  catalogo.set("/api/youtube/search", {
    type: "application/json; charset=utf-8",
    body: JSON.stringify({ items: [
      { id: "dQw4w9WgXcQ", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", title: "Tema de YouTube uno", artist: "Artista Uno", durationS: 213 },
      { id: "aaaaaaaaaaa", url: "https://www.youtube.com/watch?v=aaaaaaaaaaa", title: "Tema de YouTube dos", artist: "Artista Dos", durationS: 95 },
    ] }),
  });
  server = await startStaticServer({ overrides: catalogo, functions: funciones });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.close();
});

const prueba = (nombre, fn) => it(nombre, { timeout: TEST_TIMEOUT_MS }, fn);
const FOLDER_A = "#/album/F0000000000000001";
const FOLDER_B = "#/album/F0000000000000002";
const ALBUM_A_ID = "F0000000000000001";
const SONG_1 = "S0000000000000001";
const GREEN = "rgb(30, 215, 96)";

const audioState = (page) => page.evaluate(() => {
  const audio = document.getElementById("audio");
  return { paused: audio.paused, src: audio.src, volume: audio.volume, error: audio.error?.code ?? null };
});

const testSong = (n) => `Canción de prueba ${String(n).padStart(2, "0")}`;
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => testSong(from + i));

/**
 * Conversor de YouTube simulado dentro de la página: el trabajo está listo a la segunda consulta y el WAV (dos minutos) llega en
 * dos partes; la segunda, cuando la prueba llama a __conversor.soltar(). Con `error`, no acepta el vídeo.
 */
const simularConversor = (page, { error = null } = {}) => page.evaluateOnNewDocument((mensaje) => {
  const RATE = 8000;
  const [SEGUNDOS, PRINCIPIO] = [120, 30];
  const conversor = window.__conversor = { convert: 0, status: 0, soltar: null };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const wav = () => {
    const bytes = new Uint8Array(44 + SEGUNDOS * RATE);
    const view = new DataView(bytes.buffer);
    const text = (at, value) => bytes.set(new TextEncoder().encode(value), at);
    text(0, "RIFF"); view.setUint32(4, bytes.length - 8, true); text(8, "WAVEfmt ");
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, RATE, true); view.setUint32(28, RATE, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true);
    text(36, "data"); view.setUint32(40, SEGUNDOS * RATE, true);
    for (let i = 44; i < bytes.length; i += 1) bytes[i] = 128 + 40 * Math.sin((i - 44) * 2 * Math.PI * 440 / RATE);
    return bytes;
  };
  const original = window.fetch;
  window.fetch = async (input, init) => {
    const { pathname } = new URL(typeof input === "string" ? input : input.url, location.href);
    if (pathname === "/api/youtube/convert") {
      conversor.convert += 1;
      return mensaje ? json({ error: mensaje }, 422) : json({ jobId: "trabajo1" });
    }
    if (pathname === "/api/youtube/status") {
      conversor.status += 1;
      return json({ status: conversor.status > 1 ? "completed" : "downloading" });
    }
    if (pathname === "/api/youtube/download") {
      const bytes = wav();
      const corte = 44 + PRINCIPIO * RATE;
      const cuerpo = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, corte));
          conversor.soltar = () => {
            controller.enqueue(bytes.slice(corte));
            controller.close();
          };
        },
      });
      return new Response(cuerpo, { headers: { "Content-Type": "audio/wav", "Content-Length": String(bytes.length) } });
    }
    return original.call(window, input, init);
  };
}, error);

/** Espera a que suene esa canción: el título del reproductor y el audio en marcha. */
const waitPlaying = (page, title, testid = "player-title") => page.waitForFunction(
  (id, expected) => document.querySelector(`[data-testid="${id}"]`)?.textContent === expected && !document.getElementById("audio").paused,
  { timeout: 10000 }, testid, title,
);

/** Busca la canción n y espera a que sea el resultado principal: en el teléfono llega un poco después de escribir. */
async function searchSong(page, n) {
  await search(page, `cancion de prueba ${String(n).padStart(2, "0")}`);
  await page.waitForFunction((title) => document.querySelector('[data-testid="top-result"] .top-title')?.textContent === title, { timeout: 8000 }, testSong(n));
}

/** Lleva la canción casi al final y la deja terminar sola, como quien la escucha entera. */
async function letItEnd(page) {
  await page.waitForFunction(() => Number.isFinite(document.getElementById("audio").duration), { timeout: 10000 });
  await page.evaluate(() => {
    const audio = document.getElementById("audio");
    audio.currentTime = audio.duration - 0.3;
  });
}

/** Lo que dice la cola que viene después: de qué colección es y sus canciones, en orden. */
async function queueNext(page) {
  if (!(await isVisible(page, "now-panel", 200))) await clickTestid(page, "player-queue", "botón Cola");
  await waitVisible(page, "queue-next", { context: "canciones que siguen" });
  return page.$eval('[data-testid="queue-next"]', (list) => ({
    heading: list.previousElementSibling.textContent,
    titles: [...list.querySelectorAll(".add-title")].map((title) => title.textContent),
  }));
}

// PNG RGB de width × height: la mitad izquierda roja y la derecha azul (para la foto de una lista).
function pngImage(width, height) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8);
  header.writeUInt8(2, 9);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const start = y * (width * 3 + 1);
    for (let x = 0; x < width; x += 1) {
      const at = start + 1 + x * 3;
      if (x < width / 2) rows[at] = 220;
      else rows[at + 2] = 200;
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// WAV PCM de 16 bits, mono, 48 kHz: un tono de 440 Hz de la duración indicada.
function wavTone(seconds = 1) {
  const rate = 48000;
  const samples = Math.round(rate * seconds);
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) buffer.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12000), 44 + i * 2);
  return buffer;
}

describe("Arranque", () => {
  for (const [nombre, viewport] of [["teléfono", VIEWPORTS.telefono], ["escritorio", VIEWPORTS.escritorio]]) {
    prueba(`Abre en Inicio con la música, sin pedir perfil, PIN ni modo (${nombre})`, () =>
      withPage(browser, viewport, async (page) => {
        await openApp(page, server.url);
        await waitVisible(page, "view-home", { context: "Inicio" });
        assert.equal(await page.$eval('[data-testid="home-title"]', (el) => el.textContent), "Inicio");
        assert.equal(await page.$("dialog[open]"), null, "Al abrir no debe aparecer ningún diálogo.");
        const texto = await page.evaluate(() => document.body.innerText.toLowerCase());
        for (const palabra of ["perfil", "pin", "cuidador", "paciente", "sesión", "carpeta"]) {
          assert.equal(new RegExp(`\\b${palabra}\\b`).test(texto), false, `La interfaz todavía muestra «${palabra}».`);
        }
        assert.ok(await isVisible(page, "quick-grid"), "Inicio debe mostrar los accesos rápidos.");
        assert.ok(await isVisible(page, "shelf-albums"), "Inicio debe mostrar el estante Álbumes.");
        assert.ok(await isVisible(page, "shelf-recent"), "Inicio debe mostrar el estante Añadidas recientemente.");
        assert.deepEqual(await page.$$eval('[data-testid^="home-chip-"]', (chips) => chips.map((chip) => [chip.textContent, chip.getAttribute("aria-pressed")])), [["Todo", "true"], ["Música", "false"]]);
        assert.equal(await page.evaluate(() => window.__e2ePlayCalls), 0, "Al abrir no debe sonar nada.");
        assert.equal(await page.evaluate(() => document.title), "Reminiscencia");
      }),
    );
  }

  prueba("El chip «Música» deja solo álbumes y canciones; pulsarlo otra vez vuelve a «Todo»", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await clickTestid(page, "home-chip-musica", "chip Música");
      await page.waitForFunction(() => document.querySelector('[data-testid="home-chip-musica"]')?.getAttribute("aria-pressed") === "true");
      const accesos = await page.$$eval('[data-testid="quick-tile"]', (tiles) => tiles.map((tile) => tile.dataset.context));
      assert.ok(accesos.length > 0 && accesos.every((id) => id.startsWith("album:")), accesos.join(", "));
      assert.equal(await page.$('[data-testid="shelf-playlists"]'), null);
      await clickTestid(page, "home-chip-musica", "chip Música otra vez");
      await page.waitForFunction(() => document.querySelector('[data-testid="home-chip-todo"]')?.getAttribute("aria-pressed") === "true");
    }),
  );
});

describe("Reproducir", () => {
  prueba("El botón verde de un álbum reproduce desde la primera canción y marca la fila en verde", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await openCollection(page, FOLDER_A);
      await clickTestid(page, "collection-play", "botón verde del álbum");
      await page.waitForFunction(() => !document.getElementById("audio").paused, { timeout: 10000 });
      const estado = await audioState(page);
      assert.match(estado.src, /\/audio\/S0000000000000001\.opus$/);
      assert.equal(await textOf(page, "player-title"), "Canción de prueba 01");
      const color = await page.$eval(`[data-testid="track-row"][data-song-id="${SONG_1}"] .track-title`, (el) => getComputedStyle(el).color);
      assert.equal(color, GREEN, "La fila que suena va en verde.");
      const etiqueta = await page.$eval('[data-testid="collection-play"]', (el) => el.getAttribute("aria-label"));
      assert.equal(etiqueta, "Pausar Álbum de prueba A");
      // La biblioteca marca el álbum que suena.
      assert.equal(await page.$eval(`[data-testid="sidebar-item"][data-context="album:${ALBUM_A_ID}"]`, (el) => el.classList.contains("is-playing")), true);
      await clickTestid(page, "player-play", "pausa");
      await page.waitForFunction(() => document.getElementById("audio").paused, { timeout: 5000 });
      await clickTestid(page, "player-next", "siguiente");
      await page.waitForFunction(() => document.querySelector('[data-testid="player-title"]').textContent === "Canción de prueba 02");
    }),
  );

  prueba("El aleatorio de un álbum reproduce SOLO canciones de ese álbum (nunca de otro)", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      // Primero suena algo de la biblioteca general, para que la cola NO sea ya el álbum.
      await openCollection(page, "#/canciones");
      await playRow(page, 0);
      await page.waitForFunction(() => !document.getElementById("audio").paused, { timeout: 10000 });
      // Ahora entro en el álbum A y pulso su botón «Aleatorio».
      await openCollection(page, FOLDER_A);
      await clickTestid(page, "collection-shuffle", "aleatorio del álbum");
      await page.waitForFunction(() => !document.getElementById("audio").paused, { timeout: 10000 });
      // Debe sonar una canción del álbum A (S01..S08), nunca de otro álbum (B = S09..S16).
      const estado = await audioState(page);
      assert.match(estado.src, /\/audio\/S000000000000000[1-8]\.opus$/, `Sonó ${estado.src}, que no es del álbum A.`);
      // El álbum A es el contexto que suena, y el aleatorio está activo.
      assert.equal(await page.$eval(`[data-testid="sidebar-item"][data-context="album:${ALBUM_A_ID}"]`, (el) => el.classList.contains("is-playing")), true, "El álbum A debe ser el contexto que suena.");
      assert.equal(await page.$eval('[data-testid="player-shuffle"]', (el) => el.getAttribute("aria-pressed")), "true", "El aleatorio queda activo.");
    }),
  );

  prueba("Aleatorio, repetir y volumen cambian el estado del reproductor", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await openCollection(page, FOLDER_A);
      await playRow(page, 2);
      const pulsado = () => page.$eval('[data-testid="player-shuffle"]', (el) => el.getAttribute("aria-pressed"));
      assert.equal(await pulsado(), "false");
      await clickTestid(page, "player-shuffle", "aleatorio");
      assert.equal(await pulsado(), "true");
      assert.equal(await page.$eval('[data-testid="collection-shuffle"]', (el) => el.getAttribute("aria-pressed")), "true", "El aleatorio de la barra de acciones refleja el del reproductor.");
      const repetir = () => page.$eval('[data-testid="player-repeat"]', (el) => el.getAttribute("aria-label"));
      assert.equal(await repetir(), "Repetir: desactivado");
      await clickTestid(page, "player-repeat", "repetir");
      assert.equal(await repetir(), "Repetir: toda la cola");
      await clickTestid(page, "player-repeat", "repetir");
      assert.equal(await repetir(), "Repetir: esta canción");
      const volumen = await page.$('[data-testid="player-volume"]');
      await volumen.focus();
      for (let i = 0; i < 30; i += 1) await page.keyboard.press("ArrowLeft");
      const estado = await audioState(page);
      assert.ok(estado.volume < 0.8, `El volumen debería bajar con las flechas y vale ${estado.volume}.`);
      await clickTestid(page, "player-mute", "silenciar");
      assert.equal((await audioState(page)).volume, 0);
      assert.equal(await page.$eval('[data-testid="player-lyrics"]', (el) => el.disabled), true, "La letra está desactivada.");
      assert.equal(await page.$eval('[data-testid="player-device"]', (el) => el.hidden), true, "El dispositivo está oculto.");
      // Las preferencias del reproductor se conservan al recargar.
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('html[data-ready="true"]');
      assert.equal(await pulsado(), "true");
    }),
  );

  prueba("«Reproduciendo» abre el panel derecho con la portada, la canción y la siguiente; «Cola» muestra lo añadido", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      assert.equal(await isVisible(page, "now-panel", 300), false, "El panel empieza oculto.");
      await openCollection(page, FOLDER_A);
      await playRow(page, 0);
      await clickTestid(page, "player-now", "Reproduciendo");
      await waitVisible(page, "now-panel", { context: "panel Reproduciendo" });
      assert.equal(await page.$eval('[data-testid="player-now"]', (el) => el.getAttribute("aria-pressed")), "true");
      assert.equal(await textOf(page, "now-panel-title"), "Álbum de prueba A");
      assert.equal(await textOf(page, "now-track"), "Canción de prueba 01");
      assert.match(await textOf(page, "now-next"), /Canción de prueba 02/);
      assert.equal(await page.$eval(".now-cover img", (img) => img.getAttribute("src")), "covers/S0000000000000001.jpg");
      // Añadir a la cola desde otro álbum y verlo en el mismo panel.
      await openCollection(page, FOLDER_B);
      const opciones = await openRowMenu(page, "S0000000000000010");
      assert.ok(opciones.includes("Añadir a la cola"), opciones.join(", "));
      await pickMenu(page, "menu-queue");
      await clickTestid(page, "player-queue", "botón Cola");
      await waitVisible(page, "queue-added", { context: "canciones añadidas a la cola" });
      assert.equal(await textOf(page, "now-panel-title"), "Cola");
      assert.match(await textOf(page, "queue-added"), /Canción de prueba 10/);
      await clickTestid(page, "now-close", "cerrar el panel");
      assert.ok(await waitHidden(page, "now-panel"), "El panel se cierra.");
      await clickTestid(page, "player-next", "siguiente");
      await page.waitForFunction(() => document.querySelector('[data-testid="player-title"]').textContent === "Canción de prueba 10");
    }),
  );

  prueba("En el teléfono, el minirreproductor lleva el color de la portada y abre la reproducción a pantalla completa", () =>
    withPage(browser, VIEWPORTS.telefono, async (page) => {
      await openApp(page, server.url);
      assert.equal(await isVisible(page, "mini-player", 500), false, "Sin canción no hay minirreproductor.");
      await openCollection(page, FOLDER_A);
      await playRow(page, 0);
      await waitVisible(page, "mini-player");
      // El color dominante de la portada naranja de la canción 1 (oscurecido para el texto blanco).
      await page.waitForFunction(() => {
        const rgb = getComputedStyle(document.querySelector('[data-testid="mini-player"]')).backgroundColor.match(/\d+/g).map(Number);
        return rgb[0] > rgb[2] + 40;
      }, { timeout: 5000 });
      await clickTestid(page, "mini-open", "minirreproductor");
      await waitVisible(page, "full-player", { context: "reproducción a pantalla completa" });
      await clickTestid(page, "full-play", "pausa en pantalla completa");
      await page.waitForFunction(() => document.getElementById("audio").paused);
      await page.keyboard.press("Escape");
      assert.ok(await waitHidden(page, "full-player"), "Escape cierra la pantalla completa.");
    }),
  );
});

describe("Filtro de colección y búsqueda tolerante", () => {
  prueba("«Todas las canciones» tiene un filtro que tolera erratas y se vacía con un texto sin coincidencias", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await openCollection(page, "#/canciones");
      await waitVisible(page, "collection-filter", { context: "filtro de la colección" });
      const before = (await page.$$('[data-testid="track-row"]')).length;
      assert.ok(before >= 6);
      await page.type('[data-testid="collection-filter"]', "cancon de prueba 15");
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="track-row"]').length === 1);
      assert.match(await textOf(page, "track-title"), /Canción de prueba 15/);
      await page.$eval('[data-testid="collection-filter"]', (el) => { el.value = "zzzzzz"; el.dispatchEvent(new Event("input", { bubbles: true })); });
      await waitVisible(page, "collection-filter-empty", { context: "sin coincidencias" });
    }));

  prueba("El buscador principal encuentra una canción aunque falte una letra", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await search(page, "cancon de prueba 15");
      await waitVisible(page, "top-result", { context: "resultado principal" });
      assert.match(await textOf(page, "top-result"), /Canción de prueba 15/);
    }));
});

describe("Buscar en YouTube", () => {
  prueba("Si la biblioteca no tiene la canción, busca sola en YouTube y ofrece Escuchar y Descargar", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await search(page, "cancion inexistente zzqx");
      await waitVisible(page, "youtube-results", { context: "resultados de YouTube" });
      assert.equal((await page.$$('[data-testid="youtube-result"]')).length, 2);
      assert.match(await textOf(page, "youtube-results"), /Tema de YouTube uno[\s\S]*Artista Uno · 3:33/);
    }));

  prueba("Si no se puede preparar, «Escuchar» lo dice, no deja nada a medias en el reproductor y se puede volver a pulsar", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await simularConversor(page, { error: "El vídeo no está disponible." });
      await openApp(page, server.url);
      await search(page, "cancion inexistente zzqx");
      await waitVisible(page, "youtube-results", { context: "resultados de YouTube" });
      await page.$eval('[data-testid="youtube-listen"]', (el) => el.click());
      await page.waitForFunction(() => /Reintentar/.test(document.querySelector('[data-testid="youtube-download"]')?.textContent ?? ""), { timeout: 8000 });
      assert.equal(await textOf(page, "youtube-status"), "El vídeo no está disponible.");
      assert.deepEqual(await page.$eval('[data-testid="youtube-listen"]', (el) => [el.textContent, el.getAttribute("aria-disabled")]), ["Escuchar", "false"]);
      assert.equal(await page.evaluate(() => document.getElementById("audio").getAttribute("src")), null);
    }));

  prueba("Si mientras se prepara se pone otra canción, la de YouTube no la interrumpe", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await simularConversor(page);
      await openApp(page, server.url);
      await search(page, "cancion inexistente zzqx");
      await waitVisible(page, "youtube-results", { context: "resultados de YouTube" });
      await page.$eval('[data-testid="youtube-listen"]', (el) => el.click());
      await page.waitForFunction(() => document.querySelector('[data-testid="youtube-listen"]').textContent === "Preparando…");
      await openCollection(page, FOLDER_A);
      await playRow(page, 0);
      await waitPlaying(page, testSong(1));
      await page.waitForFunction(() => window.__conversor.soltar !== null, { timeout: 10000 });
      await page.evaluate(() => window.__conversor.soltar());
      // La descarga sigue su camino (la canción entra en la biblioteca), pero lo que suena no cambia.
      await page.waitForFunction(() => !document.querySelector('[data-testid="upload-indicator"]').hidden, { timeout: 20000 });
      await waitPlaying(page, testSong(1));
      assert.match((await audioState(page)).src, /\/audio\/S0000000000000001\.opus$/);
    }));

  prueba("Un registro «en cola» antiguo no impide volver a descargar: no dice «ya se había descargado»", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await page.evaluate(() => localStorage.setItem("reminiscencia.youtube-imports", JSON.stringify({ version: 1, records: { dQw4w9WgXcQ: { state: "queued", updatedAt: 1 } } })));
      await search(page, "cancion inexistente zzqx");
      await waitVisible(page, "youtube-results", { context: "resultados de YouTube" });
      await page.$eval('[data-testid="youtube-download"]', (el) => el.click());
      // Sin conversor en el servidor de pruebas acaba en error (se intentó de verdad); antes salía «ya se había descargado».
      await page.waitForFunction(() => /Reintentar/.test(document.querySelector('[data-testid="youtube-download"]')?.textContent ?? ""), { timeout: 8000 });
      assert.doesNotMatch(await textOf(page, "youtube-results"), /ya se había descargado/);
    }));

  prueba("Si la biblioteca sí la tiene, solo ofrece el botón «Buscar en YouTube»", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await search(page, "prueba 15");
      await waitVisible(page, "youtube-search-button", { context: "botón de YouTube" });
      assert.equal((await page.$$('[data-testid="youtube-result"]')).length, 0);
      // El buscador se repinta al escribir: se vuelve a pulsar si el botón se ha sustituido antes de recibir el clic.
      await page.waitForFunction(() => {
        if (document.querySelector('[data-testid="youtube-results"]')) return true;
        document.querySelector('[data-testid="youtube-search-button"]')?.click();
        return false;
      }, { timeout: 8000, polling: 300 });
      await waitVisible(page, "youtube-results", { context: "resultados tras pulsar" });
    }));
});

describe("Buscar", () => {
  prueba("En escritorio se busca desde la barra superior: lleva a Buscar sin perder el foco", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await search(page, "prueba 15");
      await waitVisible(page, "top-result", { context: "resultado principal" });
      assert.match(await textOf(page, "top-result"), /Canción de prueba 15/);
      assert.equal(await page.evaluate(() => location.hash), "#/buscar");
      assert.equal(await page.$eval('[data-testid="top-search-input"]', (el) => el === document.activeElement), true, "El buscador conserva el foco al escribir.");
      assert.equal(await isVisible(page, "search-input", 300), false, "En escritorio la página no repite el campo.");
      await search(page, "álbum de prueba b");
      await page.waitForFunction(() => /Álbum de prueba B/.test(document.querySelector('[data-testid="top-result"]')?.textContent ?? ""));
      // Los chips filtran por tipo.
      await clickTestid(page, "search-chip-albumes", "chip Álbumes");
      await waitVisible(page, "search-albumes-grid");
      await search(page, "zzzz sin nada");
      await waitVisible(page, "search-empty", { context: "sin resultados" });
      await clickTestid(page, "top-search-clear", "borrar la búsqueda");
      await waitVisible(page, "browse-grid");
      assert.match(await textOf(page, "browse-grid"), /Álbum de prueba A/);
    }),
  );

  prueba("«Explorar» abre Explorar todo y la búsqueda encuentra un álbum por su artista", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await goSection(page, "buscar", VIEWPORTS.escritorio);
      await waitVisible(page, "browse-grid", { context: "Explorar todo" });
      assert.equal(await page.$eval('[data-testid="nav-buscar"]', (el) => el.getAttribute("aria-current")), "page");
      await search(page, "artista de prueba a");
      await waitVisible(page, "search-albums");
      assert.match(await textOf(page, "search-albums"), /Álbum de prueba A/);
    }),
  );

  prueba("En el teléfono, Buscar tiene su campo; sin tildes encuentra la canción y la reproduce", () =>
    withPage(browser, VIEWPORTS.telefono, async (page) => {
      await openApp(page, server.url);
      await goSection(page, "buscar", VIEWPORTS.telefono);
      await search(page, "cancion de prueba 03");
      await playRow(page, 0);
      assert.match((await audioState(page)).src, /S0000000000000003\.opus$/);
    }),
  );
});

describe("Una canción encontrada buscando sigue con las demás", () => {
  prueba("Desde el buscador sigue como «Todas las canciones»; si es la última, por el principio de la biblioteca", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      // La 20 es la última del catálogo, como cualquier canción recién añadida: detrás no hay ninguna.
      await searchSong(page, 20);
      await playRow(page, 0);
      await waitPlaying(page, testSong(20));
      assert.deepEqual(await queueNext(page), { heading: "A continuación de: Todas las canciones", titles: range(1, 19) });
      await letItEnd(page);
      await waitPlaying(page, testSong(1));
      await letItEnd(page);
      await waitPlaying(page, testSong(2));
      // Una de en medio sigue con las que tiene detrás y termina con las de antes.
      await searchSong(page, 10);
      await playRow(page, 0);
      await waitPlaying(page, testSong(10));
      assert.deepEqual((await queueNext(page)).titles, [...range(11, 20), ...range(1, 9)]);
    }),
  );

  prueba("El botón verde del resultado principal hace lo mismo, también en el teléfono", () =>
    withPage(browser, VIEWPORTS.telefono, async (page) => {
      await openApp(page, server.url);
      await goSection(page, "buscar", VIEWPORTS.telefono);
      await searchSong(page, 20);
      await clickTestid(page, "top-result-play", "botón del resultado principal");
      await waitPlaying(page, testSong(20), "mini-title");
      await letItEnd(page);
      await waitPlaying(page, testSong(1), "mini-title");
      await clickTestid(page, "mini-open", "minirreproductor");
      await waitVisible(page, "full-player", { context: "reproducción a pantalla completa" });
      assert.match(await textOf(page, "full-player"), /Todas las canciones/);
    }),
  );

  prueba("Con el aleatorio puesto suena primero la encontrada y después las demás, sin repetir ninguna", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await clickTestid(page, "player-shuffle", "aleatorio");
      await searchSong(page, 20);
      await playRow(page, 0);
      await waitPlaying(page, testSong(20));
      assert.deepEqual((await queueNext(page)).titles.toSorted(), range(1, 19));
    }),
  );

  prueba("«Buscar en esta colección» sigue con el resto de ESA colección; sin texto, la lista suena en su orden", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await openCollection(page, "#/canciones");
      await page.type('[data-testid="collection-filter"]', "prueba 20");
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="track-row"]').length === 1);
      await playRow(page, 0);
      await waitPlaying(page, testSong(20));
      assert.deepEqual(await queueNext(page), { heading: "A continuación de: Todas las canciones", titles: range(1, 19) });
      // En un álbum no se sale de él: tras la última suena la primera del álbum, no la 9, que es de otro.
      await openCollection(page, FOLDER_A);
      await page.type('[data-testid="collection-filter"]', "prueba 08");
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="track-row"]').length === 1);
      await playRow(page, 0);
      await waitPlaying(page, testSong(8));
      assert.deepEqual(await queueNext(page), { heading: "A continuación de: Álbum de prueba A", titles: range(1, 7) });
      await letItEnd(page);
      await waitPlaying(page, testSong(1));
      // Al borrar el texto vuelve la lista entera, y al pulsar una canción siguen las que tiene debajo.
      await page.$eval('[data-testid="collection-filter"]', (el) => { el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="track-row"]').length === 8);
      await playRow(page, 5);
      await waitPlaying(page, testSong(6));
      assert.deepEqual((await queueNext(page)).titles, range(7, 8));
    }),
  );
});

describe("Álbumes y portadas", () => {
  prueba("Desde Inicio se abre un álbum con su portada, su artista, su cabecera de color y sus canciones", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await page.$eval(`[data-testid="shelf-albums"] [data-context="album:${ALBUM_A_ID}"] .card-link`, (link) => link.click());
      await waitVisible(page, "collection-title", { context: "álbum" });
      assert.equal(await textOf(page, "collection-title"), "Álbum de prueba A");
      assert.equal(await page.$eval(".collection-type", (el) => el.textContent), "Álbum");
      assert.match(await textOf(page, "collection-meta"), /^Artista de prueba A • \d{4} • 8 canciones, /);
      assert.equal(await page.$$eval('[data-testid="track-row"]', (rows) => rows.length), 8);
      assert.equal(await page.evaluate(() => document.activeElement?.matches("h1")), true, "Al cambiar de pantalla el foco va al H1.");
      const actual = await page.$eval('[data-testid="sidebar-item"][aria-current="page"]', (el) => el.textContent);
      assert.match(actual, /Álbum de prueba A/, "El álbum abierto se marca en Tu biblioteca.");
      // Portada publicada, cargada de verdad.
      const portada = await page.waitForFunction(() => {
        const img = document.querySelector(".collection-cover img");
        return img && img.complete && img.naturalWidth > 0 ? img.getAttribute("src") : null;
      }, { timeout: 5000 });
      assert.equal(await portada.jsonValue(), "covers/F0000000000000001.jpg");
      // El degradado toma el color dominante (azul) de la portada.
      await page.waitForFunction(() => {
        const rgb = getComputedStyle(document.querySelector('[data-testid="collection-header"]')).getPropertyValue("--cover-color").trim();
        const [r, , b] = rgb.slice(1).match(/../g).map((hex) => parseInt(hex, 16));
        return b > r + 40;
      }, { timeout: 5000 });
    }),
  );

  prueba("Sin portada (o si no carga) se ve la generada; una lista usa la portada de sus canciones", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await openCollection(page, FOLDER_B);
      assert.equal(await page.$(".collection-cover img"), null, "El álbum B no tiene portada.");
      assert.equal(await page.$eval(".collection-cover", (el) => el.classList.contains("has-image")), false);
      // Una lista sin foto propia usa la portada de su primera canción con portada.
      const id = await createPlaylist(page, VIEWPORTS.escritorio);
      const add = (title) => page.$$eval('[data-testid="playlist-add-button"]', (buttons, text) => buttons.find((b) => b.getAttribute("aria-label").includes(text))?.click(), title);
      await add("Canción de prueba 01");
      await page.waitForFunction(() => document.querySelector(".collection-cover img")?.getAttribute("src") === "covers/S0000000000000001.jpg", { timeout: 5000 });
      // La canción 2 declara una portada que no existe (404): en su fila se queda la generada.
      await add("Canción de prueba 02");
      await page.waitForSelector('[data-testid="track-row"][data-song-id="S0000000000000002"]');
      await page.waitForFunction(() => {
        const cover = document.querySelector('[data-testid="track-row"][data-song-id="S0000000000000002"] .track-cover');
        return cover && !cover.querySelector(".cover-img") && !cover.classList.contains("has-image");
      }, { timeout: 5000 });
      assert.match(id, /^P[0-9a-f]{16}$/);
    }),
  );

  prueba("La ruta anterior #/carpeta/<id> sigue abriendo el álbum; un álbum vacío lo dice; «Mostrar todo» lista los álbumes", () =>
    withPage(browser, VIEWPORTS.telefono, async (page) => {
      await openApp(page, server.url, "#/carpeta/F0000000000000001");
      assert.equal(await textOf(page, "collection-title"), "Álbum de prueba A");
      await openCollection(page, "#/album/F0000000000000003");
      await waitVisible(page, "collection-empty", { context: "álbum vacío" });
      assert.match(await textOf(page, "collection-empty"), /Este álbum está vacío/);
      await openApp(page, server.url);
      await clickTestid(page, "shelf-albums-more", "Mostrar todo de Álbumes");
      await waitVisible(page, "section-grid", { context: "cuadrícula de álbumes" });
      assert.equal(await page.$$eval('[data-testid="section-grid"] .card', (cards) => cards.length), 3);
    }),
  );
});

describe("Tu biblioteca", () => {
  prueba("Chips «Listas» y «Álbumes», buscador pequeño y orden alfabético", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      const contextos = () => page.$$eval('[data-testid="sidebar-item"]', (items) => items.map((item) => item.dataset.context));
      await clickTestid(page, "sidebar-chip-albumes", "chip Álbumes");
      const albumes = await contextos();
      assert.ok(albumes.length === 3 && albumes.every((id) => id.startsWith("album:")), albumes.join(", "));
      assert.deepEqual(await page.$$eval('[data-testid="sidebar-item"] .library-subtitle', (items) => items.map((item) => item.textContent)),
        ["Álbum • Artista de prueba A", "Álbum • Reminiscencia", "Álbum • Reminiscencia"]);
      await clickTestid(page, "sidebar-chip-albumes", "quitar el chip");
      await clickTestid(page, "sidebar-search-toggle", "buscar en Tu biblioteca");
      const campo = await waitVisible(page, "sidebar-filter");
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "sidebar-filter");
      await campo.type("vacío");
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="sidebar-item"]').length === 1);
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "sidebar-filter", "El campo conserva el foco.");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="sidebar-item"]').length === 4);
      // Orden alfabético: «Me gusta» queda fijada arriba.
      await clickTestid(page, "sidebar-sort", "Ordenar");
      await pickMenu(page, "menu-sort-alfabetico");
      await page.waitForFunction(() => document.querySelector('[data-testid="sidebar-sort"] .sort-label')?.textContent === "Orden alfabético");
      assert.deepEqual(await page.$$eval('[data-testid="sidebar-item"] .library-title', (items) => items.map((item) => item.textContent)),
        ["Me gusta", "Álbum de prueba A", "Álbum de prueba B", "Álbum vacío de prueba"]);
    }),
  );

  prueba("«Recientes» pone primero lo último que ha sonado", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await openCollection(page, FOLDER_B);
      await clickTestid(page, "collection-play", "reproducir el álbum B");
      await page.waitForFunction((id) => document.querySelectorAll('[data-testid="sidebar-item"]')[1]?.dataset.context === id, { timeout: 5000 }, "album:F0000000000000002");
      await clickTestid(page, "nav-inicio", "Inicio");
      await waitVisible(page, "shelf-recently-played", { context: "Escuchado recientemente" });
      assert.equal(await page.$eval('[data-testid="quick-tile"]', (tile) => tile.dataset.context), "album:F0000000000000002");
    }),
  );
});

describe("Listas locales y «Me gusta»", () => {
  prueba("Crear una lista, añadirle canciones, editar nombre, descripción y foto, recargar y borrarla", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      const dir = await mkdtemp(join(tmpdir(), "reminiscencia-e2e-"));
      const foto = join(dir, "foto.png");
      await writeFile(foto, pngImage(900, 600));
      await openApp(page, server.url);
      const id = await createPlaylist(page, VIEWPORTS.escritorio);
      assert.match(id, /^P[0-9a-f]{16}$/);
      assert.equal(await textOf(page, "collection-title"), "Mi lista n.º 1");
      assert.match(await textOf(page, "collection-meta"), /^Reminiscencia • 0 canciones$/);
      await waitVisible(page, "collection-empty");
      await clickTestid(page, "playlist-add-button", "Añadir la primera canción sugerida");
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="track-row"]').length === 1);
      // Añadir desde el menú de otra colección.
      await openCollection(page, FOLDER_B);
      await openRowMenu(page, "S0000000000000012");
      await pickMenu(page, "menu-add-playlist");
      await pickMenu(page, "menu-playlist");
      await openCollection(page, `#/lista/${id}`);
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="track-row"]').length === 2);
      // Editar detalles desde la portada: nombre, descripción y una foto del dispositivo (900 × 600 → 600 × 600).
      await clickTestid(page, "collection-edit", "portada de la lista");
      await waitVisible(page, "playlist-edit");
      await fillField(await waitVisible(page, "playlist-edit-name"), "Para el domingo");
      await fillField(await waitVisible(page, "playlist-edit-description"), "Canciones para escuchar juntos");
      const input = await page.$('[data-testid="playlist-edit-file"]');
      await input.uploadFile(foto);
      await page.waitForFunction(() => /Foto lista/.test(document.querySelector('[data-testid="playlist-edit-status"]')?.textContent ?? ""), { timeout: 10000 });
      await clickTestid(page, "playlist-edit-save", "Guardar");
      assert.ok(await waitHidden(page, "playlist-edit"), "La hoja se cierra al guardar.");
      await page.waitForFunction(() => document.querySelector('[data-testid="collection-title"]')?.textContent === "Para el domingo");
      assert.equal(await textOf(page, "collection-description"), "Canciones para escuchar juntos");
      const tamano = await page.waitForFunction(() => {
        const img = document.querySelector(".collection-cover img");
        return img && img.complete && img.naturalWidth > 0 && img.src.startsWith("data:image/jpeg;base64,") ? [img.naturalWidth, img.naturalHeight] : null;
      }, { timeout: 5000 });
      assert.deepEqual(await tamano.jsonValue(), [600, 600], "La foto se recorta en cuadrado (y nunca pasa de 640 px).");
      // Se conserva al recargar: vive en IndexedDB de este navegador.
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('html[data-ready="true"]');
      assert.equal(await textOf(page, "collection-title"), "Para el domingo");
      assert.equal(await page.$$eval('[data-testid="track-row"]', (rows) => rows.length), 2);
      assert.match(await page.$eval(`[data-testid="sidebar-item"][data-context="lista:${id}"] .cover-img`, (img) => img.src), /^data:image\/jpeg/);
      // Quitar la foto.
      const opciones = await openCollectionMenu(page);
      assert.deepEqual(opciones, ["Añadir a la cola", "Editar detalles", "Borrar la lista"]);
      await pickMenu(page, "menu-edit-details");
      await clickTestid(page, "playlist-edit-remove-photo", "Quitar foto");
      await clickTestid(page, "playlist-edit-save", "Guardar");
      await page.waitForFunction(() => !document.querySelector(".collection-cover img")?.src?.startsWith("data:"), { timeout: 5000 });
      // Borrar.
      await openCollectionMenu(page);
      await pickMenu(page, "menu-delete-playlist");
      await clickTestid(page, "confirm-ok", "confirmar el borrado");
      await waitVisible(page, "view-home", { context: "Inicio tras borrar la lista" });
      assert.equal(await page.$(`[data-context="lista:${id}"]`), null, "La lista borrada no debe quedar en la biblioteca.");
    }),
  );

  prueba("Una foto que no es imagen se rechaza y un nombre vacío no se guarda", () =>
    withPage(browser, VIEWPORTS.telefono, async (page) => {
      const dir = await mkdtemp(join(tmpdir(), "reminiscencia-e2e-"));
      const texto = join(dir, "nota.txt");
      await writeFile(texto, "no es una imagen");
      await openApp(page, server.url);
      await createPlaylist(page, VIEWPORTS.telefono);
      await clickTestid(page, "collection-edit", "portada de la lista");
      const input = await page.$('[data-testid="playlist-edit-file"]');
      await input.uploadFile(texto);
      await page.waitForFunction(() => /JPG, PNG o WebP/.test(document.querySelector('[data-testid="playlist-edit-status"]')?.textContent ?? ""));
      await fillField(await waitVisible(page, "playlist-edit-name"), "   ");
      await clickTestid(page, "playlist-edit-save", "Guardar");
      await page.waitForFunction(() => /Escribe un nombre/.test(document.querySelector('[data-testid="playlist-edit"] .field-error:not([hidden])')?.textContent ?? ""));
      assert.equal(await isVisible(page, "playlist-edit"), true, "La hoja sigue abierta.");
    }),
  );

  prueba("«Me gusta» desde la fila, desde el reproductor y para un álbum entero; la lista «Me gusta» las muestra", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await openCollection(page, FOLDER_A);
      const corazon = `[data-testid="track-row"][data-song-id="${SONG_1}"] [data-testid="row-like"]`;
      await page.$eval(corazon, (button) => button.click());
      await page.waitForFunction((sel) => document.querySelector(sel)?.getAttribute("aria-pressed") === "true", {}, corazon);
      await openCollection(page, "#/me-gusta");
      assert.equal(await textOf(page, "collection-title"), "Me gusta");
      assert.equal(await page.$$eval('[data-testid="track-row"]', (rows) => rows.map((row) => row.dataset.songId).join()), SONG_1);
      await playRow(page, 0);
      assert.equal(await page.$eval('[data-testid="player-like"]', (el) => el.getAttribute("aria-pressed")), "true");
      await clickTestid(page, "player-like", "quitar Me gusta desde el reproductor");
      await waitVisible(page, "collection-empty", { context: "«Me gusta» vacía" });
      // El corazón de la barra de acciones guarda el álbum entero.
      await openCollection(page, FOLDER_B);
      await clickTestid(page, "collection-like", "Me gusta del álbum");
      await page.waitForFunction(() => document.querySelector('[data-testid="collection-like"]')?.getAttribute("aria-pressed") === "true");
      await openCollection(page, "#/me-gusta");
      assert.equal(await page.$$eval('[data-testid="track-row"]', (rows) => rows.length), 8);
    }),
  );
});

// TODO(deuda-adr-0052, re-investigado 2026-12-19 2º intento): hay DOS blockers acumulados:
//   1) Desfase UI menor: el menú de álbum tiene un item nuevo "Eliminar álbum" (collection.js:231, ADR-0027).
//      FIX ya aplicado abajo: assert esperado pasa de 6 a 7 items.
//   2) BLOCKER DE PRODUCCIÓN: TODOS los subtests que llaman a `saveEdit(...)` fallan con TimeoutError 5s
//      esperando que el botón "Guardar" pase a aria-disabled=false tras rellenar los campos. El helper
//      `fillField` dispara events correctamente (verificado con dispatch explícito de input+change tras
//      el `.type()`), y los testids coinciden con `textIssueSheet` (edit.js:148). Sospecha: `openDialog`
//      o `textIssueSheet.refresh()` no corre cuando debería tras la escritura del input. Necesita debug
//      con screenshot/trace del browser en el instante del timeout. Requiere ~3h.
// Sin resolver (2), 8-9 de los 10 subtests de este bloque fallan por timeout. Solo "Una canción subida a
// este navegador no se edita en GitHub" pasa sin saveEdit.
describe("Una carta para una sola persona (ADR-0062)", () => {
  const LINK = "enlace-de-prueba-0001";
  const SONGS = [12, 3, 20].map((n) => `S${String(n).padStart(16, "0")}`);
  const LETTER = {
    id: "prueba", to: "Para alguien", from: "Otra persona", link: LINK,
    text: "Hola.\n\nUna línea\ny la siguiente, con eñes.\n\nAdiós", photo: `data:image/png;base64,${pngImage(60, 60).toString("base64")}`,
    list: { name: "Para alguien", description: "De arriba abajo.", songs: [...SONGS, "Sffffffffffffffff"] },
  };

  /** Espera a que acabe de aparecer: a medias, el contraste es el de un texto casi transparente. */
  const appeared = (page, selector) => page.waitForFunction((css) => document.querySelector(css).getAnimations({ subtree: true }).every((a) => a.playState === "finished" || a.effect.getTiming().iterations === Infinity), {}, selector);

  // El código de verdad del Worker, con el bucket privado en memoria.
  before(async () => {
    const files = new Map();
    const env = {
      AUTH_PASSWORD: "prueba",
      PRIVATE_BUCKET: {
        get: async (key) => (files.has(key) ? { json: async () => JSON.parse(files.get(key)) } : null),
        put: async (key, value) => { files.set(key, value); },
      },
    };
    const handler = (path) => async ({ method, headers, body, query }) => {
      const init = { method, headers: { "x-auth": headers["x-auth"] ?? "" }, ...(method === "GET" ? {} : { body }) };
      const response = await handleLetterRoute(path, new Request(`http://prueba${path}?${query}`, init), env);
      return { status: response.status, json: await response.json() };
    };
    funciones.set("/api/sobre", handler("/api/sobre"));
    funciones.set("/api/sobre/abrir", handler("/api/sobre/abrir"));
    const saved = await fetch(`${server.url}api/sobre`, { method: "PUT", headers: { "x-auth": "prueba" }, body: JSON.stringify(LETTER) });
    assert.equal(saved.status, 200);
  });
  after(() => {
    funciones.delete("/api/sobre");
    funciones.delete("/api/sobre/abrir");
  });

  prueba("Se toca el buzón y la carta sale del sobre; su regalo es una lista, en su orden y con su foto", () =>
    withPage(browser, VIEWPORTS.telefono, async (page) => {
      await openApp(page, server.url, `#/sobre/${LINK}`);
      await waitVisible(page, "letter-open", { context: "el buzón" });
      assert.match(await textOf(page, "letter"), /Otra persona[\s\S]*¡Tienes una carta!/);
      await appeared(page, '[data-testid="letter"]');
      assert.deepEqual(await wcagViolations(page), []);

      await clickTestid(page, "letter-open", "el buzón");
      await waitVisible(page, "letter-paper", { context: "la carta" });
      assert.deepEqual(await page.$$eval('[data-testid="letter-paper"] p', (all) => all.map((p) => p.textContent)), ["Hola.", "Una línea\ny la siguiente, con eñes.", "Adiós", "Otra persona"]);
      assert.equal(await page.evaluate(() => document.fonts.check("700 19px Nunito")), true, "su letra se carga");
      assert.deepEqual(await page.evaluate(() => performance.getEntriesByType("resource").filter((entry) => entry.name.includes("/carta/") && entry.responseStatus >= 400).map((entry) => entry.name)), []);
      await appeared(page, ".letter-paper");
      assert.deepEqual(await wcagViolations(page), []);
      // La carta entera se puede leer: el papel no se corta con la pantalla.
      assert.equal(await page.evaluate(() => { const paper = document.querySelector(".letter-paper"); return paper.scrollHeight <= paper.clientHeight; }), true);
      // Y al bajar, el botón de cerrar no tapa lo que se lee.
      assert.equal(await page.evaluate(() => {
        const letter = document.querySelector('[data-testid="letter"]');
        letter.scrollTop = letter.scrollHeight;
        return letter.scrollTop > 100 && document.querySelector('[data-testid="letter-close"]').getBoundingClientRect().bottom <= 0;
      }), true);

      // Si la página se recarga, la carta sigue ahí.
      await page.reload({ waitUntil: "domcontentloaded" });
      await clickTestid(page, "letter-open", "el buzón tras recargar");
      await clickTestid(page, "letter-gift", "el regalo");
      await waitHidden(page, "letter");
      await waitPlaying(page, testSong(12), "mini-title");
      assert.match(await page.evaluate(() => location.hash), /^#\/lista\//);
      // La cuarta ya no está en la biblioteca: la lista sale sin ella.
      assert.deepEqual(await page.$$eval('[data-testid="track-row"] .track-title', (all) => all.map((title) => title.textContent)), [12, 3, 20].map(testSong));
      assert.match(await textOf(page, "collection-title"), /Para alguien/);

      // Abrirlo otra vez usa la misma lista.
      await page.evaluate((hash) => { location.hash = hash; }, `#/sobre/${LINK}`);
      await clickTestid(page, "letter-bubble", "el bocadillo, que también vale");
      await clickTestid(page, "letter-gift", "el regalo otra vez");
      await waitHidden(page, "letter");
      await goSection(page, "biblioteca", VIEWPORTS.telefono);
      assert.equal((await textOf(page, "view-library")).split("Para alguien").length, 2, "una sola lista");
    }));

  prueba("Si hay un álbum con el nombre del regalo, el regalo es ese álbum", () =>
    withPage(browser, VIEWPORTS.telefono, async (page) => {
      const link = "enlace-de-prueba-0003";
      const letter = { ...LETTER, id: "prueba-album", link, list: { ...LETTER.list, name: "Álbum de prueba B" } };
      const saved = await fetch(`${server.url}api/sobre`, { method: "PUT", headers: { "x-auth": "prueba" }, body: JSON.stringify(letter) });
      assert.equal(saved.status, 200);
      await openApp(page, server.url, `#/sobre/${link}`);
      await clickTestid(page, "letter-open", "el buzón");
      await clickTestid(page, "letter-gift", "el regalo");
      await waitHidden(page, "letter");
      await waitPlaying(page, testSong(9), "mini-title");
      assert.equal(await page.evaluate(() => location.hash), "#/album/F0000000000000002");
      await goSection(page, "biblioteca", VIEWPORTS.telefono);
      assert.equal((await textOf(page, "view-library")).split("Álbum de prueba B").length, 2, "el álbum, sin una lista que se llame igual");
    }));

  prueba("Se puede cerrar sin abrirla, y un enlace que ya no vale lo dice", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url, `#/sobre/${LINK}`);
      await clickTestid(page, "letter-close", "cerrar la carta");
      await waitHidden(page, "letter");
      await page.waitForFunction(() => location.hash === "#/");
      await page.evaluate(() => { location.hash = "#/sobre/enlace-que-no-existe"; });
      await page.waitForFunction(() => /Esta carta ya no está/.test(document.body.textContent));
      assert.equal(await page.evaluate(() => location.hash), "#/");
      await waitVisible(page, "view-home");
    }));
});

describe("Editar canciones y álbumes (se guardan por /api/editar, sin GitHub)", () => {
  prueba("«Editar detalles» de una canción guarda edit_song con el título y el artista, sin abrir GitHub", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      ediciones.length = 0;
      await openApp(page, server.url);
      await openCollection(page, FOLDER_A);
      const opciones = await openRowMenu(page, "S0000000000000003");
      for (const opcion of ["Editar detalles", "Añadir a un álbum", "Cambiar portada", "Ir al álbum"]) assert.ok(opciones.includes(opcion), opciones.join(", "));
      await pickMenu(page, "menu-edit-song");
      await waitVisible(page, "edit-song");
      assert.match(await textOf(page, "edit-note"), /al momento en el catálogo/);
      assert.equal(await page.$eval('[data-testid="edit-song-save"]', (b) => b.getAttribute("aria-disabled")), "true", "Sin cambios no hay petición.");
      await fillField(await waitVisible(page, "edit-song-title"), "Charleston nuevo");
      await fillField(await waitVisible(page, "edit-song-artist"), "Orquesta ficticia");
      // Un título vacío marca el campo y desactiva el botón.
      await fillField(await waitVisible(page, "edit-song-title"), " ");
      await page.waitForFunction(() => document.querySelector('[data-testid="edit-song-save"]').getAttribute("aria-disabled") === "true");
      assert.match(await page.$eval('[data-testid="edit-song"] .field-error:not([hidden])', (el) => el.textContent), /no puede quedar en blanco/);
      await fillField(await waitVisible(page, "edit-song-title"), "Charleston nuevo");
      await saveEdit(page, "edit-song-save");
      assert.deepEqual(ediciones, [{ kind: "organizar", action: "organize", payload: { op: "edit_song", song_id: "S0000000000000003", title: "Charleston nuevo", artist: "Orquesta ficticia" } }]);
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "row-more", "El foco vuelve a «Más opciones».");
    }),
  );

  prueba("Si /api/editar rechaza el cambio, la hoja sigue abierta con el motivo y se puede reintentar", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await openCollection(page, FOLDER_A);
      await openRowMenu(page, "S0000000000000003");
      await pickMenu(page, "menu-edit-song");
      await waitVisible(page, "edit-song");
      await page.setRequestInterception(true);
      // Hasta el final: con las peticiones interceptadas, la que no contesta nadie se queda colgada.
      page.on("request", (request) =>
        request.url().endsWith("/api/editar")
          ? request.respond({ status: 500, contentType: "application/json", body: JSON.stringify({ ok: false, error: "El servidor no tiene permiso." }) })
          : request.continue());
      await fillField(await waitVisible(page, "edit-song-title"), "Otro título");
      await page.waitForFunction(() => document.querySelector('[data-testid="edit-song-save"]').getAttribute("aria-disabled") === "false");
      await page.$eval('[data-testid="edit-song-save"]', (b) => b.click());
      await page.waitForFunction(() => /no tiene permiso/.test(document.querySelector('[data-testid="edit-song-save-status"]').textContent)).catch(async (error) => {
        throw new Error(`${error.message} La hoja dice: «${await textOf(page, "edit-song-save-status")}»`);
      });
      assert.equal(await page.$eval('[data-testid="edit-song-save"]', (b) => b.getAttribute("aria-disabled")), "false");
    }),
  );

  prueba("«Añadir a un álbum» guarda edit_song con folder_id (o null para sacarla del álbum)", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      ediciones.length = 0;
      await openApp(page, server.url);
      await openCollection(page, FOLDER_A);
      await openRowMenu(page, "S0000000000000004");
      await pickMenu(page, "menu-move-album");
      await waitVisible(page, "move-album");
      await page.$$eval('[data-testid="move-album-option"]', (labels) => labels.find((label) => /Álbum de prueba B/.test(label.textContent)).click());
      await saveEdit(page, "move-album-save");
      // Se ve al momento (ADR-0027): la canción sale del álbum A y entra en el B, con la marca «Pendiente».
      await page.waitForFunction(() => !document.querySelector('[data-testid="track-row"][data-song-id="S0000000000000004"]'));
      await openCollection(page, FOLDER_B);
      await page.waitForSelector('[data-testid="track-row"][data-song-id="S0000000000000004"] [data-testid="track-edit-pending"]');
      await openRowMenu(page, "S0000000000000004");
      await pickMenu(page, "menu-move-album");
      await waitVisible(page, "move-album");
      await page.$$eval('[data-testid="move-album-option"]', (labels) => labels.find((label) => /Sin álbum/.test(label.textContent)).click());
      await saveEdit(page, "move-album-save");
      assert.deepEqual(ediciones.map((e) => e.payload), [
        { op: "edit_song", song_id: "S0000000000000004", folder_id: "F0000000000000002" },
        { op: "edit_song", song_id: "S0000000000000004", folder_id: null },
      ]);
    }),
  );

  prueba("«Editar detalles» y «Cambiar portada» de un álbum; «Crear» › «Álbum» guarda create_folder", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      ediciones.length = 0;
      await openApp(page, server.url);
      await openCollection(page, FOLDER_A);
      const opciones = await openCollectionMenu(page);
      // 2026-12-19: añadido "Eliminar álbum" (ADR-0027, collection.js:231).
      assert.deepEqual(opciones, ["Añadir a la cola", "Añadir canciones", "Seleccionar canciones", "Ordenar canciones", "Editar detalles", "Cambiar portada", "Eliminar álbum"]);
      await page.keyboard.press("Escape");
      await clickTestid(page, "collection-edit", "Editar detalles desde la portada");
      await waitVisible(page, "edit-album");
      assert.equal(await page.$eval('[data-testid="edit-album-artist"]', (el) => el.value), "Artista de prueba A");
      await fillField(await waitVisible(page, "edit-album-name"), "Álbum renombrado");
      // El campo admite como mucho 80 caracteres, como el backend.
      assert.equal(await page.$eval('[data-testid="edit-album-artist"]', (el) => el.maxLength), 80);
      await fillField(await waitVisible(page, "edit-album-name"), " ");
      await page.waitForFunction(() => document.querySelector('[data-testid="edit-album-save"]').getAttribute("aria-disabled") === "true");
      await fillField(await waitVisible(page, "edit-album-name"), "Álbum renombrado");
      // Desde la hoja se pasa a «Cambiar portada»: se elige una imagen y se guarda como JPEG.
      await clickTestid(page, "edit-album-cover", "Cambiar portada");
      await waitVisible(page, "cover-sheet");
      assert.equal(await page.$eval('[data-testid="cover-save"]', (b) => b.getAttribute("aria-disabled")), "true", "Sin imagen no se guarda.");
      const reglas = await textOf(page, "cover-rules");
      for (const regla of [/JPG, PNG o WebP/, /640 × 640/, /al momento en el catálogo/]) assert.match(reglas, regla);
      const dir = await mkdtemp(join(tmpdir(), "reminiscencia-e2e-"));
      const foto = join(dir, "portada-prueba.png");
      await writeFile(foto, pngImage(900, 600));
      await (await page.$('[data-testid="cover-file"]')).uploadFile(foto);
      await saveEdit(page, "cover-save");
      assert.deepEqual(ediciones.map(({ kind, id, type, jpeg }) => ({ kind, id, type, jpeg })), [{ kind: "portada", id: ALBUM_A_ID, type: "image/jpeg", jpeg: true }]);
      // La portada nueva se ve al momento (vista previa en data:) y el álbum lleva la marca «Pendiente» (ADR-0027).
      await page.waitForFunction(() => document.querySelector('[data-testid="collection-header"] .collection-cover img')?.src.startsWith("data:image/jpeg;base64,"));
      await waitVisible(page, "collection-edit-pending");
      // Crear un álbum.
      await createMenu(page, VIEWPORTS.escritorio, "album");
      await waitVisible(page, "create-album");
      await fillField(await waitVisible(page, "create-album-name"), "Valses de prueba");
      await fillField(await waitVisible(page, "create-album-artist"), "Orquesta ficticia");
      await saveEdit(page, "create-album-save");
      assert.deepEqual(ediciones.at(-1).payload, { op: "create_folder", name: "Valses de prueba", artist: "Orquesta ficticia" });
    }),
  );

  prueba("«Quitar de este álbum» pide confirmación y guarda edit_song con folder_id null, sin borrar la canción", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      ediciones.length = 0;
      await openApp(page, server.url);
      // Fuera de un álbum (todas las canciones) no se ofrece.
      await openCollection(page, "#/canciones");
      assert.equal((await openRowMenu(page, "S0000000000000005")).includes("Quitar de este álbum"), false);
      await page.keyboard.press("Escape");
      // En su álbum, sí: la canción 10 está en el álbum B.
      await openCollection(page, FOLDER_B);
      assert.equal((await openRowMenu(page, "S0000000000000010")).includes("Quitar de este álbum"), true);
      await page.keyboard.press("Escape");
      await openCollection(page, FOLDER_A);
      const opciones = await openRowMenu(page, "S0000000000000005");
      assert.ok(opciones.includes("Quitar de este álbum"), opciones.join(", "));
      assert.ok(opciones.includes("Añadir a un álbum"), "Sigue estando «Añadir a un álbum».");
      // Cancelar no envía nada.
      await pickMenu(page, "menu-remove-from-album");
      await waitVisible(page, "remove-from-album");
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "remove-from-album-cancel", "El foco empieza en «Cancelar».");
      await clickTestid(page, "remove-from-album-cancel", "Cancelar");
      await page.waitForFunction(() => !document.querySelector('[data-testid="remove-from-album"]'));
      assert.equal(ediciones.length, 0);
      // Confirmar envía la operación de siempre, con folder_id null.
      await openRowMenu(page, "S0000000000000005");
      await pickMenu(page, "menu-remove-from-album");
      await waitVisible(page, "remove-from-album");
      assert.equal(
        await textOf(page, "remove-from-album-text"),
        "¿Quitar «Canción de prueba 05» de «Álbum de prueba A»? La canción sigue en la biblioteca; solo deja de estar en este álbum.",
      );
      assert.equal(await page.$eval('[data-testid="remove-from-album-save"]', (b) => b.textContent), "Quitar");
      await saveEdit(page, "remove-from-album-save");
      assert.deepEqual(ediciones, [{ kind: "organizar", action: "organize", payload: { op: "edit_song", song_id: "S0000000000000005", folder_id: null } }]);
      // La canción no se borra: sigue en la biblioteca y no se ha pedido nada más.
      await openCollection(page, "#/canciones");
      await page.waitForSelector('[data-testid="track-row"][data-song-id="S0000000000000005"]', { timeout: 5000 });
      assert.equal(ediciones.length, 1);
    }),
  );

  prueba("«Añadir canciones» a un álbum: busca, marca varias en búsquedas distintas y envía UNA petición move_songs", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      ediciones.length = 0;
      await openApp(page, server.url);
      await openCollection(page, FOLDER_B);
      await clickTestid(page, "album-add-songs", "botón Añadir canciones");
      await waitVisible(page, "album-add");
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "album-add-search", "El foco empieza en el buscador.");
      assert.equal(await page.$eval('[data-testid="album-add-search"]', (el) => el.type), "search");
      const boton = () => page.$eval('[data-testid="album-add-save"]', (b) => ({ text: b.textContent, disabled: b.getAttribute("aria-disabled") }));
      assert.deepEqual(await boton(), { text: "Añadir (0)", disabled: "true" }, "Sin canciones elegidas no se puede añadir.");
      // Solo canciones que no están ya en el álbum B (9 a 16): las del álbum A (1 a 8) y las sin álbum (17 a 20).
      const visibles = () => page.$$eval('[data-testid="album-add-option"]', (rows) => rows.map((row) => row.dataset.songId));
      const todas = await visibles();
      assert.equal(todas.length, 12, todas.join(", "));
      assert.ok(todas.every((id) => Number(id.slice(1)) < 9 || Number(id.slice(1)) > 16), todas.join(", "));
      // Busca sin acentos ni mayúsculas (por título) y marca una.
      const buscador = await waitVisible(page, "album-add-search");
      await fillField(buscador, "CANCION DE PRUEBA 03");
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="album-add-option"]').length === 1);
      assert.deepEqual(await visibles(), ["S0000000000000003"]);
      await page.click('[data-testid="album-add-option"][data-song-id="S0000000000000003"]');
      assert.deepEqual(await boton(), { text: "Añadir (1)", disabled: "false" });
      // Otra búsqueda, por el nombre de su álbum actual: la selección anterior se mantiene.
      await fillField(buscador, "album de prueba a");
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="album-add-option"]').length === 8);
      await fillField(buscador, "prueba 18");
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="album-add-option"]').length === 1);
      await page.click('[data-testid="album-add-option"][data-song-id="S0000000000000018"]');
      assert.deepEqual(await boton(), { text: "Añadir (2)", disabled: "false" });
      assert.equal(await textOf(page, "album-add-count"), "2 canciones elegidas.");
      // Al volver a la primera búsqueda, sigue marcada.
      await fillField(buscador, "prueba 03");
      await page.waitForFunction(() => document.querySelector('[data-testid="album-add-check"][data-song-id="S0000000000000003"]')?.checked === true);
      // Una búsqueda sin resultados lo dice.
      await fillField(buscador, "zzz");
      await waitVisible(page, "album-add-empty");
      // Dos pulsaciones seguidas: una sola petición (el botón se desactiva mientras envía).
      await page.$eval('[data-testid="album-add-save"]', (b) => { b.click(); b.click(); });
      await page.waitForFunction(() => !document.querySelector('[data-testid="album-add"]'), { timeout: 5000 });
      assert.deepEqual(ediciones, [{
        kind: "organizar",
        action: "organize",
        payload: { op: "move_songs", song_ids: ["S0000000000000003", "S0000000000000018"], folder_id: "F0000000000000002" },
      }]);
      // También se abre desde «···» del álbum.
      await openCollectionMenu(page);
      await pickMenu(page, "menu-album-add-songs");
      await waitVisible(page, "album-add");
      assert.deepEqual(await boton(), { text: "Añadir (0)", disabled: "true" });
    }),
  );

  prueba("Una canción subida a este navegador no se edita en GitHub", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await seedLocalSong(page, { id: "L0011223344556677", title: "Canción local de prueba" });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('html[data-ready="true"]');
      await openCollection(page, "#/locales");
      const opciones = await openRowMenu(page, "L0011223344556677");
      for (const opcion of ["Editar detalles", "Añadir a un álbum", "Cambiar portada"]) assert.equal(opciones.includes(opcion), false, opcion);
      assert.ok(opciones.includes("Borrar de este navegador"));
    }),
  );
});

// TODO(deuda-adr-0052, re-investigado 2026-12-19 2º intento): mismo blocker que el bloque anterior —
// los 3 subtests dependen de `saveEdit(...)` que falla por TimeoutError 5s esperando aria-disabled=false
// del botón "Guardar". Ver análisis extendido en el TODO del describe anterior.
describe("Ediciones pendientes (ADR-0027): se ven al momento, se confirman o se deshacen con aviso", () => {
  const SONG_3 = "S0000000000000003";
  const avisoEs = (page, text) => page.waitForFunction((t) => document.querySelector('[data-testid="toast"]')?.textContent === t, { timeout: 10000 }, text);
  // Revisa ya (como al volver la conexión) en lugar de esperar los 20 s de la primera revisión.
  const revisarAhora = (page) => page.evaluate(() => window.dispatchEvent(new Event("online")));
  const filaDe = (id) => `[data-testid="track-row"][data-song-id="${id}"]`;
  const tituloDe = (page, id) => page.$eval(`${filaDe(id)} .track-title`, (el) => el.textContent);

  prueba("Pendiente → confirmada: el título nuevo se ve con «Pendiente», sigue tras recargar y se confirma al llegar al catálogo", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      ediciones.length = 0;
      consultasEstado.length = 0;
      const base = catalogo.get("/data/songs.json");
      try {
        await openApp(page, server.url);
        await openCollection(page, FOLDER_A);
        await openRowMenu(page, SONG_3);
        await pickMenu(page, "menu-edit-song");
        await waitVisible(page, "edit-song");
        await fillField(await waitVisible(page, "edit-song-title"), "Charleston pendiente");
        await saveEdit(page, "edit-song-save");
        const numero = ultimaIncidencia;
        // Al momento: título nuevo con la marca «Pendiente» (texto) y el botón de Tu biblioteca.
        await page.waitForSelector(`${filaDe(SONG_3)} [data-testid="track-edit-pending"]`);
        assert.equal(await tituloDe(page, SONG_3), "Charleston pendiente");
        assert.equal(await page.$eval(`${filaDe(SONG_3)} [data-testid="track-edit-pending"]`, (el) => el.textContent), "Pendiente");
        assert.equal(await page.$eval(`${filaDe(SONG_3)} [data-testid="track-title"]`, (el) => el.getAttribute("aria-label")), "Reproducir Charleston pendiente (cambio pendiente de guardar)");
        assert.equal(await textOf(page, "sidebar-edits"), "1 cambio pendiente");
        // Tras recargar sigue pendiente (localStorage).
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector('html[data-ready="true"]');
        await openCollection(page, FOLDER_A);
        await page.waitForSelector(`${filaDe(SONG_3)} [data-testid="track-edit-pending"]`);
        assert.equal(await tituloDe(page, SONG_3), "Charleston pendiente");
        // Mientras el catálogo no lo refleja y el servidor dice «abierta», sigue pendiente.
        await revisarAhora(page);
        for (let espera = 0; espera < 50 && !consultasEstado.includes(numero); espera += 1) await new Promise((resolve) => setTimeout(resolve, 100));
        assert.ok(consultasEstado.includes(numero), `Se pregunta el estado de la incidencia ${numero}.`);
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.ok(await page.$(`${filaDe(SONG_3)} [data-testid="track-edit-pending"]`));
        // El workflow lo publica: el catálogo nuevo lo refleja y la marca desaparece con un aviso.
        const songs = JSON.parse(base.body).map((song) => (song.id === SONG_3 ? { ...song, title: "Charleston pendiente" } : song));
        catalogo.set("/data/songs.json", { body: JSON.stringify(songs), type: "application/json; charset=utf-8" });
        await revisarAhora(page);
        await avisoEs(page, "Ya está guardado: «Charleston pendiente».");
        await page.waitForFunction((sel) => document.querySelector(sel) && !document.querySelector(`${sel} [data-testid="track-edit-pending"]`), {}, filaDe(SONG_3));
        assert.equal(await tituloDe(page, SONG_3), "Charleston pendiente");
        assert.equal(await page.$('[data-testid="sidebar-edits"]'), null, "Sin pendientes no hay botón.");
        assert.equal(await page.evaluate(() => localStorage.getItem("reminiscencia.ediciones")), null);
        assert.equal(ediciones.length, 1);
      } finally {
        catalogo.set("/data/songs.json", base);
      }
    }),
  );

  prueba("Pendiente → error → deshecha: vuelve el nombre de antes, se avisa y «Reintentar» la reenvía", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      ediciones.length = 0;
      await openApp(page, server.url);
      await openCollection(page, FOLDER_A);
      await clickTestid(page, "collection-edit", "Editar detalles del álbum");
      await waitVisible(page, "edit-album");
      await fillField(await waitVisible(page, "edit-album-name"), "Álbum que falla");
      await saveEdit(page, "edit-album-save");
      const numero = ultimaIncidencia;
      await page.waitForFunction(() => document.querySelector('[data-testid="collection-title"]')?.textContent === "Álbum que falla");
      await waitVisible(page, "collection-edit-pending");
      assert.match(await textOf(page, "collection-edit-pending"), /^Pendiente/);
      // El workflow falla: la incidencia queda con la etiqueta «error».
      estadosEdicion.set(numero, "error");
      await revisarAhora(page);
      await avisoEs(page, "No se ha podido guardar «Álbum que falla». Inténtalo de nuevo.");
      await page.waitForFunction(() => document.querySelector('[data-testid="collection-title"]')?.textContent === "Álbum de prueba A");
      assert.equal(await page.$('[data-testid="collection-edit-pending"]'), null, "Se quita la vista optimista.");
      assert.equal(await textOf(page, "sidebar-edits"), "No se ha podido guardar 1 cambio");
      // La lista dice qué falló y deja reintentar.
      await clickTestid(page, "sidebar-edits", "cambios pendientes");
      await waitVisible(page, "edits-sheet");
      assert.equal(await page.$eval('[data-testid="edits-item"]', (el) => el.dataset.state), "error");
      assert.match(await textOf(page, "edits-item"), /«Álbum que falla».*Detalles del álbum.*No se ha podido guardar/);
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "edits-retry", "El foco empieza en «Reintentar».");
      await clickTestid(page, "edits-retry", "Reintentar");
      await page.waitForFunction(() => document.querySelector('[data-testid="edits-item"]')?.dataset.state === "pendiente");
      assert.equal(ediciones.length, 2);
      assert.deepEqual(ediciones[1].payload, ediciones[0].payload, "Reintentar envía la misma operación.");
      assert.notEqual(ultimaIncidencia, numero);
      await clickTestid(page, "edits-sheet-close", "Cerrar");
      await page.waitForFunction(() => document.querySelector('[data-testid="collection-title"]')?.textContent === "Álbum que falla");
      assert.equal(await textOf(page, "sidebar-edits"), "1 cambio pendiente");
    }),
  );

  prueba("Una edición igual a otra pendiente no se reenvía: «Ya está pendiente»", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      ediciones.length = 0;
      await openApp(page, server.url);
      for (let vez = 0; vez < 2; vez += 1) {
        await createMenu(page, VIEWPORTS.escritorio, "album");
        await waitVisible(page, "create-album");
        await fillField(await waitVisible(page, "create-album-name"), "Valses repetidos");
        await saveEdit(page, "create-album-save");
      }
      await avisoEs(page, "Ya está pendiente: «Valses repetidos».");
      assert.equal(ediciones.length, 1);
      // Crear un álbum no se puede previsualizar: sale en la lista de cambios pendientes.
      assert.equal(await textOf(page, "sidebar-edits"), "1 cambio pendiente");
      await clickTestid(page, "sidebar-edits", "cambios pendientes");
      await waitVisible(page, "edits-sheet");
      assert.match(await textOf(page, "edits-item"), /«Valses repetidos».*Álbum nuevo.*Pendiente/);
      assert.equal(await page.$('[data-testid="edits-retry"]'), null, "Una pendiente no se reintenta.");
    }),
  );
});

// TODO(deuda-adr-0052, re-investigado 2026-12-19 2º intento): mismo blocker — `saveEdit` TimeoutError
// en 3/4 subtests. El 4º ("Un álbum con números de pista...") no usa saveEdit y PASA en &lt;250ms, así que
// cuando se arregle saveEdit, este bloque es el más fácil de todos. Ver TODO del bloque "Editar" arriba.
describe("Álbumes: seleccionar varias y ordenar (ADR-0026)", () => {
  const casillas = (page) => page.$$eval('[data-testid="album-select-check"]', (boxes) => boxes.map((box) => [box.dataset.songId, box.checked]));
  const marcar = (page, songId) => page.click(`[data-testid="album-select-option"][data-song-id="${songId}"]`);
  const estado = (page, testid) => page.$eval(`[data-testid="${testid}"]`, (b) => b.getAttribute("aria-disabled"));

  prueba("Seleccionar: casillas, contador, todo o ninguna y «Quitar del álbum» con confirmación en UNA petición", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      ediciones.length = 0;
      await openApp(page, server.url);
      await openCollection(page, FOLDER_B);
      await clickTestid(page, "album-select", "Seleccionar");
      await waitVisible(page, "album-select-panel");
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "album-select-all", "El foco va a «Seleccionar todo».");
      assert.equal(await page.$('[data-testid="track-table"]'), null, "La tabla se cambia por la lista con casillas.");
      assert.equal(await textOf(page, "album-select-count"), "Ninguna canción elegida.");
      assert.equal(await estado(page, "album-select-remove"), "true");
      assert.equal(await estado(page, "album-select-move"), "true");
      const ids = (await casillas(page)).map(([id]) => id);
      assert.deepEqual(ids, Array.from({ length: 8 }, (_, i) => `S${String(i + 9).padStart(16, "0")}`));
      // Se marcan en desorden: la petición va en el orden del álbum.
      await marcar(page, "S0000000000000012");
      await marcar(page, "S0000000000000010");
      assert.equal(await textOf(page, "album-select-count"), "2 canciones elegidas.");
      assert.equal(await estado(page, "album-select-remove"), "false");
      await clickTestid(page, "album-select-all", "Seleccionar todo");
      assert.equal(await textOf(page, "album-select-count"), "8 canciones elegidas.");
      assert.ok((await casillas(page)).every(([, on]) => on));
      assert.equal(await estado(page, "album-select-all"), "true");
      await clickTestid(page, "album-select-none", "Ninguna");
      assert.equal(await textOf(page, "album-select-count"), "Ninguna canción elegida.");
      assert.ok((await casillas(page)).every(([, on]) => !on));
      await marcar(page, "S0000000000000012");
      await marcar(page, "S0000000000000010");
      // Cancelar en la confirmación no envía nada y la selección sigue.
      await clickTestid(page, "album-select-remove", "Quitar del álbum");
      await waitVisible(page, "album-remove-many");
      assert.equal(await textOf(page, "album-remove-many-text"),
        "¿Quitar 2 canciones de «Álbum de prueba B»? Siguen en la biblioteca; solo dejan de estar en este álbum.");
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "album-remove-many-cancel");
      await clickTestid(page, "album-remove-many-cancel", "Cancelar");
      await page.waitForFunction(() => !document.querySelector('[data-testid="album-remove-many"]'));
      assert.equal(ediciones.length, 0);
      assert.equal(await textOf(page, "album-select-count"), "2 canciones elegidas.");
      // Confirmar: una sola petición move_songs con folder_id null y se sale del modo.
      await clickTestid(page, "album-select-remove", "Quitar del álbum");
      await waitVisible(page, "album-remove-many");
      await saveEdit(page, "album-remove-many-save");
      assert.deepEqual(ediciones, [{
        kind: "organizar", action: "organize",
        payload: { op: "move_songs", song_ids: ["S0000000000000010", "S0000000000000012"], folder_id: null },
      }]);
      await waitVisible(page, "album-select");
      assert.equal(await page.$('[data-testid="album-select-panel"]'), null);
    }),
  );

  prueba("Seleccionar: «Mover a otro álbum» elige el álbum y envía UNA petición; «Cancelar» sale sin enviar", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      ediciones.length = 0;
      await openApp(page, server.url);
      await openCollection(page, FOLDER_B);
      // También desde «···».
      await openCollectionMenu(page);
      await pickMenu(page, "menu-album-select");
      await waitVisible(page, "album-select-panel");
      await clickTestid(page, "album-select-cancel", "Cancelar");
      await waitVisible(page, "album-select");
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "album-select", "El foco vuelve a «Seleccionar».");
      await clickTestid(page, "album-select", "Seleccionar");
      await marcar(page, "S0000000000000015");
      await marcar(page, "S0000000000000009");
      await clickTestid(page, "album-select-move", "Mover a otro álbum");
      await waitVisible(page, "album-move-many");
      // El álbum actual no se ofrece.
      const destinos = await page.$$eval('[data-testid="album-move-many-option"]', (rows) => rows.map((row) => row.dataset.folderId));
      assert.deepEqual(destinos.sort(), ["F0000000000000001", "F0000000000000003"]);
      assert.equal(await estado(page, "album-move-many-save"), "true", "Sin álbum elegido no se puede mover.");
      await page.click('[data-testid="album-move-many-option"][data-folder-id="F0000000000000001"]');
      await saveEdit(page, "album-move-many-save");
      assert.deepEqual(ediciones, [{
        kind: "organizar", action: "organize",
        payload: { op: "move_songs", song_ids: ["S0000000000000009", "S0000000000000015"], folder_id: "F0000000000000001" },
      }]);
      assert.equal(await page.$('[data-testid="album-select-panel"]'), null);
      // Al cambiar de página no se queda en modo Seleccionar.
      await clickTestid(page, "album-select", "Seleccionar");
      await openCollection(page, FOLDER_A);
      await openCollection(page, FOLDER_B);
      assert.equal(await page.$('[data-testid="album-select-panel"]'), null);
    }),
  );

  prueba("Ordenar canciones: subir y bajar con el teclado, se anuncia y «Guardar orden» envía UNA petición order_album completa", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      ediciones.length = 0;
      await openApp(page, server.url);
      await openCollection(page, FOLDER_A);
      const opciones = await openCollectionMenu(page);
      assert.ok(opciones.includes("Ordenar canciones"), opciones.join(", "));
      await pickMenu(page, "menu-album-order");
      await waitVisible(page, "album-order");
      const orden = () => page.$$eval('[data-testid="album-order-row"]', (rows) => rows.map((row) => row.dataset.songId));
      const ids = Array.from({ length: 8 }, (_, i) => `S${String(i + 1).padStart(16, "0")}`);
      assert.deepEqual(await orden(), ids);
      assert.equal(await estado(page, "album-order-save"), "true", "Sin cambios no se guarda.");
      assert.equal(await textOf(page, "album-order-save-status"), "Sube o baja alguna canción para cambiar el orden.");
      // El primer «Subir» está desactivado; el foco empieza en «Bajar» de la primera.
      assert.equal(await page.$eval('[data-testid="album-order-up"]', (b) => b.getAttribute("aria-disabled")), "true");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Bajar «Canción de prueba 01»");
      await page.keyboard.press("Enter");
      assert.deepEqual((await orden()).slice(0, 2), [ids[1], ids[0]]);
      assert.equal(await textOf(page, "album-order-live"), "«Canción de prueba 01» ahora es la 2 de 8.");
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Bajar «Canción de prueba 01»", "El foco sigue en el mismo botón.");
      // La séptima baja al final; en el borde, el foco pasa al otro botón.
      await page.click(`[data-testid="album-order-down"][data-song-id="${ids[6]}"]`);
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Subir «Canción de prueba 07»");
      // Un botón desactivado no mueve nada.
      await page.click(`[data-testid="album-order-down"][data-song-id="${ids[6]}"]`);
      const nuevo = [ids[1], ids[0], ids[2], ids[3], ids[4], ids[5], ids[7], ids[6]];
      assert.deepEqual(await orden(), nuevo);
      await saveEdit(page, "album-order-save");
      assert.deepEqual(ediciones, [{ kind: "organizar", action: "organize", payload: { op: "order_album", folder_id: ALBUM_A_ID, song_ids: nuevo } }]);
      // En el álbum vacío no hay «Seleccionar».
      await openCollection(page, "#/album/F0000000000000003");
      assert.equal(await page.$('[data-testid="album-select"]'), null);
    }),
  );

  prueba("Un álbum con números de pista se ve en ese orden, también en «Ordenar canciones»", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      const base = catalogo.get("/data/songs.json");
      const songs = JSON.parse(base.body).map((song) => {
        const index = Number(song.id.slice(1));
        // Álbum A al revés (8 → 1); la 3, sin número (catálogo a medias): va al final.
        if (song.folder_id === ALBUM_A_ID && index !== 3) return { ...song, track: 9 - index };
        return song;
      });
      catalogo.set("/data/songs.json", { body: JSON.stringify(songs), type: "application/json; charset=utf-8" });
      try {
        await openApp(page, server.url);
        await openCollection(page, FOLDER_A);
        const filas = await page.$$eval('[data-testid="track-row"]', (rows) => rows.map((row) => row.dataset.songId.slice(-2)));
        assert.deepEqual(filas, ["08", "07", "06", "05", "04", "02", "01", "03"]);
        await openCollectionMenu(page);
        await pickMenu(page, "menu-album-order");
        await waitVisible(page, "album-order");
        const orden = await page.$$eval('[data-testid="album-order-row"]', (rows) => rows.map((row) => row.dataset.songId.slice(-2)));
        assert.deepEqual(orden, filas, "«Ordenar canciones» parte del orden que se ve.");
      } finally {
        catalogo.set("/data/songs.json", base);
      }
    }),
  );
});

// TODO(deuda-adr-0052-ampliacion-2026-11-26, investigado 2026-12-19): ESTE es el único bloque que REQUIERE
// cambios de fixtures reales (no solo UI). Los tests mockean /api/subir por trozos, pero el cliente nuevo usa:
//   1) POST /api/upload/presigned → { uploadUrl, uploadId }
//   2) PUT <uploadUrl> con el Opus → 200
//   3) POST /api/upload/complete body { uploadId, size_bytes } → { sha256 }
//   4) POST /api/buzon/publish body { songs: [{ sha256, title, artist, ... }] } → { ok, version, event }
// El helper `fakeUploadFunction` del servidor de pruebas (funcional.e2e.mjs:40-64) necesita rewrite completo
// para los 4 endpoints. Trabajo estimado: 2-3h. NO requiere cambios de código de producción.
describe("Subir canciones", () => {
  const ESTADOS_EN_MARCHA = ["cola", "convirtiendo", "subiendo"];

  // Publica en data/songs.json del servidor de pruebas una canción nueva (como haría el workflow buzon).
  function publicar(...nuevas) {
    const songs = JSON.parse(cancionesBase);
    for (const { id, title } of nuevas) {
      songs.push({ id, title, artist: "", year: null, tags: [], folder_id: null, duration_s: 1.5, license: "Dato ficticio para pruebas automáticas", audio: `audio/${id}.opus` });
      catalogo.set(`/audio/${id}.opus`, catalogo.get("/audio/S0000000000000001.opus"));
    }
    catalogo.set("/data/songs.json", { body: JSON.stringify(songs), type: "application/json; charset=utf-8" });
  }

  function restaurarCatalogo() {
    catalogo.set("/data/songs.json", { body: cancionesBase, type: "application/json; charset=utf-8" });
  }

  // Comprobación de songs.json cada 0,2 s en lugar de cada 15 s (solo en la prueba) y registro de cada texto de estado.
  async function prepararPagina(page) {
    await page.evaluateOnNewDocument(() => {
      const original = window.setTimeout;
      window.setTimeout = function (fn, ms, ...rest) {
        return original.call(window, fn, ms === 15000 ? 200 : ms, ...rest);
      };
      window.__estados = [];
      new MutationObserver(() => {
        for (const node of document.querySelectorAll('[data-testid="upload-item-status"]')) {
          const text = `${node.closest("li").querySelector('[data-testid="upload-item-name"]').textContent}: ${node.textContent}`;
          if (window.__estados.at(-1) !== text && !window.__estados.includes(text)) window.__estados.push(text);
        }
      }).observe(document, { subtree: true, childList: true, characterData: true });
    });
  }

  async function wavFiles(names) {
    const dir = await mkdtemp(join(tmpdir(), "reminiscencia-e2e-"));
    const paths = [];
    for (const name of names) {
      const path = join(dir, name);
      await writeFile(path, wavTone(1.5));
      paths.push(path);
    }
    return paths;
  }

  // Elige los archivos en la hoja; con wait, espera a que todos hayan salido de la conversión y el envío.
  async function uploadWavs(page, names, { wait = true } = {}) {
    const paths = await wavFiles(names);
    const soporte = await opusUnsupportedText(page);
    assert.equal(soporte, "", `Este Chrome no convierte a Opus: ${soporte}`);
    const input = await page.$('[data-testid="upload-file-input"]');
    await input.uploadFile(...paths);
    if (wait) await waitRows(page, names.length);
  }

  async function waitRows(page, count) {
    await page.waitForFunction((total, enMarcha) => {
      const rows = [...document.querySelectorAll('[data-testid="upload-item"]')];
      return rows.length === total && rows.every((row) => !enMarcha.includes(row.dataset.state));
    }, { timeout: 60000 }, count, ESTADOS_EN_MARCHA);
  }

  const filas = (page) => page.$$eval('[data-testid="upload-item"]', (rows) => rows.map((row) => [
    row.dataset.state,
    row.querySelector('[data-testid="upload-item-name"]').textContent,
    row.querySelector('[data-testid="upload-item-status"]').textContent,
  ]));

  const waitState = (page, name, state, timeout = 30000) => page.waitForFunction((n, st) => [...document.querySelectorAll('[data-testid="upload-item"]')]
    .some((row) => row.querySelector('[data-testid="upload-item-name"]').textContent === n && row.dataset.state === st), { timeout }, name, state);

  const toastText = (page, text) => page.waitForFunction((t) => document.querySelector('[data-testid="toast"]')?.textContent === t, { timeout: 30000 }, text);

  prueba("Una sola opción: convierte cada archivo a Opus y lo sube a /api/subir (hasta dos a la vez, con un UUID v7 en el orden de la cola), con cada paso a la vista", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      subidas.length = 0;
      restaurarCatalogo();
      await prepararPagina(page);
      await openApp(page, server.url);
      await openUpload(page, VIEWPORTS.escritorio);
      // Sin elección «Solo en este navegador / Para todos» y sin casilla: solo el texto fijo de derechos.
      assert.equal(await page.$('[data-testid^="upload-option-"]'), null);
      assert.equal(await page.$('[data-testid="upload-sheet"] input[type="checkbox"]'), null);
      assert.equal(await textOf(page, "upload-rights"), "Al subir, declaras que tienes derecho a publicar estos archivos.");
      assert.equal(await isVisible(page, "upload-local"), false, "sin canciones locales no se muestra su lista");

      await uploadWavs(page, ["Tono de prueba.wav", "Mi canción.wav"]);

      // Hasta dos archivos a la vez (ADR-0030): pueden llegar en cualquier orden, pero el UUID v7 de cada uno sigue el
      // orden de la cola, que es el que usa el buzón.
      const porId = [...subidas].sort((a, b) => (a.id < b.id ? -1 : 1));
      assert.deepEqual(porId.map((item) => [item.name, item.index, item.total, item.type]), [
        ["Tono de prueba.wav", 0, 1, "audio/ogg"],
        ["Mi canción.wav", 0, 1, "audio/ogg"],
      ]);
      assert.notEqual(subidas[0].id, subidas[1].id, "un id de subida por archivo");
      for (const item of subidas) {
        assert.match(item.id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.equal(item.body.subarray(0, 4).toString("latin1"), "OggS", "el cuerpo ya es Ogg Opus");
        assert.equal(item.body.subarray(28, 36).toString("latin1"), "OpusHead");
        assert.ok(item.body.length < 64 * 1024, `1,5 s de Opus pesa poco (${item.body.length} bytes)`);
      }
      await waitState(page, "Mi canción.wav", "publicandose");
      assert.deepEqual(await filas(page), [
        ["publicandose", "Tono de prueba.wav", "Publicándose…"],
        ["publicandose", "Mi canción.wav", "Publicándose…"],
      ]);
      assert.equal(await textOf(page, "upload-summary"), "0 de 2 publicadas");
      const estados = await page.evaluate(() => window.__estados.filter((text) => text.startsWith("Tono de prueba.wav")));
      // ADR-0052 (2026-11-26): el buzón escribe directo a R2 vía el Worker; «Guardada en GitHub» pasó a «Guardada en R2».
      for (const paso of ["En cola", "Convirtiendo a Opus…", "Guardada en R2", "Publicándose…"]) {
        assert.ok(estados.includes(`Tono de prueba.wav: ${paso}`), `pasa por «${paso}»: ${estados.join(" | ")}`);
      }
      assert.ok(estados.some((text) => /^Tono de prueba\.wav: Subiendo… \d+\u00a0%$/.test(text)), `pasa por «Subiendo… N %»: ${estados.join(" | ")}`);
      // El nombre largo se corta con elipsis y entero va en title.
      assert.equal(await page.$eval('[data-testid="upload-item-name"]', (node) => [node.title, getComputedStyle(node).textOverflow].join("|")), "Tono de prueba.wav|ellipsis");
      // Mientras se publican, una copia local en este navegador (se borra al publicarse).
      assert.equal(await countLocalSongs(page), 2);
    }),
  );

  prueba("«Escuchar» de YouTube suena en el reproductor de siempre, sin ventana de vídeo: con el principio, luego entera, luego la de la biblioteca, y después siguen las demás", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      const TEMA = "Tema de YouTube uno";
      const PUBLICADA = "S00000000000000bb";
      const cancionDelCorazon = (id) => page.waitForFunction((patron) => {
        const corazon = document.querySelector('[data-testid="player-like"]');
        return new RegExp(`^like:player-like:${patron}$`).test(corazon?.dataset.key ?? "") && corazon.getAttribute("aria-pressed") === "true";
      }, { timeout: 30000 }, id);
      const sonando = () => page.evaluate(() => { const audio = document.getElementById("audio"); return { src: audio.src, t: audio.currentTime, paused: audio.paused }; });
      subidas.length = 0;
      restaurarCatalogo();
      await prepararPagina(page);
      await simularConversor(page);
      await openApp(page, server.url);
      await waitServiceWorker(page);
      await page.evaluate(() => { window.__sinRecargar = true; });
      await search(page, "cancion inexistente zzqx");
      await waitVisible(page, "youtube-results", { context: "resultados de YouTube" });
      await page.$eval('[data-testid="youtube-listen"]', (el) => el.click());
      await page.waitForFunction(() => document.querySelector('[data-testid="youtube-listen"]').textContent === "Preparando…"
        && /Sonará sola en cuanto esté lista\.$/.test(document.querySelector('[data-testid="youtube-status"]').textContent));

      // Ha llegado un cuarto de la canción: ya suena, en la barra de abajo y sin abrir ningún vídeo.
      await waitPlaying(page, TEMA);
      await page.waitForFunction(() => document.getElementById("audio").currentTime > 0.4, { timeout: 10000 });
      assert.equal(await textOf(page, "player-artist"), "Artista Uno");
      assert.equal(await textOf(page, "player-duration"), "2:00", "la duración es la de la canción, no la de lo que ha llegado");
      assert.equal(await textOf(page, "youtube-listen"), "Escuchar");
      assert.deepEqual([page.frames().length, await page.evaluate(() => document.querySelectorAll("iframe, video, object, embed").length)], [1, 0]);
      await clickTestid(page, "player-like", "Me gusta");
      const principio = await sonando();
      assert.match(principio.src, /^blob:/);

      // Llega el resto: sigue por donde iba.
      await page.evaluate(() => window.__conversor.soltar());
      await page.waitForFunction((src) => document.getElementById("audio").src !== src && !document.getElementById("audio").paused, { timeout: 10000 }, principio.src);
      await page.waitForFunction((t) => document.getElementById("audio").currentTime > t, { timeout: 10000 }, principio.t);
      const entera = await sonando();
      assert.ok(entera.t < principio.t + 6, `sigue desde donde iba (${principio.t} → ${entera.t})`);
      assert.equal(await textOf(page, "player-title"), TEMA);

      // Al guardarse la copia y al publicarse, el reproductor pasa a tener esa canción (con su «Me gusta»), sin cortarse.
      await cancionDelCorazon("L[0-9a-f]{16}");
      publicar({ id: PUBLICADA, title: TEMA });
      await toastText(page, `“${TEMA}” ya está en la biblioteca`);
      await cancionDelCorazon(PUBLICADA);
      const publicada = await sonando();
      assert.deepEqual([publicada.src, publicada.paused], [entera.src, false]);

      // Y no se para ahí: después van las demás de la biblioteca. Al volver a pulsar «Escuchar» no se descarga otra vez.
      await clickTestid(page, "player-next", "siguiente");
      await waitPlaying(page, testSong(1));
      await page.$eval('[data-testid="youtube-listen"]', (el) => el.click());
      await waitPlaying(page, TEMA);
      assert.match((await sonando()).src, new RegExp(`/audio/${PUBLICADA}\\.opus$`));
      assert.deepEqual(await page.evaluate(() => [window.__conversor.convert, window.__sinRecargar]), [1, true]);
      restaurarCatalogo();
    }),
  );

  prueba("La canción sale ya en la biblioteca y suena; al publicarse se sustituye por la pública sin recargar ni cortar", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      subidas.length = 0;
      restaurarCatalogo();
      await prepararPagina(page);
      await openApp(page, server.url);
      await waitServiceWorker(page);
      await page.evaluate(() => { window.__sinRecargar = true; });
      await openUpload(page, VIEWPORTS.escritorio);
      await uploadWavs(page, ["Tono nuevo.wav"]);
      assert.equal(await textOf(page, "upload-indicator"), "Publicándose 1 canción");
      await page.keyboard.press("Escape");
      await waitHidden(page, "upload-sheet");

      // «Tus subidas» en Tu biblioteca, «Todas las canciones» y «Añadidas recientemente», con «Publicándose…».
      const biblioteca = await page.$$eval('[data-testid="sidebar-list"] .library-item', (items) => items.map((item) => item.textContent));
      assert.ok(biblioteca.some((text) => /Tus subidas/.test(text) && /Publicándose…/.test(text)), biblioteca.join(" | "));
      await openCollection(page, "#/canciones");
      const fila = await page.waitForSelector('[data-testid="track-row"]:has([data-testid="track-pending"])');
      assert.match(await fila.evaluate((row) => row.textContent), /Tono nuevo.*Publicándose…/);
      const localId = await fila.evaluate((row) => row.dataset.songId);
      assert.match(localId, /^L[0-9a-f]{16}$/);
      await openCollection(page, "#/subidas");
      await playRow(page, 0);
      assert.match((await audioState(page)).src, new RegExp(`/audio/${localId}\\.opus$`));
      await page.waitForFunction(() => document.getElementById("audio").currentTime > 0.2, { timeout: 10000 });

      publicar({ id: "S00000000000000aa", title: "Tono nuevo" });
      await toastText(page, "“Tono nuevo” ya está en la biblioteca");
      // Sigue sonando la misma fuente: no se corta.
      const estado = await audioState(page);
      assert.equal(estado.paused, false);
      assert.match(estado.src, new RegExp(`/audio/${localId}\\.opus$`));
      assert.equal(await page.evaluate(() => window.__sinRecargar), true, "sin recargar la página");
      assert.equal(await isVisible(page, "upload-indicator", 500), false);
      await openCollection(page, "#/canciones");
      await page.waitForSelector('[data-testid="track-row"][data-song-id="S00000000000000aa"]');
      assert.equal(await page.$('[data-testid="track-pending"]'), null, "ya no lleva «Publicándose…»");
      assert.equal(await page.$('[data-testid="sidebar-list"] [data-context="subidas"]'), null, "«Tus subidas» se va al quedar vacía");
      // La copia local se borra en cuanto deja de sonar (al poner otra canción).
      await playRow(page, 0);
      await page.waitForFunction(async () => {
        const db = await new Promise((resolve) => { const r = indexedDB.open("reminiscencia-audio-local"); r.onsuccess = () => resolve(r.result); });
        const count = await new Promise((resolve) => { const r = db.transaction("pistas").objectStore("pistas").count(); r.onsuccess = () => resolve(r.result); });
        db.close();
        return count === 0;
      }, { timeout: 10000, polling: 200 });

      await openUpload(page, VIEWPORTS.escritorio);
      assert.deepEqual(await filas(page), [["publicada", "Tono nuevo.wav", "Publicada"]]);
      assert.equal(await textOf(page, "upload-summary"), "1 de 1 publicada");
      await clickTestid(page, "upload-item-play", "Reproducir");
      await page.waitForFunction(() => /\/audio\/S00000000000000aa\.opus$/.test(document.getElementById("audio").src), { timeout: 10000 });
      restaurarCatalogo();
    }),
  );

  prueba("Un error del servidor se muestra en su archivo, no para los demás y «Reintentar» la vuelve a subir", () =>
    withPage(browser, VIEWPORTS.telefono, async (page) => {
      subidas.length = 0;
      fallidasUnaVez.clear();
      restaurarCatalogo();
      await prepararPagina(page);
      await openApp(page, server.url);
      await openUpload(page, VIEWPORTS.telefono);
      await uploadWavs(page, ["Este se cae una-vez.wav", "Este sube.wav"]);
      assert.deepEqual(subidas.map((item) => item.name), ["Este se cae una-vez.wav", "Este sube.wav"]);
      await waitState(page, "Este sube.wav", "publicandose");
      assert.deepEqual(await filas(page), [
        ["error", "Este se cae una-vez.wav", "Error: El archivo no es Ogg Opus."],
        ["publicandose", "Este sube.wav", "Publicándose…"],
      ]);
      assert.equal(await textOf(page, "upload-summary"), "0 de 2 publicadas · 1 con error");
      assert.equal(await page.$eval('[data-testid="upload-live"]', (node) => node.getAttribute("aria-live")), "polite");

      await clickTestid(page, "upload-item-retry", "Reintentar");
      // El botón desaparece y el foco pasa a su fila (no se pierde en el documento).
      assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "upload-item");
      await waitState(page, "Este se cae una-vez.wav", "publicandose");
      assert.deepEqual(subidas.map((item) => item.name), ["Este se cae una-vez.wav", "Este sube.wav", "Este se cae una-vez.wav"]);

      publicar({ id: "S00000000000000b1", title: "Este se cae una-vez" }, { id: "S00000000000000b2", title: "Este sube" });
      await waitState(page, "Este se cae una-vez.wav", "publicada");
      await waitState(page, "Este sube.wav", "publicada");
      assert.equal(await textOf(page, "upload-summary"), "2 de 2 publicadas");
      assert.match(await page.$eval('[data-testid="upload-live"]', (node) => node.textContent), /Publicada/);
      restaurarCatalogo();
    }),
  );

  prueba("Al cerrar la hoja con una subida a medias, sigue: indicador en la barra lateral, aviso y biblioteca al día sin recargar", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      subidas.length = 0;
      restaurarCatalogo();
      await prepararPagina(page);
      await openApp(page, server.url);
      await page.evaluate(() => { window.__sinRecargar = true; });
      await openUpload(page, VIEWPORTS.escritorio);
      await uploadWavs(page, ["Canción lenta.wav"], { wait: false });
      await page.waitForFunction(() => ["convirtiendo", "subiendo"].includes(document.querySelector('[data-testid="upload-item"]')?.dataset.state), { timeout: 30000 });
      await clickTestid(page, "upload-sheet-close", "Cerrar la hoja");
      await waitHidden(page, "upload-sheet");
      assert.equal(await textOf(page, "upload-indicator"), "Publicándose 1 canción");
      // Lo que queda por comprobar se guarda en localStorage.
      await page.waitForFunction(() => JSON.parse(localStorage.getItem("reminiscencia.subidas") ?? "{}").items?.some((item) => item.state === "guardada" || item.state === "publicandose"), { timeout: 30000 });
      assert.deepEqual(subidas.map((item) => item.name), ["Canción lenta.wav"]);

      publicar({ id: "S00000000000000c1", title: "Canción lenta" });
      await toastText(page, "“Canción lenta” ya está en la biblioteca");
      assert.equal(await isVisible(page, "upload-indicator", 500), false);
      await openCollection(page, "#/canciones");
      await page.waitForSelector('[data-testid="track-row"][data-song-id="S00000000000000c1"]');
      assert.equal(await page.evaluate(() => window.__sinRecargar), true, "sin recargar la página");
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("reminiscencia.subidas") ?? "null")), null, "ya no queda nada pendiente");
      restaurarCatalogo();
    }),
  );

  // Lo que se ve de las subidas: cada fila con su etiqueta y si va en verde, la barra lateral, el botón y lo guardado.
  const subidasALaVista = (page) => page.evaluate((verde) => ({
    filas: [...document.querySelectorAll('[data-testid="track-row"]')].map((row) => {
      const badge = row.querySelector('[data-testid="track-pending"]');
      return [row.querySelector(".track-title").textContent, badge?.textContent ?? null, badge ? getComputedStyle(badge).backgroundColor === verde : null];
    }),
    lateral: Boolean(document.querySelector('[data-testid="sidebar-list"] [data-context="subidas"]')),
    boton: Boolean(document.querySelector('[data-testid="uploads-clear-all"]')),
    guardado: localStorage.getItem("reminiscencia.subidas"),
  }), GREEN);
  const recargar = async (page) => {
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('html[data-ready="true"]');
  };

  for (const [nombre, viewport] of [["escritorio", VIEWPORTS.escritorio], ["teléfono", VIEWPORTS.telefono]]) {
    prueba(`«Vaciar historial» (${nombre}): pregunta con la ventana de la app, quita las subidas sin publicar y no toca nada más`, () =>
      withPage(browser, viewport, async (page) => {
        restaurarCatalogo();
        const nativas = [];
        page.on("dialog", async (dialog) => { nativas.push(dialog.message()); await dialog.dismiss(); });
        await openApp(page, server.url);
        await seedLocalSong(page, { id: "L0000000000000001", title: "Se cortó", pending: true });
        await seedLocalSong(page, { id: "L0000000000000002", title: "Tarda mucho", pending: true });
        await seedLocalSong(page, { id: "L0000000000000003", title: "En marcha", pending: true });
        await seedLocalSong(page, { id: "L00000000000000aa", title: "Solo está aquí" });
        await page.evaluate(() => {
          const item = (n, title, state, savedAt) => ({ key: `k${n}`, name: `${title}.wav`, title, state, savedAt, localId: `L000000000000000${n}`, knownIds: [], error: null, createdAt: 1 });
          localStorage.setItem("reminiscencia.subidas", JSON.stringify({ version: 1, items: [
            item(1, "Se cortó", "error", null), item(2, "Tarda mucho", "tarde", Date.now() - 20 * 60_000), item(3, "En marcha", "publicandose", Date.now()),
          ] }));
        });
        await recargar(page);
        // Algo sonando de la biblioteca: vaciar no lo corta.
        await openCollection(page, FOLDER_A);
        await playRow(page, 0);
        await openCollection(page, "#/subidas");
        const antes = await subidasALaVista(page);
        assert.deepEqual([antes.lateral, antes.boton], [true, true]);
        // En verde, solo lo que está en marcha de verdad.
        assert.deepEqual([...antes.filas].sort(), [["En marcha", "Publicándose…", true], ["Se cortó", "No se ha podido subir", false], ["Tarda mucho", "Sin publicar", false]]);
        const boton = await page.$('[data-testid="uploads-clear-all"]');
        assert.equal(await boton.evaluate((node) => node.getAttribute("aria-label")), "Vaciar historial de subidas en este navegador");
        assert.ok((await boton.boundingBox()).height >= (viewport.width < 768 ? 44 : 32), "se puede pulsar con el dedo");

        await clickTestid(page, "uploads-clear-all", "Vaciar historial");
        const texto = await textOf(page, "confirm");
        assert.match(texto, /Vaciar historial/);
        assert.match(texto, /Las 3 canciones sin publicar se quitan de este navegador y no se publicarán\. Las que ya están en tu biblioteca no se tocan\./);
        assert.deepEqual((await wcagViolations(page)).filter((violation) => ["serious", "critical"].includes(violation.impacto)), []);
        await capture(page, `vaciar-historial-${nombre}`);
        await clickTestid(page, "confirm-cancel", "Cancelar");
        await waitHidden(page, "confirm");
        assert.deepEqual(await subidasALaVista(page), antes, "cancelar no cambia nada");
        assert.equal(await countLocalSongs(page), 4);

        await clickTestid(page, "uploads-clear-all", "Vaciar historial");
        await clickTestid(page, "confirm-ok", "Vaciar");
        await toastText(page, "Se ha vaciado el historial de subidas.");
        assert.deepEqual(await subidasALaVista(page), { filas: [], lateral: false, boton: false, guardado: null });
        await page.waitForFunction(() => new Promise((resolve) => {
          const request = indexedDB.open("reminiscencia-audio-local");
          request.onsuccess = () => {
            const all = request.result.transaction("pistas").objectStore("pistas").getAllKeys();
            all.onsuccess = () => { request.result.close(); resolve(all.result.join() === "L00000000000000aa"); };
          };
        }), { timeout: 5000 });
        assert.equal((await audioState(page)).paused, false, "la música sigue");
        // El botón ya no está: el foco pasa al título.
        await page.waitForFunction(() => document.activeElement?.matches("#view h1"), { timeout: 5000 });

        await recargar(page);
        await openCollection(page, "#/locales");
        assert.deepEqual((await subidasALaVista(page)).filas.map(([title]) => title), ["Solo está aquí"]);
        assert.equal((await subidasALaVista(page)).lateral, false, "no vuelve al recargar");
        assert.deepEqual(nativas, [], "ninguna ventana del navegador");
      }),
    );
  }

  const DESCARTAR = "/api/admin/rescate/descartar";
  for (const [caso, responde] of [["se tira del servidor lo que llegó", true], ["si el servidor no responde, se dice", false]]) {
    prueba(`«Vaciar historial» con una subida en marcha: no vuelve a la lista y ${caso}`, () =>
      withPage(browser, VIEWPORTS.escritorio, async (page) => {
        subidas.length = 0;
        restaurarCatalogo();
        const tiradas = [];
        // Sin la función, el servidor de pruebas contesta 404 sin la cabecera del Worker: no vale como «ya no estaba».
        if (responde) {
          funciones.set(DESCARTAR, async ({ method, headers, query }) => {
            tiradas.push([method, headers["x-auth"], query.get("uploadId")]);
            return { json: { ok: true }, headers: { "X-Reminiscencia-Api": "1" } };
          });
        }
        try {
          await page.evaluateOnNewDocument(() => localStorage.setItem("reminiscencia.auth", "clave-de-prueba"));
          await openApp(page, server.url);
          await openUpload(page, VIEWPORTS.escritorio);
          await uploadWavs(page, ["Canción lenta.wav"], { wait: false });
          await page.waitForFunction(() => document.querySelector('[data-testid="upload-item"]')?.dataset.state === "subiendo", { timeout: 30000 });
          while (subidas.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
          await clickTestid(page, "upload-sheet-close", "Cerrar la hoja");
          await waitHidden(page, "upload-sheet");
          await openCollection(page, "#/subidas");
          assert.deepEqual((await subidasALaVista(page)).filas, [["Canción lenta", "Publicándose…", true]]);

          await clickTestid(page, "uploads-clear-all", "Vaciar historial");
          assert.match(await textOf(page, "confirm"), /La canción sin publicar se quita de este navegador y no se publicará\./);
          await clickTestid(page, "confirm-ok", "Vaciar");
          await toastText(page, "Se ha vaciado el historial de subidas.");
          assert.deepEqual(tiradas, [], "aún se está enviando");
          const vacio = { filas: [], lateral: false, boton: false, guardado: null };
          assert.deepEqual(await subidasALaVista(page), vacio);
          assert.equal(await isVisible(page, "upload-indicator", 100), false);

          // El envío acaba después: se tira, y ni la fila ni la copia vuelven.
          if (responde) {
            for (let espera = 0; tiradas.length === 0 && espera < 200; espera += 1) await new Promise((resolve) => setTimeout(resolve, 50));
            assert.deepEqual(tiradas, [["POST", "clave-de-prueba", subidas[0].id]]);
            assert.equal(await page.$eval('[data-testid="toast"]', (node) => /no responde/.test(node.textContent)), false);
          } else {
            await toastText(page, "El servidor no responde: alguna de las canciones que has quitado aún podría publicarse.");
          }
          assert.deepEqual(await subidasALaVista(page), vacio);
          assert.equal(await countLocalSongs(page), 0);
          assert.equal(subidas.length, 1);
        } finally {
          funciones.delete(DESCARTAR);
        }
      }),
    );
  }

  prueba("Un ZIP con subcarpetas, __MACOSX y otros archivos, mezclado con una suelta y un ZIP dañado: cada canción sube y se publica en su grupo", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      subidas.length = 0;
      restaurarCatalogo();
      await prepararPagina(page);
      await openApp(page, server.url);
      await openUpload(page, VIEWPORTS.escritorio);
      assert.match(await page.$eval('[data-testid="upload-file-input"]', (input) => input.accept), /\.zip/);

      const dir = await mkdtemp(join(tmpdir(), "reminiscencia-e2e-zip-"));
      const album = join(dir, "Álbum de prueba.zip");
      await writeFile(album, buildZip([
        { path: "Disco/", data: [] },
        { path: "Disco/01 Vals del zip.wav", data: wavTone(1.5), method: 8 },
        { path: "Disco/Cara B/02 Copla del zip.wav", data: wavTone(1.5), method: 0 },
        { path: "__MACOSX/Disco/._01 Vals del zip.wav", data: Buffer.from("metadatos") },
        { path: "Disco/portada.jpg", data: Buffer.from("no es audio") },
      ]));
      const roto = join(dir, "Roto.zip");
      await writeFile(roto, Buffer.from("esto no es un ZIP de verdad"));
      const [suelta] = await wavFiles(["Suelta del zip.wav"]);
      const soporte = await opusUnsupportedText(page);
      assert.equal(soporte, "", `Este Chrome no convierte a Opus: ${soporte}`);
      const input = await page.$('[data-testid="upload-file-input"]');
      await input.uploadFile(album, suelta, roto);
      await waitRows(page, 4);

      // Solo se envía el Opus de cada canción, de una en una y con su nombre base: el ZIP nunca.
      assert.deepEqual(subidas.map((item) => [item.name, item.index, item.total]), [
        ["01 Vals del zip.wav", 0, 1],
        ["02 Copla del zip.wav", 0, 1],
        ["Suelta del zip.wav", 0, 1],
      ]);
      for (const item of subidas) assert.equal(item.body.subarray(0, 4).toString("latin1"), "OggS", `${item.name} va en Ogg Opus`);

      const grupos = await page.$$eval('[data-testid="upload-group"]', (groups) => groups.map((group) => [
        group.querySelector('[data-testid="upload-group-title"]').textContent,
        group.querySelector('[data-testid="upload-group-note"]')?.textContent ?? "",
        [...group.querySelectorAll('[data-testid="upload-item-name"]')].map((node) => node.textContent),
      ]));
      assert.deepEqual(grupos, [
        ["Álbum de prueba.zip: 2 canciones", "Se ignoraron 2 archivos que no son canciones (carpetas del sistema, ocultos u otros tipos).", ["01 Vals del zip.wav", "02 Copla del zip.wav"]],
        ["Roto.zip: ninguna canción", "", ["Roto.zip"]],
      ]);
      const suelto = await page.$$eval('[data-testid="upload-items"] > [data-testid="upload-item"]', (rows) => rows.map((row) => row.querySelector('[data-testid="upload-item-name"]').textContent));
      assert.deepEqual(suelto, ["Suelta del zip.wav"], "la suelta va fuera de los grupos");
      await waitState(page, "02 Copla del zip.wav", "publicandose");
      await waitState(page, "Suelta del zip.wav", "publicandose");
      assert.deepEqual((await filas(page)).find((fila) => fila[1] === "Roto.zip"), ["error", "Roto.zip", "Error: El archivo ZIP está dañado o no es un ZIP válido."]);
      assert.equal(await page.$('[data-testid="upload-group"] [data-testid="upload-item-retry"]'), null, "un ZIP dañado no ofrece Reintentar");
      assert.equal(await textOf(page, "upload-summary"), "0 de 4 publicadas · 1 con error");
      assert.match(await page.$eval('[data-testid="upload-live"]', (node) => node.textContent), /Álbum de prueba\.zip: 2 canciones|Publicándose/);

      publicar(
        { id: "S00000000000000e1", title: "01 Vals del zip" },
        { id: "S00000000000000e2", title: "02 Copla del zip" },
        { id: "S00000000000000e3", title: "Suelta del zip" },
      );
      for (const nombre of ["01 Vals del zip.wav", "02 Copla del zip.wav", "Suelta del zip.wav"]) await waitState(page, nombre, "publicada");
      assert.equal(await textOf(page, "upload-summary"), "3 de 4 publicadas · 1 con error");
      await capture(page, "subida-zip");
      const fallos = (await wcagViolations(page)).filter((v) => v.impacto === "serious" || v.impacto === "critical");
      assert.deepEqual(fallos, []);
      restaurarCatalogo();
    }),
  );

  prueba("Homeostasia se centra en YouTube y deja la subida manual en su opción propia", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      restaurarCatalogo();
      await prepararPagina(page);
      await openApp(page, server.url);
      await clickTestid(page, "sidebar-create", "botón Crear");
      await page.waitForSelector('[data-testid="menu-homeostasia"]');
      await page.$eval('[data-testid="menu-homeostasia"]', (item) => item.click());
      await waitVisible(page, "homeostasia-sheet", { context: "hoja Homeostasia" });
      assert.equal(await page.$('[data-testid="homeostasia-file-input"]'), null);
      assert.equal(await page.$('[data-testid="homeostasia-pick"]'), null);
      assert.ok(await page.$('[data-testid="homeostasia-playlist-input"]'));
      assert.match(await textOf(page, "homeostasia-panel"), /Pega un vídeo o una playlist/);
      await clickTestid(page, "homeostasia-sheet-close", "Cerrar Homeostasia");
      await waitHidden(page, "homeostasia-sheet");
      await clickTestid(page, "sidebar-create", "botón Crear");
      await clickTestid(page, "menu-upload", "Subir canciones");
      await waitVisible(page, "upload-sheet", { context: "hoja Subir canciones" });
      assert.ok(await page.$('[data-testid="upload-file-input"]'), "la subida manual sigue disponible en Subir canciones");
      const fallos = (await wcagViolations(page)).filter((v) => v.impacto === "serious" || v.impacto === "critical");
      assert.deepEqual(fallos, []);
      restaurarCatalogo();
    }),
  );

  prueba("Homeostasia: limita el ritmo de creación de conversiones de YouTube", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      restaurarCatalogo();
      const createTimes = [];
      const videos = ["abcdefghijk", "lmnopqrstuv", "wxyzABCDEFG", "HIJKLMNOPQR", "STUVWXYZabc"];
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === "/api/youtube/playlist") {
          void request.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              playlist: { id: "PL123", title: "Playlist de prueba" },
              items: videos.map((id, index) => ({
                url: `https://www.youtube.com/watch?v=${id}`,
                title: `Tema ${index + 1}`,
              })),
            }),
          });
        } else if (url.pathname === "/api/youtube/convert") {
          createTimes.push(Date.now());
          void request.respond({
            status: 422,
            contentType: "application/json",
            body: JSON.stringify({
              ok: false,
              error: "El servicio de conversión rechazó la canción (HTTP 400): URL de prueba inválida.",
            }),
          });
        } else {
          void request.continue();
        }
      });

      await prepararPagina(page);
      await openApp(page, server.url);
      await clickTestid(page, "sidebar-create", "botón Crear");
      await page.waitForSelector('[data-testid="menu-homeostasia"]');
      await page.$eval('[data-testid="menu-homeostasia"]', (item) => item.click());
      await waitVisible(page, "homeostasia-sheet", { context: "hoja Homeostasia" });
      await page.$eval('[data-testid="homeostasia-playlist-input"]', (input) => {
        input.value = "https://www.youtube.com/playlist?list=PL123";
      });
      await clickTestid(page, "homeostasia-playlist", "Importar de YouTube");
      await page.waitForFunction(
        () => /Importación procesada: 5 canciones\./.test(document.querySelector('[data-testid="homeostasia-status"]')?.textContent ?? ""),
        { timeout: 30000 },
      );

      assert.equal(createTimes.length, 5);
      for (let index = 1; index < createTimes.length; index += 1) {
        assert.ok(
          createTimes[index] - createTimes[index - 1] >= 1900,
          `la petición ${index + 1} se envió demasiado pronto`,
        );
      }
      assert.match(await textOf(page, "homeostasia-status"), /5 errores de conversión/);
      assert.match(await textOf(page, "homeostasia-status"), /HTTP 400/);
    }),
  );

  prueba("Homeostasia: reintenta un 503 temporal de yttowav", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      restaurarCatalogo();
      const createTimes = [];
      const traceIds = [];
      const pollNumbers = [];
      let attempts = 0;
      let statusAttempts = 0;
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === "/api/youtube/playlist") {
          void request.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              playlist: { id: "PL123", title: "Playlist de prueba" },
              items: [{ url: "https://www.youtube.com/watch?v=abcdefghijk", title: "Tema de prueba" }],
            }),
          });
        } else if (url.pathname === "/api/youtube/convert") {
          attempts += 1;
          createTimes.push(Date.now());
          traceIds.push(request.headers()["x-homeostasia-trace"]);
          if (attempts === 1) {
            void request.respond({
              status: 503,
              headers: { "content-type": "application/json", "retry-after": "0" },
              body: JSON.stringify({ ok: false, error: "El servicio está saturado (HTTP 503)." }),
            });
          } else {
            void request.respond({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ jobId: "job_123" }),
            });
          }
        } else if (url.pathname === "/api/youtube/status") {
          statusAttempts += 1;
          traceIds.push(request.headers()["x-homeostasia-trace"]);
          pollNumbers.push(request.headers()["x-homeostasia-poll"]);
          const status = statusAttempts === 1 ? "queued"
            : statusAttempts === 2 ? "processing"
              : "error";
          void request.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              status,
              queuePosition: status === "queued" ? 37 : undefined,
              queueLength: status === "queued" ? 50 : undefined,
              progress: status === "processing" ? 42 : undefined,
              error: "Error simulado de conversión.",
            }),
          });
        } else {
          void request.continue();
        }
      });

      await prepararPagina(page);
      await openApp(page, server.url);
      await clickTestid(page, "sidebar-create", "botón Crear");
      await page.waitForSelector('[data-testid="menu-homeostasia"]');
      await page.$eval('[data-testid="menu-homeostasia"]', (item) => item.click());
      await waitVisible(page, "homeostasia-sheet", { context: "hoja Homeostasia" });
      await page.$eval('[data-testid="homeostasia-playlist-input"]', (input) => {
        input.value = "https://www.youtube.com/playlist?list=PL123";
      });
      await clickTestid(page, "homeostasia-playlist", "Importar de YouTube");
      await page.waitForFunction(
        () => /en cola \(posición 37 de 50\)/.test(document.querySelector('[data-testid="homeostasia-status"]')?.textContent ?? ""),
        { timeout: 10000 },
      );
      await page.waitForFunction(
        () => /procesándose \(42 %\)/.test(document.querySelector('[data-testid="homeostasia-status"]')?.textContent ?? ""),
        { timeout: 10000 },
      );
      await page.waitForFunction(
        () => /Importación procesada: 1 canciones\./.test(document.querySelector('[data-testid="homeostasia-status"]')?.textContent ?? ""),
        { timeout: 30000 },
      );

      assert.equal(attempts, 2);
      assert.equal(statusAttempts, 3);
      assert.ok(createTimes[1] - createTimes[0] >= 1900);
      assert.ok(traceIds.every((traceId) => traceId === traceIds[0]));
      assert.match(traceIds[0], /^[a-f0-9-]{32,36}$/i);
      assert.deepEqual(pollNumbers, ["1", "2", "3"]);
      assert.match(await textOf(page, "homeostasia-status"), /Error simulado de conversión/);
    }),
  );

  prueba("Homeostasia: detener y reanudar reutiliza el mismo trabajo externo", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      restaurarCatalogo();
      const createdJobs = [];
      const polledJobs = [];
      let statusAttempts = 0;
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === "/api/youtube/playlist") {
          void request.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              playlist: { id: "PL123", title: "Playlist de prueba" },
              items: [{ url: "https://www.youtube.com/watch?v=abcdefghijk", title: "Tema de prueba" }],
            }),
          });
        } else if (url.pathname === "/api/youtube/convert") {
          createdJobs.push(JSON.parse(request.postData() ?? "{}"));
          void request.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ jobId: "job_resume_123" }),
          });
        } else if (url.pathname === "/api/youtube/status") {
          statusAttempts += 1;
          polledJobs.push(new URL(request.url()).searchParams.get("jobId"));
          const status = statusAttempts === 1 ? "queued" : "error";
          void request.respond({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              status,
              ...(status === "queued" ? { queuePosition: 8, queueLength: 50 } : {}),
              ...(status === "error" ? { error: "Error simulado al reanudar." } : {}),
            }),
          });
        } else {
          void request.continue();
        }
      });

      await prepararPagina(page);
      await openApp(page, server.url);
      await clickTestid(page, "sidebar-create", "botón Crear");
      await page.waitForSelector('[data-testid="menu-homeostasia"]');
      await page.$eval('[data-testid="menu-homeostasia"]', (item) => item.click());
      await waitVisible(page, "homeostasia-sheet", { context: "hoja Homeostasia" });
      await page.$eval('[data-testid="homeostasia-playlist-input"]', (input) => {
        input.value = "https://www.youtube.com/playlist?list=PL123";
      });
      await clickTestid(page, "homeostasia-playlist", "Importar de YouTube");
      await page.waitForFunction(
        () => /en cola \(posición 8 de 50\)/.test(document.querySelector('[data-testid="homeostasia-status"]')?.textContent ?? ""),
      );
      await clickTestid(page, "homeostasia-stop", "Detener seguimiento");
      await page.waitForFunction(
        () => /Seguimiento detenido/.test(document.querySelector('[data-testid="homeostasia-status"]')?.textContent ?? ""),
      );
      assert.equal(statusAttempts, 1);

      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="homeostasia-sheet"]', { hidden: true });
      await clickTestid(page, "sidebar-create", "botón Crear");
      await page.waitForSelector('[data-testid="menu-homeostasia"]');
      await page.$eval('[data-testid="menu-homeostasia"]', (item) => item.click());
      await waitVisible(page, "homeostasia-sheet", { context: "hoja Homeostasia reabierta" });
      await page.$eval('[data-testid="homeostasia-playlist-input"]', (input) => {
        input.value = "https://www.youtube.com/playlist?list=PL123";
      });
      await clickTestid(page, "homeostasia-playlist", "Importar de YouTube");
      await page.waitForFunction(
        () => /Importación procesada: 1 canciones\./.test(document.querySelector('[data-testid="homeostasia-status"]')?.textContent ?? ""),
      );

      assert.equal(createdJobs.length, 1);
      assert.deepEqual(polledJobs, ["job_resume_123", "job_resume_123"]);
      assert.match(await textOf(page, "homeostasia-status"), /Error simulado al reanudar/);
    }),
  );

  prueba("Captura de la hoja con varios estados", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      subidas.length = 0;
      fallidasUnaVez.clear();
      restaurarCatalogo();
      await prepararPagina(page);
      await openApp(page, server.url);
      await openUpload(page, VIEWPORTS.escritorio);
      await uploadWavs(page, ["Vals de la tarde.wav", "Este falla.wav", "Bolero con un nombre de archivo muy largo que no cabe en la fila.wav"]);
      publicar({ id: "S00000000000000d1", title: "Vals de la tarde" });
      await waitState(page, "Vals de la tarde.wav", "publicada");
      await waitState(page, "Bolero con un nombre de archivo muy largo que no cabe en la fila.wav", "publicandose");
      await uploadWavs(page, ["Copla lenta.wav"], { wait: false });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="upload-item"][data-state="subiendo"]').length === 1, { timeout: 30000 });
      const estados = await page.$$eval('[data-testid="upload-item"]', (rows) => rows.map((row) => row.dataset.state));
      assert.deepEqual(estados, ["publicada", "error", "publicandose", "subiendo"]);
      assert.equal(await textOf(page, "upload-summary"), "1 de 4 publicadas · 1 con error");
      await capture(page, "subida-estados");
      // Accesibilidad de la hoja con filas en todos esos estados (mismo criterio que a11y.e2e.mjs).
      const fallos = (await wcagViolations(page)).filter((v) => v.impacto === "serious" || v.impacto === "critical");
      assert.deepEqual(fallos, []);
      await waitRows(page, 4);
      restaurarCatalogo();
    }),
  );

  prueba("Una canción local de antes suena por el service worker y se borra desde la hoja; una pública no se borra", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      // El Opus que convierte el navegador sirve de canción local guardada antes de ADR-0017.
      subidas.length = 0;
      await openApp(page, server.url);
      await waitServiceWorker(page);
      await openUpload(page, VIEWPORTS.escritorio);
      await uploadWavs(page, ["Tono local.wav"]);
      await seedLocalSong(page, { id: "L0011223344556677", title: "Canción local de prueba", blob: [...subidas[0].body] });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('html[data-ready="true"]');
      await waitServiceWorker(page);

      await openCollection(page, FOLDER_A);
      const publicas = await openRowMenu(page, SONG_1);
      await page.keyboard.press("Escape");
      assert.equal(publicas.includes("Borrar de este navegador"), false);

      await openCollection(page, "#/locales");
      await playRow(page, 0);
      const estado = await audioState(page);
      assert.match(estado.src, /\/audio\/L0011223344556677\.opus$/, "La canción local se sirve desde el propio origen (CSP media-src 'self').");
      await page.waitForFunction(() => document.getElementById("audio").currentTime > 0.2, { timeout: 10000 });
      assert.equal((await audioState(page)).error, null);

      await openUpload(page, VIEWPORTS.escritorio);
      assert.equal(await isVisible(page, "upload-local"), true);
      assert.match(await textOf(page, "upload-local-list"), /Canción local de prueba/);
      await clickTestid(page, "upload-delete", "Borrar en la hoja");
      assert.match(await textOf(page, "confirm"), /¿Borrar esta canción de este navegador\? No se puede deshacer\./);
      await clickTestid(page, "confirm-ok", "Borrar");
      await page.waitForFunction(() => document.querySelector('[data-testid="upload-local"]')?.hidden === true);
      // Queda solo la copia de «Tono local», que se está publicando (no sale entre las de antes ni se borra desde aquí).
      assert.equal(await countLocalSongs(page), 1);
    }),
  );

  prueba("«Importar desde Internet Archive» rechaza plataformas bloqueadas y prepara la incidencia con un ítem válido", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await openUpload(page, VIEWPORTS.escritorio, "archive");
      const enlace = () => page.$eval('[data-testid="archive-issue-link"]', (a) => ({ href: a.getAttribute("href"), disabled: a.getAttribute("aria-disabled") }));
      const campo = await page.$('[data-testid="archive-url"]');
      await campo.type("https://www.youtube.com/watch?v=abc");
      await page.waitForFunction(() => /no se puede importar/.test(document.querySelector('[data-testid="upload-panel-archive"] .field-error:not([hidden])')?.textContent ?? ""));
      assert.deepEqual(await enlace(), { href: null, disabled: "true" });
      await fillField(campo, "https://archive.org/details/ejemplo-de-prueba");
      await page.waitForFunction(() => document.querySelector('[data-testid="archive-issue-link"]').getAttribute("aria-disabled") === "false");
      const { href } = await enlace();
      const url = new URL(href);
      assert.equal(url.origin + url.pathname, "https://github.com/seryi47/reminiscencia/issues/new");
      assert.equal(url.searchParams.get("labels"), "biblioteca");
      assert.equal(url.searchParams.get("body"), "action: import\nurl: https://archive.org/details/ejemplo-de-prueba");
      // Vuelve a la subida.
      await clickTestid(page, "upload-back", "Volver a Subir canciones");
      await waitVisible(page, "upload-panel", { context: "panel de subida" });
    }),
  );

  prueba("Posible duplicado (ADR-0026): antes de la cola avisa de lo que parece estar ya en la biblioteca o repetido en la tanda", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      subidas.length = 0;
      // En la biblioteca hay «Tema repetido» de 1,5 s (como los WAV de prueba).
      publicar({ id: "S00000000000000aa", title: "Tema repetido" });
      try {
        await prepararPagina(page);
        await openApp(page, server.url);
        await openUpload(page, VIEWPORTS.escritorio);
        await uploadWavs(page, ["Tema repetido (Letra).wav", "Otra nueva.wav", "Otra nueva [HD].wav"], { wait: false });
        // Primero, el que se parece a la biblioteca: el foco va a «Subir igualmente».
        await waitVisible(page, "duplicate-dialog");
        assert.equal(await textOf(page, "duplicate-file"), "Tema repetido (Letra).wav");
        assert.equal(await textOf(page, "duplicate-message"), "Parece que ya está en la biblioteca: «Tema repetido» (0:01). ¿Subirla igualmente?");
        assert.equal(await page.evaluate(() => document.activeElement?.dataset.testid), "duplicate-keep");
        assert.equal(subidas.length, 0, "Nada se envía mientras se pregunta.");
        await clickTestid(page, "duplicate-drop", "Quitar de la cola");
        // Después, el repetido dentro de la misma tanda.
        await page.waitForFunction(() => document.querySelector('[data-testid="duplicate-file"]')?.textContent === "Otra nueva [HD].wav", { timeout: 10000 });
        assert.equal(await textOf(page, "duplicate-message"), "Parece repetida en esta subida: «Otra nueva» (0:01). ¿Subirla igualmente?");
        await clickTestid(page, "duplicate-keep", "Subir igualmente");
        await waitRows(page, 2);
        assert.deepEqual((await filas(page)).map(([, name]) => name), ["Otra nueva.wav", "Otra nueva [HD].wav"]);
        assert.deepEqual(subidas.map((item) => item.name), ["Otra nueva.wav", "Otra nueva [HD].wav"]);
        assert.equal(await page.$('[data-testid="duplicate-dialog"]'), null);
      } finally {
        restaurarCatalogo();
      }
    }),
  );
});

describe("Sin conexión", () => {
  prueba("Una carpeta descargada suena sin conexión; lo no descargado se marca como no disponible", () =>
    withPage(browser, VIEWPORTS.escritorio, async (page) => {
      await openApp(page, server.url);
      await waitServiceWorker(page);
      await openCollection(page, FOLDER_A);
      await clickTestid(page, "collection-download", "Descargar");
      await page.waitForFunction(() => document.querySelector('[data-testid="collection-download"]')?.getAttribute("aria-pressed") === "true", { timeout: 30000 });
      // La copia del shell se completa en segundo plano: se espera a que estén los datos y la página.
      await page.waitForFunction(async () => {
        const names = await caches.keys();
        const shell = names.find((name) => name.startsWith("reminiscencia-shell-"));
        if (!shell) return false;
        const cache = await caches.open(shell);
        const keys = (await cache.keys()).map((request) => new URL(request.url).pathname);
        return ["/", "/data/songs.json", "/data/folders.json", "/js/app.js", "/css/app.css"].every((path) => keys.includes(path));
      }, { timeout: 30000, polling: 500 });
      await page.setOfflineMode(true);
      try {
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector('html[data-ready="true"]', { timeout: 15000 });
        await waitVisible(page, "offline-banner", { context: "aviso sin conexión" });
        await waitVisible(page, "collection-title");
        await playRow(page, 0);
        await page.waitForFunction(() => document.getElementById("audio").currentTime > 0.2, { timeout: 10000 });
        await openCollection(page, FOLDER_B);
        const marcadas = await page.$$eval('[data-testid="track-row"].is-unavailable', (rows) => rows.length);
        assert.equal(marcadas, 8, "Las canciones de la carpeta no descargada se marcan como no disponibles.");
      } finally {
        await page.setOfflineMode(false);
      }
    }),
  );
});
