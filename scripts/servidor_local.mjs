// Reminiscencia entera en local, sin tocar producción (ADR-0059): el Worker de verdad, empaquetado con wrangler y ejecutado
// con workerd (Miniflare), con sus buckets de R2 y su base D1 en una carpeta temporal.
//
//   node scripts/servidor_local.mjs [--puerto=8787] [--retardo=0]
//
// La contraseña de X-Auth es LOCAL_AUTH. Para usarlo desde un móvil conectado por adb: `adb reverse tcp:8787 tcp:8787`.
//
// Miniflare no tiene la puerta S3 de R2 que usan las URL firmadas (`/api/upload/presign`), así que delante va un servidor
// propio que cambia esas URL por `http://…/__r2/<bucket>/<clave>` y guarda allí lo que se sube. Todo lo demás pasa tal cual.
// `--retardo` añade esos milisegundos a cada petición (red de móvil).
//
// Las pruebas de extremo a extremo (tests/worker-e2e/) usan startLocalServer().

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** La misma versión fijada que despliega (worker/package.json). */
const WRANGLER = 'wrangler@4.151.3';
const ACCOUNT = '0'.repeat(32);
const S3_ORIGIN = `https://${ACCOUNT}.r2.cloudflarestorage.com`;
export const LOCAL_AUTH = 'clave-solo-para-pruebas-en-local';

/** Miniflare no es dependencia del repositorio: se usa la que trae el wrangler que npx tiene guardado. */
async function loadMiniflare() {
  const { stdout } = await run('npx', ['--yes', '-p', WRANGLER, 'node', '-p', 'process.env.PATH.split(":").find((dir) => dir.includes("_npx"))']);
  const require = createRequire(path.join(path.dirname(stdout.trim()), 'x.js'));
  return import(pathToFileURL(require.resolve('miniflare')).href);
}

