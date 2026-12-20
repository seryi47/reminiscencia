// Pruebas de la política de contenido y del marcado de la web pública (frontend/web).
// Ejecución: node --test "tests/web-unit/*.test.mjs" (desde la raíz del repositorio).
//
// Nota 2026-12-14: vercel.json pasó a ser un redirect 301 catch-all a reminiscencia.cometia.es
// (commit 1582535). La única fuente de verdad de la CSP y el Cache-Control es _headers
// (Cloudflare, ADR-0034). Estas pruebas verifican ese fichero.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { AUDIO_ORIGIN, WORKER_AUDIO_ORIGIN } from "../../frontend/web/js/offline-core.js";
import { normalizeApiBase, WORKER_API_BASE } from "../../frontend/web/js/api-config.js";

const WORKERS_DEV = "https://*.workers.dev";
/** La web en Cloudflare (ADR-0034): el mismo origen que el Worker en su dominio propio. */
const SITE = "https://reminiscencia.cometia.es";

const WEB = new URL("../../frontend/web/", import.meta.url);
const read = (path) => readFileSync(new URL(path, WEB), "utf8");

function directivesOf(policy) {
  const directives = new Map();
  for (const part of policy.split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) directives.set(name, values);
  }
  return directives;
}

/** Reglas de un fichero _headers de Cloudflare: una ruta sin sangría y debajo sus cabeceras con sangría. */
function parseHeadersFile(text) {
  const rules = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      rules.push({ path: line.trim(), headers: {} });
      continue;
    }
    const index = line.indexOf(":");
    assert.ok(rules.length > 0 && index > 0, `línea no válida en _headers: ${line}`);
    rules.at(-1).headers[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return rules;
}

function universalCSP() {
  const rules = parseHeadersFile(read("_headers"));
  const universal = rules.find((rule) => rule.path === "/*");
  assert.ok(universal, "_headers debe tener una regla universal '/*'");
  const header = universal.headers["Content-Security-Policy"];
  assert.ok(header, "falta Content-Security-Policy en la regla universal de _headers");
  return { directives: directivesOf(header), raw: header };
}

