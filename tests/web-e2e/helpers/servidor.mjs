// Servidor estático para las pruebas de extremo a extremo.
// Sirve frontend/web (la raíz de Vercel) con node:http, sin dependencias externas, y con la misma política de
// contenido (CSP) que vercel.json, para que las pruebas fallen si la web carga algo que producción bloquearía.
// Admite sustituciones por ruta (por ejemplo, un catálogo de prueba ficticio en data/songs.json) y funciones simuladas
// (por ejemplo, POST /api/subir, la función de Vercel de ADR-0017, que aquí no llama a GitHub). El Worker de Cloudflare
// (ADR-0029) se simula aparte, en otro puerto, con su código real: helpers/worker.mjs.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Raíz de la web pública: frontend/web, tres niveles por encima de este fichero. */
export const WEB_ROOT = fileURLToPath(new URL("../../../frontend/web/", import.meta.url));

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
  // Igual que vercel.json: Ogg con Opus.
  ".opus": "audio/ogg; codecs=opus",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

// Cabecera Content-Security-Policy de _headers de Cloudflare (regla «/*»). Antes vivía en vercel.json, pero desde
// 2026-12-14 vercel.json es solo un redirect 301 a cometia.es (commit 1582535): la fuente de verdad pasa a _headers.
function readCsp(root) {
  try {
    const text = readFileSync(join(root, "_headers"), "utf8");
    // Fichero _headers: ruta sin sangría ("/*") seguida por cabeceras con sangría ("  Nombre: valor").
    const lines = text.split(/\r?\n/);
    let inUniversal = false;
    for (const line of lines) {
      if (line.trim() === "" || line.trim().startsWith("#")) continue;
      if (!/^\s/.test(line)) {
        inUniversal = line.trim() === "/*";
        continue;
      }
      if (!inUniversal) continue;
      const match = /^\s+Content-Security-Policy\s*:\s*(.+)$/i.exec(line);
      if (match) return match[1].trim();
    }
    return null;
  } catch {
    return null;
  }
}