async function bundleWorker(workerDir, outdir) {
  await run('npx', ['--yes', WRANGLER, 'deploy', '--dry-run', '--outdir', outdir], { cwd: workerDir, maxBuffer: 1 << 26, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  const toml = await readFile(path.join(workerDir, 'wrangler.toml'), 'utf8');
  return { script: path.join(outdir, 'index.js'), compatibilityDate: /^compatibility_date = "(.+)"$/m.exec(toml)[1] };
}

const readBody = async (request) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
};

/**
 * Arranca el servidor. Devuelve { url, env, seedCatalog, cron, setDelay, log, stop }.
 * `env` tiene los buckets del Worker (PRIVATE_BUCKET y PUBLIC_BUCKET) para prepararlos y mirarlos desde Node; `log` es la
 * lista de peticiones atendidas: { method, path, status, ms }. `workerDir` permite probar otra copia del Worker.
 */
export async function startLocalServer({ port = 0, delayMs = 0, songs = [], folders = [], onLog = () => {}, workerDir = path.join(ROOT, 'worker'), convertUpstreams = '' } = {}) {
  const workdir = await mkdtemp(path.join(tmpdir(), 'reminiscencia-local-'));
  // Uno detrás de otro: la primera vez, npx descarga wrangler, y dos descargas a la vez en la misma carpeta se estorban.
  const { Miniflare, convertV4MiniflareOptions } = await loadMiniflare();
  const { script, compatibilityDate } = await bundleWorker(workerDir, path.join(workdir, 'dist'));
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: 'reminiscencia-local',
    // workerd en local solo admite manejadores como exportaciones del módulo principal, e index.js exporta también
    // constantes (las usan las pruebas): la entrada reexporta solo el manejador.
    modulesRoot: path.dirname(script),
    modules: [
      { type: 'ESModule', path: path.join(path.dirname(script), 'entrada-local.js'), contents: "export { default } from './index.js';" },
      { type: 'ESModule', path: script },
    ],
    compatibilityDate,
    resourcePersistencePath: path.join(workdir, 'datos'),
    // Sin salir a internet: ni datos de `request.cf` ni telemetría.
    cf: false,
    telemetry: { enabled: false },
    r2Buckets: ['PRIVATE_BUCKET', 'PUBLIC_BUCKET'],
    d1Databases: { RECOGNIZE_DB: 'local' },
    bindings: {
      AUTH_PASSWORD: LOCAL_AUTH, ALLOW_LOCALHOST: '1', R2_ACCOUNT_ID: ACCOUNT, R2_ACCESS_KEY_ID: 'local', R2_SECRET_ACCESS_KEY: 'local', CONVERT_UPSTREAMS: convertUpstreams, YOUTUBE_UPSTREAMS: '', NTFY_TOPIC: '',
    },
  }));
  const upstream = await mf.ready;
  const env = { PRIVATE_BUCKET: await mf.getR2Bucket('PRIVATE_BUCKET'), PUBLIC_BUCKET: await mf.getR2Bucket('PUBLIC_BUCKET') };
  const db = await mf.getD1Database('RECOGNIZE_DB');
  await db.exec('CREATE TABLE IF NOT EXISTS hashes (hash INTEGER, song_id TEXT, offset INTEGER)');
  await db.exec('CREATE TABLE IF NOT EXISTS songs (id TEXT PRIMARY KEY, title TEXT, artist TEXT)');

  const seedCatalog = async (catalog) => {
    const full = { version: 1, folders: [], songs: [], updated_at: new Date().toISOString(), ...catalog };
    await env.PUBLIC_BUCKET.put('catalog/catalog.json', JSON.stringify(full));
    await env.PUBLIC_BUCKET.put('catalog/VERSION.txt', String(full.version));
  };
  await seedCatalog({ songs, folders });

  const log = [];
  let delay = delayMs;
  const server = http.createServer(async (request, response) => {
    const started = Date.now();
    const url = new URL(request.url, 'http://local');
    const abort = new AbortController();
    response.on('close', () => abort.abort());
    const finish = (status) => {
      const entry = { method: request.method, path: url.pathname, status, ms: Date.now() - started };
      log.push(entry);
      onLog(entry);
    };
    try {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await readBody(request);
      if (url.pathname.startsWith('/__r2/')) {
        const [bucket, ...key] = decodeURIComponent(url.pathname.slice('/__r2/'.length)).split('/');
        if (request.method !== 'PUT' || bucket !== 'reminiscencia-audio-privado') { response.writeHead(403).end(); finish(403); return; }
        await env.PRIVATE_BUCKET.put(key.join('/'), body);
        response.writeHead(200, { ETag: '"local"' }).end();
        finish(200);
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) if (!['host', 'connection', 'content-length', 'transfer-encoding', 'expect'].includes(name)) headers.set(name, String(value));
      const answer = await fetch(new URL(url.pathname + url.search, upstream), { method: request.method, headers, body, redirect: 'manual', signal: abort.signal });
      const out = Object.fromEntries([...answer.headers].filter(([name]) => !['content-encoding', 'transfer-encoding', 'connection'].includes(name)));
      if (url.pathname === '/api/upload/presign') {
        const text = (await answer.text()).replaceAll(S3_ORIGIN, `http://${request.headers.host}/__r2`);
        response.writeHead(answer.status, { ...out, 'content-length': Buffer.byteLength(text) }).end(text);
        finish(answer.status);
        return;
      }
      response.writeHead(answer.status, out);
      if (answer.body) for await (const chunk of answer.body) response.write(chunk);
      response.end();
      finish(answer.status);
    } catch (error) {
      // A medias, se corta la conexión: cerrarla como si hubiera terminado escondería el corte.
      if (response.headersSent) response.destroy(); else response.writeHead(502).end();
      finish(abort.signal.aborted ? 499 : 502);
      if (!abort.signal.aborted) console.error('servidor local:', request.method, url.pathname, error?.message ?? error);
    }
  });
  await new Promise((resolve) => { server.listen(port, '127.0.0.1', resolve); });

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    env,
    seedCatalog,
    log,
    setDelay: (ms) => { delay = ms; },
    cron: async (cron = '*/5 * * * *') => (await mf.getWorker()).scheduled({ cron }),
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => { server.close(resolve); });
      await mf.dispose();
      await rm(workdir, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const option = (name, fallback) => Number(process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split('=')[1] ?? fallback);
  const local = await startLocalServer({
    port: option('puerto', 8787),
    delayMs: option('retardo', 0),
    onLog: ({ method, path: route, status, ms }) => console.log(`${new Date().toISOString().slice(11, 23)} ${method} ${route} ${status} ${ms}ms`),
  });
  console.log(`Reminiscencia en local: ${local.url} · X-Auth: ${LOCAL_AUTH}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { local.stop().then(() => process.exit(0)); });
}