describe("_headers: Content-Security-Policy (ADR-0034)", () => {
  it("se aplica a todas las rutas y limita los recursos a la propia web", () => {
    const { directives } = universalCSP();
    assert.deepEqual(directives.get("default-src"), ["'self'"]);
    assert.deepEqual(directives.get("object-src"), ["'none'"]);
    assert.deepEqual(directives.get("frame-ancestors"), ["'none'"]);
    // Solo el reproductor incrustado de YouTube sin cookies (buscador de la WEB, ADR-0021). Nota:
    // en la APK retiramos este embed el 2026-12-20 (YoutubeEmbedDock); la web lo mantiene porque
    // el buscador propio lo sigue mostrando como preview.
    assert.deepEqual(directives.get("frame-src"), ["https://www.youtube-nocookie.com"]);
  });

  it("script-src admite blob: y wasm-unsafe-eval para ffmpeg-wasm del recortador (ADR-0053) + Cloudflare Analytics", () => {
    const { directives } = universalCSP();
    const script = directives.get("script-src");
    assert.ok(script.includes("'self'"));
    assert.ok(script.includes("'wasm-unsafe-eval'"), "falta 'wasm-unsafe-eval' para WebAssembly del recortador");
    assert.ok(script.includes("blob:"), "falta blob: para ffmpeg-wasm");
    assert.ok(script.includes("https://unpkg.com"), "falta unpkg.com para la carga lazy de WaveSurfer y ffmpeg-wasm");
    assert.ok(script.includes("https://static.cloudflareinsights.com"),
      "falta static.cloudflareinsights.com: Cloudflare inyecta beacon.min.js en el proxy");
    assert.deepEqual(directives.get("worker-src"), ["'self'", "blob:"], "ffmpeg-wasm necesita worker-src blob:");
  });

  it("el audio: el Worker (ADR-0031), r2.dev de respaldo (ADR-0020) y blob: para el reproductor local (ADR-0012)", () => {
    const { directives } = universalCSP();
    const media = directives.get("media-src");
    assert.ok(media.includes("'self'"));
    assert.ok(media.includes("blob:"));
    assert.ok(media.includes(AUDIO_ORIGIN), `media-src debe incluir ${AUDIO_ORIGIN}`);
    if (WORKER_AUDIO_ORIGIN) {
      assert.ok(media.includes(WORKER_AUDIO_ORIGIN), `media-src debe incluir ${WORKER_AUDIO_ORIGIN}`);
    }
  });

  it("connect-src: r2.dev, Worker (workers.dev + dominio propio), r2.cloudflarestorage.com (ADR-0052), Spotify, unpkg, Cloudflare Analytics y blob: (recortador ADR-0053)", () => {
    const { directives } = universalCSP();
    const connect = directives.get("connect-src");
    for (const origin of [
      "'self'",
      "blob:", // ADR-0053: WaveSurfer carga el audio desde una Blob URL vía fetch(); sin blob: la carga falla con CSP.
      AUDIO_ORIGIN,
      WORKERS_DEV,
      SITE,
      "https://*.r2.cloudflarestorage.com",
      "https://api.spotify.com",
      "https://open.spotify.com",
      "https://unpkg.com",
      "https://cloudflareinsights.com",
    ]) {
      assert.ok(connect.includes(origin), `connect-src debe incluir ${origin}`);
    }
  });

  it("img-src admite data: y r2.dev (portadas, ADR-0029)", () => {
    const { directives } = universalCSP();
    const img = directives.get("img-src");
    assert.ok(img.includes("'self'"));
    assert.ok(img.includes("data:"));
    assert.ok(img.includes(AUDIO_ORIGIN));
  });

  it("no admite eval ni scripts en línea", () => {
    const { directives } = universalCSP();
    // 'wasm-unsafe-eval' SÍ se admite (lo necesita ffmpeg-wasm, ADR-0053); 'unsafe-eval' a secas NO.
    assert.equal(directives.get("script-src").includes("'unsafe-eval'"), false);
    assert.equal(directives.get("script-src").includes("'unsafe-inline'"), false);
  });

  it("la dirección del Worker configurada en js/api-config.js está permitida en connect-src y media-src", () => {
    const { directives } = universalCSP();
    const permits = (directive, origin) => directives.get(directive).some((source) => {
      if (source === origin) return true;
      const wildcard = /^https:\/\/\*\.(.+)$/.exec(source);
      return Boolean(wildcard) && origin.startsWith("https://") && origin.endsWith(`.${wildcard[1]}`) && !origin.slice(8, -wildcard[1].length - 1).includes("/");
    });
    const base = normalizeApiBase(WORKER_API_BASE);
    // El origen del audio sale de la misma constante: no hay una segunda copia de la dirección en js/.
    assert.equal(WORKER_AUDIO_ORIGIN, base);
    if (base !== "") {
      assert.ok(permits("connect-src", base), `connect-src no permite ${base}: añádelo a _headers`);
      assert.ok(permits("media-src", base), `media-src no permite ${base}: añádelo a _headers (audio por el Worker, ADR-0031)`);
    }
    // r2.dev sigue admitido: es el respaldo del audio.
    assert.ok(permits("media-src", AUDIO_ORIGIN));
    assert.ok(permits("connect-src", AUDIO_ORIGIN));
    // La forma de la dirección que da Cloudflare al desplegar sí está permitida; otra cualquiera, no.
    assert.ok(permits("connect-src", "https://reminiscencia-api.mi-cuenta.workers.dev"));
    assert.ok(!permits("connect-src", "https://reminiscencia-api.example.com"));
  });
});