function mimeTypeOf(path) {
  return MIME_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

// Convierte una ruta URL en un fichero dentro de la raíz. Devuelve null si no existe
// o si la ruta intenta salir de la raíz.
async function resolveInside(root, pathname) {
  const relative = pathname.endsWith("/") ? `${pathname}index.html` : pathname;
  const candidate = resolve(root, `.${relative}`);
  if (candidate !== root && !candidate.startsWith(root + sep)) return null;
  try {
    const info = await stat(candidate);
    if (info.isDirectory()) {
      const index = join(candidate, "index.html");
      return (await isFile(index)) ? index : null;
    }
    return info.isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function sendText(response, status, text, method, csp) {
  response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...(csp ? { "Content-Security-Policy": csp } : {}) });
  response.end(method === "HEAD" ? undefined : text);
}

// Con cabecera Range de un solo tramo responde 206, como Vercel: Chrome lo necesita para buscar dentro del audio.
function sendBody(request, response, body, type, csp) {
  const headers = { "Content-Type": type, "Cache-Control": "no-store", "Accept-Ranges": "bytes", ...(csp ? { "Content-Security-Policy": csp } : {}) };
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "");
  if (range && (range[1] !== "" || range[2] !== "")) {
    const size = body.length;
    const start = range[1] === "" ? Math.max(0, size - Number(range[2])) : Number(range[1]);
    const end = range[1] === "" || range[2] === "" ? size - 1 : Math.min(Number(range[2]), size - 1);
    if (start >= size || start > end) {
      response.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` });
      response.end();
      return;
    }
    const part = body.subarray(start, end + 1);
    response.writeHead(206, { ...headers, "Content-Length": part.length, "Content-Range": `bytes ${start}-${end}/${size}` });
    response.end(request.method === "HEAD" ? undefined : part);
    return;
  }
  response.writeHead(200, { ...headers, "Content-Length": body.length });
  response.end(request.method === "HEAD" ? undefined : body);
}

async function readBody(request) {
  const parts = [];
  for await (const part of request) parts.push(part);
  return Buffer.concat(parts);
}

/**
 * Arranca el servidor en un puerto libre de 127.0.0.1.
 * overrides: Map de ruta (por ejemplo "/data/songs.json") a { body, type } o a { file, type }; con delayMs, la respuesta
 * tarda ese tiempo (por ejemplo, para ver «Descargando 3 de 8» en la descarga sin conexión); con stallAfterBytes, responde
 * 200 con el tamaño completo pero manda solo esos bytes y deja la conexión abierta sin más datos, sin error ni cierre
 * (una red que se queda colgada a media canción).
 * functions: Map de ruta (por ejemplo "/api/subir") a una función async ({ method, headers, body, query }) que devuelve
 * { status, json, headers }: simula una función de Vercel (o una ruta del Worker, con la cabecera X-Reminiscencia-Api) para
 * cualquier método que no sea GET ni HEAD. Si la función tiene acceptsGet = true, también atiende GET (por ejemplo, GET
 * /api/editar?incidencia=N; query es un URLSearchParams).
 * extraConnectSrc: orígenes que se añaden a connect-src de la CSP (por ejemplo, el Worker simulado de
 * helpers/worker.mjs, que escucha en otro puerto: otro origen, como el Worker real en workers.dev).
 * onRequest(pathname, request): se llama con cada petición (por ejemplo, para contar cuántas veces se pide un audio).
 * Devuelve { url, port, close() }.
 */
/** js/api-config.js de la web con WORKER_API_BASE = [base], sea cual sea la dirección de producción (ADR-0029). */
export function apiConfigWithBase(base) {
  const source = readFileSync(join(WEB_ROOT, "js", "api-config.js"), "utf8");
  const replaced = source.replace(/^export const WORKER_API_BASE = '[^'\n]*';$/m, `export const WORKER_API_BASE = '${base}';`);
  if (!/^export const WORKER_API_BASE = '[^'\n]*';$/m.test(source)) throw new Error("No se ha encontrado WORKER_API_BASE en js/api-config.js.");
  return { body: replaced, type: "text/javascript; charset=utf-8" };
}

// Las pruebas nunca hablan con el Worker real: sin una sustitución propia, la web se sirve sin Worker (solo /api/* del
// servidor de pruebas), aunque js/api-config.js tenga la dirección de producción.
const NO_WORKER_API_CONFIG = apiConfigWithBase("");

export async function startStaticServer({ root = WEB_ROOT, overrides = new Map(), functions = new Map(), extraConnectSrc = [], onRequest = null } = {}) {
  const absoluteRoot = resolve(root);
  const rootInfo = await stat(absoluteRoot).catch(() => null);
  if (!rootInfo?.isDirectory()) {
    throw new Error(`No existe la raíz que se debe servir: ${absoluteRoot}`);
  }

  const baseCsp = readCsp(absoluteRoot);
  const csp = baseCsp && extraConnectSrc.length > 0
    ? baseCsp.replace(/connect-src ([^;]*)/, (_, sources) => `connect-src ${sources} ${extraConnectSrc.join(" ")}`)
    : baseCsp;
  const server = createServer(async (request, response) => {
    try {
      const { pathname, searchParams } = new URL(request.url ?? "/", "http://127.0.0.1");
      const decoded = decodeURIComponent(pathname);
      onRequest?.(decoded, request);

      const handler = functions.get(decoded);
      if (handler && ((request.method !== "GET" && request.method !== "HEAD") || (request.method === "GET" && handler.acceptsGet === true))) {
        const body = await readBody(request);
        const { status = 200, json = {}, headers = {} } = await handler({ method: request.method, headers: request.headers, body, query: searchParams });
        response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...(csp ? { "Content-Security-Policy": csp } : {}), ...headers });
        return response.end(JSON.stringify(json));
      }

      const override = overrides.get(decoded) ?? (decoded === "/js/api-config.js" ? NO_WORKER_API_CONFIG : undefined);
      if (override) {
        if (override.delayMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, override.delayMs));
        if (override.file && !(await isFile(override.file))) {
          return sendText(response, 404, "No encontrado", request.method, csp);
        }
        const body = override.file ? await readFile(override.file) : Buffer.from(override.body ?? "", "utf8");
        if (Number.isInteger(override.stallAfterBytes)) {
          response.writeHead(200, { "Content-Type": override.type ?? mimeTypeOf(decoded), "Content-Length": body.length, "Cache-Control": "no-store", ...(csp ? { "Content-Security-Policy": csp } : {}) });
          if (request.method === "HEAD") return response.end();
          response.write(body.subarray(0, override.stallAfterBytes));
          return undefined;
        }
        return sendBody(request, response, body, override.type ?? mimeTypeOf(decoded), csp);
      }

      const file = await resolveInside(absoluteRoot, decoded);
      if (!file) {
        return sendText(response, 404, "No encontrado", request.method, csp);
      }
      return sendBody(request, response, await readFile(file), mimeTypeOf(file), csp);
    } catch (error) {
      return sendText(response, 500, `Error del servidor de pruebas: ${error.message}`, request.method, csp);
    }
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });

  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  };
}