describe("_headers: Cache-Control del catálogo", () => {
  it("el catálogo (/data/*.json) tiene Cache-Control con stale-while-revalidate (ADR-0049)", () => {
    const rules = parseHeadersFile(read("_headers"));
    const data = rules.find((rule) => rule.path === "/data/*.json");
    assert.ok(data, "falta la regla /data/*.json");
    const cc = data.headers["Cache-Control"];
    assert.ok(cc && /stale-while-revalidate/i.test(cc), `Cache-Control sin stale-while-revalidate: ${cc}`);
  });

  it("en el dominio propio, el API y el audio son el propio origen", () => {
    assert.equal(normalizeApiBase(WORKER_API_BASE), SITE);
    assert.equal(WORKER_AUDIO_ORIGIN, SITE);
  });
});

describe("vercel.json: redirect 301 catch-all a cometia.es (2026-12-14)", () => {
  it("todo el tráfico de vercel.app se redirige a cometia.es preservando el path", () => {
    const config = JSON.parse(read("vercel.json"));
    assert.ok(Array.isArray(config.redirects) && config.redirects.length >= 1, "vercel.json debe tener al menos un redirect");
    const rule = config.redirects.find((item) => item.source === "/(.*)");
    assert.ok(rule, "falta el redirect catch-all /(.*)");
    assert.equal(rule.destination, "https://reminiscencia.cometia.es/$1");
    assert.equal(rule.statusCode, 301, "debe ser 301 permanente");
  });

  it("vercel.json ya no define CSP ni rutas específicas (la fuente de verdad es _headers)", () => {
    const config = JSON.parse(read("vercel.json"));
    assert.equal(config.headers, undefined, "vercel.json no debe tener bloque headers (la CSP vive en _headers)");
  });

  it("la web ya no publica ficheros de audio: solo los sirve R2", () => {
    const folder = new URL("audio/", WEB);
    const opus = existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".opus")) : [];
    assert.deepEqual(opus, []);
  });
});

describe("Cloudflare: solo se publica la web estática (ADR-0034)", () => {
  const wrangler = readFileSync(new URL("../../worker/wrangler.toml", import.meta.url), "utf8");

  it("wrangler.toml sirve frontend/web con el Worker delante solo de /api/* y /audio/*, en el dominio propio", () => {
    const assets = /^\[assets\]\n((?:[^\[\n].*\n?)*)/m.exec(wrangler)?.[1] ?? "";
    assert.match(assets, /^directory = "\.\.\/frontend\/web"$/m);
    assert.match(assets, /^binding = "ASSETS"$/m);
    assert.match(assets, /^run_worker_first = \["\/api\/\*", "\/audio\/\*"\]$/m);
    assert.match(wrangler, /^routes = \[\{ pattern = "reminiscencia\.cometia\.es", custom_domain = true \}\]$/m);
    // workers.dev sigue activo: las APK ya instaladas usan esa dirección.
    assert.match(wrangler, /^workers_dev = true$/m);
  });

  it(".assetsignore deja fuera las funciones de Vercel, su código de servidor y la configuración de Node", () => {
    const ignored = read(".assetsignore").split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
    for (const entry of ["api", "server", "node_modules", "package.json", "package-lock.json", "vercel.json"]) {
      assert.ok(ignored.includes(entry), `falta ${entry} en .assetsignore`);
    }
    // Nada de lo que la web necesita queda fuera.
    for (const entry of ["index.html", "sw.js", "manifest.webmanifest", "js", "css", "fonts", "icons", "data", "covers", "thumbs", "_headers"]) {
      assert.ok(!ignored.includes(entry), `${entry} no debe estar en .assetsignore`);
    }
  });
});

describe("index.html: sin scripts en línea ni atributos de evento", () => {
  it("todo el JavaScript de la página viene de ficheros propios", () => {
    const html = read("index.html");
    assert.deepEqual(html.match(/<script(?![^>]*\ssrc=)[^>]*>/gi) ?? [], []);
    assert.deepEqual(html.match(/\son[a-z]+\s*=/gi) ?? [], []);
  });
});
