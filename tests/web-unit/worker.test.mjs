// Pruebas del Worker de Cloudflare «reminiscencia-api» (worker/src/index.js; ADR-0029) con los dos buckets de R2
// simulados (r2-falso.mjs, con la forma del binding) y la API de GitHub simulada: salud, CORS solo para la web y
// localhost, subida completa con trozos de más de 4 MB, idempotencia y carreras, aviso al workflow y su reintento,
// ediciones y su estado, portadas al bucket público con índice condicional y reintentos, y rechazos. Sin red.
// Ejecución: node --test tests/web-unit/worker.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, describe, test } from 'node:test';

import { handleRequest, isAllowedOrigin, ALLOWED_HEADERS, API_HEADER, COVER_DONE_MESSAGE, SITE_ORIGIN, WEB_ORIGIN, NETLIFY_ORIGIN, YOUTUBE_UPSTREAM, DEFAULT_YOUTUBE_UPSTREAMS, youtubeUpstreams, resetYoutubeUpstreamHealth } from '../../worker/src/index.js';
import { YOUTUBE_MARK_HEADER } from '../../frontend/web/server/youtube-mark.js';
import { IMAGE_CACHE_CONTROL, INDEX_CACHE_CONTROL, updateCoverIndex } from '../../worker/src/portadas.js';
import { COVER_INDEX_KEY, COVER_KEY, parseCoverIndex } from '../../frontend/web/js/cover-index.js';
import { WORKER_MAX_CHUNK_BYTES } from '../../frontend/web/server/upload-core.js';
import { buildOggOpus } from '../../frontend/web/js/cuidador/subida-local.js';
import { fakeR2 } from './r2-falso.mjs';

const TOKEN = 'github_pat_PRUEBA_que_no_debe_salir_nunca';
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OPUS = buildOggOpus({ packets: [{ data: new Uint8Array([0xf8, 0xff, 0xfe]), samples: 960 }], channels: 1 });
const SONG = 'S0000000000000004';
const FOLDER = 'F0000000000000002';
const jpeg = (fill = 1, size = 16) => {
  const bytes = new Uint8Array(size).fill(fill);
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  bytes.set([0xff, 0xd9], size - 2);
  return bytes;
};
const hash16 = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);

function setup({ env = {}, githubStatus = 204 } = {}) {
  const privateBucket = fakeR2();
  const publicBucket = fakeR2();
  const github = [];
  let dispatchStatus = githubStatus;
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    assert.equal(target.hostname, 'api.github.com', 'el Worker solo habla con GitHub por fetch');
    const body = init.body ? JSON.parse(init.body) : null;
    github.push({ method: init.method ?? 'GET', path: target.pathname, body, auth: init.headers?.Authorization });
    const reply = (status, data) => new Response(data === null ? null : JSON.stringify(data), { status });
    if (target.pathname.endsWith('/dispatches')) return reply(dispatchStatus, null);
    if (target.pathname.endsWith('/issues') && init.method === 'POST') return reply(201, { number: 77, labels: [] });
    if (target.pathname.endsWith('/issues/77')) return reply(200, { number: 77, state: 'closed', state_reason: 'completed', body: 'action: organize\npayload: {}', labels: [] });
    return reply(404, {});
  };
  const fullEnv = { GITHUB_TOKEN: TOKEN, PRIVATE_BUCKET: privateBucket, PUBLIC_BUCKET: publicBucket, ALLOW_LOCALHOST: '1', ...env };
  const call = (path, init = {}) => handleRequest(new Request(`https://reminiscencia-api.prueba.workers.dev${path}`, init), fullEnv, { fetchImpl });
  return { privateBucket, publicBucket, github, call, setDispatch: (status) => { dispatchStatus = status; } };
}

const chunkInit = ({ index, total, body, id = ID, origin = WEB_ORIGIN, name = 'Canción.mp3' }) => ({
  method: 'POST',
  headers: {
    'Content-Type': 'application/octet-stream',
    'X-Nombre-Archivo': encodeURIComponent(name),
    'X-Subida-Id': id,
    'X-Parte': String(index),
    'X-Partes': String(total),
    ...(origin ? { Origin: origin } : {}),
  },
  body,
});

const coverInit = (bytes, id = SONG, { origin = WEB_ORIGIN, type = 'image/jpeg' } = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': type, 'X-Portada-Id': id, ...(origin ? { Origin: origin } : {}) },
  body: bytes,
});

describe('salud y CORS', () => {
  test('GET /api/salud dice el trozo máximo y lleva la cabecera del Worker y CORS de la web', async () => {
    const { call } = setup();
    const response = await call('/api/salud', { headers: { Origin: WEB_ORIGIN } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, servicio: 'reminiscencia-api', trozoMaximo: WORKER_MAX_CHUNK_BYTES });
    assert.equal(response.headers.get(API_HEADER), '1');
    assert.equal(response.headers.get('access-control-allow-origin'), WEB_ORIGIN);
    assert.match(response.headers.get('access-control-expose-headers'), /X-Reminiscencia-Api/);
    assert.equal(response.headers.get('vary'), 'Origin');
  });

  test('el preflight de la web admite las cabeceras del contrato', async () => {
    const { call } = setup();
    const response = await call('/api/subir', { method: 'OPTIONS', headers: { Origin: WEB_ORIGIN, 'Access-Control-Request-Method': 'POST' } });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), WEB_ORIGIN);
    assert.match(response.headers.get('access-control-allow-methods'), /POST/);
    for (const name of ALLOWED_HEADERS) assert.ok(response.headers.get('access-control-allow-headers').includes(name), name);
  });

  test('otro origen: 403 sin CORS y sin tocar nada', async () => {
    const { call, privateBucket, github } = setup();
    for (const origin of ['https://malo.example', 'https://reminiscencia.vercel.app.malo.example', 'http://localhost.malo.example']) {
      const preflight = await call('/api/subir', { method: 'OPTIONS', headers: { Origin: origin } });
      assert.equal(preflight.status, 403);
      assert.equal(preflight.headers.get('access-control-allow-origin'), null);
      const response = await call('/api/subir', chunkInit({ index: 0, total: 1, body: OPUS, origin }));
      assert.equal(response.status, 403);
    }
    assert.equal(privateBucket.objects.size, 0);
    assert.equal(github.length, 0);
  });

  test('localhost y 127.0.0.1 solo con ALLOW_LOCALHOST="1" (nunca en producción) y ALLOWED_ORIGINS se admiten', () => {
    // Producción (sin la variable): el navegador de unas pruebas en localhost no puede hablar con el Worker real.
    assert.ok(!isAllowedOrigin('http://localhost:5173'));
    assert.ok(!isAllowedOrigin('http://127.0.0.1:41234', { ALLOW_LOCALHOST: '0' }));
    assert.ok(isAllowedOrigin('http://localhost:5173', { ALLOW_LOCALHOST: '1' }));
    assert.ok(isAllowedOrigin('http://127.0.0.1:41234', { ALLOW_LOCALHOST: '1' }));
    assert.ok(!isAllowedOrigin('https://localhost:5173', { ALLOW_LOCALHOST: '1' }));
    assert.ok(isAllowedOrigin('https://otra.example', { ALLOWED_ORIGINS: 'https://otra.example, https://mas.example' }));
    assert.ok(!isAllowedOrigin('https://otra.example', { ALLOWED_ORIGINS: '' }));
  });

  test('ruta desconocida: 404 con la cabecera del Worker', async () => {
    const response = await setup().call('/api/nada');
    assert.equal(response.status, 404);
    assert.equal(response.headers.get(API_HEADER), '1');
  });
});

describe('subida por el Worker', () => {
  test('subida completa en dos trozos de más de 4 MB: orden, manifiesto y aviso al workflow', async () => {
    const { call, privateBucket, github } = setup();
    const first = new Uint8Array(5 * 1024 * 1024);
    first.set(OPUS, 0);
    const second = new Uint8Array(6 * 1024 * 1024).fill(7);
    const one = await call('/api/subir', chunkInit({ index: 0, total: 2, body: first }));
    assert.equal(one.status, 200);
    assert.deepEqual(await one.json(), { ok: true, parte: 0, partes: 2, completa: false, repetido: false, nombre: null, mensaje: 'Trozo 1 de 2 recibido.' });
    assert.equal(github.length, 0);
    const two = await call('/api/subir', chunkInit({ index: 1, total: 2, body: second }));
    const reply = await two.json();
    assert.equal(two.status, 200);
    assert.equal(reply.completa, true);
    assert.equal(reply.nombre, 'Canción.opus');
    assert.deepEqual([...privateBucket.objects.keys()].sort(), [`entrada/${ID}/0.part`, `entrada/${ID}/1.part`, `entrada/${ID}/manifiesto.json`]);
    assert.deepEqual(JSON.parse(privateBucket.text(`entrada/${ID}/manifiesto.json`)), { nombre: 'Canción.opus', partes: 2 });
    assert.equal(github.length, 1);
    assert.deepEqual(github[0].body, { event_type: 'subida-web', client_payload: { id: ID } });
    assert.equal(github[0].auth, `Bearer ${TOKEN}`);
    assert.ok(!JSON.stringify(reply).includes(TOKEN));
    // Los trozos nunca se escriben sin la condición «solo si no existe».
    const puts = privateBucket.calls.filter((item) => item.op === 'put');
    assert.ok(puts.every((item) => item.options.onlyIf instanceof Headers && item.options.onlyIf.get('if-none-match') === '*'));
  });

  test('idempotencia: repetir un trozo igual vale; distinto, 409; el último repetido repite solo el aviso', async () => {
    const { call, privateBucket, github } = setup();
    assert.equal((await call('/api/subir', chunkInit({ index: 0, total: 2, body: OPUS }))).status, 200);
    const again = await (await call('/api/subir', chunkInit({ index: 0, total: 2, body: OPUS }))).json();
    assert.equal(again.repetido, true);
    const other = new Uint8Array(OPUS);
    other[other.length - 1] ^= 1;
    assert.equal((await call('/api/subir', chunkInit({ index: 0, total: 2, body: other }))).status, 409);
    assert.equal((await call('/api/subir', chunkInit({ index: 1, total: 2, body: new Uint8Array([1, 2]) }))).status, 200);
    assert.equal(github.length, 1);
    const repeat = await call('/api/subir', chunkInit({ index: 1, total: 2, body: new Uint8Array([1, 2]) }));
    assert.equal(repeat.status, 200);
    assert.equal((await repeat.json()).repetido, true);
    assert.equal(github.length, 2);
    assert.equal(privateBucket.objects.size, 3);
    // Una subida completa no admite trozos que no sean el último.
    assert.equal((await call('/api/subir', chunkInit({ index: 0, total: 2, body: OPUS }))).status, 409);
  });

  test('carrera: otro escribe el mismo trozo entre la lista y la escritura y se da por bueno', async () => {
    const { call, privateBucket } = setup();
    privateBucket.hooks.beforePut = (key) => {
      if (key.endsWith('/0.part') && !privateBucket.objects.has(key)) privateBucket.seed(key, OPUS);
    };
    const reply = await (await call('/api/subir', chunkInit({ index: 0, total: 2, body: OPUS }))).json();
    assert.deepEqual([reply.ok, reply.repetido], [true, true]);
  });

  test('faltan trozos anteriores: 409; si falla el aviso, 502 y el reintento avisa', async () => {
    const { call, github, setDispatch } = setup();
    assert.equal((await call('/api/subir', chunkInit({ index: 1, total: 2, body: OPUS }))).status, 409);
    setDispatch(500);
    assert.equal((await call('/api/subir', chunkInit({ index: 0, total: 1, body: OPUS }))).status, 502);
    setDispatch(204);
    const retry = await call('/api/subir', chunkInit({ index: 0, total: 1, body: OPUS }));
    assert.equal(retry.status, 200);
    assert.equal(github.filter((item) => item.path.endsWith('/dispatches')).length, 2);
  });

  test('rechazos: trozo de más de 32 MB (413), primero que no es Opus (415), GET (405), sin configurar (500)', async () => {
    const { call } = setup();
    const declared = chunkInit({ index: 0, total: 1, body: OPUS });
    declared.headers['Content-Length'] = String(WORKER_MAX_CHUNK_BYTES + 1);
    const big = await call('/api/subir', declared);
    assert.equal(big.status, 413);
    assert.match((await big.json()).error, /32 MB/);
    assert.equal((await call('/api/subir', chunkInit({ index: 0, total: 1, body: new Uint8Array(100).fill(1) }))).status, 415);
    assert.equal((await call('/api/subir', { headers: { Origin: WEB_ORIGIN } })).status, 405);
    const bare = setup({ env: { GITHUB_TOKEN: '', PRIVATE_BUCKET: undefined } });
    const missing = await bare.call('/api/subir', chunkInit({ index: 0, total: 1, body: OPUS }));
    assert.equal(missing.status, 500);
    assert.match((await missing.json()).error, /no está configurada/);
  });

  test('un fallo del bucket es un 502 sin detalles', async () => {
    const { call, privateBucket } = setup();
    privateBucket.hooks.beforePut = () => { throw new Error('secreto interno'); };
    const response = await call('/api/subir', chunkInit({ index: 0, total: 1, body: OPUS }));
    assert.equal(response.status, 502);
    assert.ok(!(await response.text()).includes('secreto interno'));
  });
});

describe('/api/editar retirado (fixes críticos ADR-0052)', () => {
  test('POST organize responde 410 con mensaje claro y no toca GitHub', async () => {
    const { call, github } = setup();
    const response = await call('/api/editar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: WEB_ORIGIN },
      body: JSON.stringify({ action: 'organize', payload: { op: 'edit_song', song_id: SONG, title: 'Nuevo' } }),
    });
    assert.equal(response.status, 410);
    const reply = await response.json();
    assert.equal(reply.ok, false);
    assert.match(reply.error, /ADR-0052/);
    assert.match(reply.error, /\/api\/catalogo\/edit/);
    assert.equal(github.length, 0);
  });

  test('GET ?incidencia=N también responde 410, no abre GitHub', async () => {
    const { call, github } = setup();
    const response = await call('/api/editar?incidencia=77', { headers: { Origin: WEB_ORIGIN } });
    assert.equal(response.status, 410);
    assert.equal(github.length, 0);
  });

  test('portada por /api/editar también responde 410 (usar /api/portada)', async () => {
    const { call, publicBucket, github } = setup({ env: { GITHUB_TOKEN: '' } });
    const response = await call('/api/editar', coverInit(jpeg(4), FOLDER));
    assert.equal(response.status, 410);
    assert.equal(github.length, 0);
    assert.equal(publicBucket.calls.filter((item) => item.op === 'put').length, 0);
  });
});

describe('portadas al instante', () => {
  test('POST /api/portada: imagen inmutable en el bucket público e índice actualizado, sin GitHub', async () => {
    const { call, publicBucket, github } = setup();
    const bytes = jpeg(1);
    const response = await call('/api/portada', coverInit(bytes));
    assert.equal(response.status, 200);
    const reply = await response.json();
    const key = `portadas/${SONG}-${hash16(bytes)}.jpg`;
    assert.deepEqual(reply, { ok: true, portada: key, url: `https://pub-8a005187082e401abad47cdee4ec88ab.r2.dev/${key}`, mensaje: COVER_DONE_MESSAGE });
    assert.match(key, COVER_KEY);
    assert.equal(publicBucket.objects.get(key).httpMetadata.cacheControl, IMAGE_CACHE_CONTROL);
    assert.equal(publicBucket.objects.get(key).httpMetadata.contentType, 'image/jpeg');
    assert.deepEqual(Object.fromEntries(parseCoverIndex(publicBucket.text(COVER_INDEX_KEY))), { [SONG]: key });
    assert.equal(publicBucket.objects.get(COVER_INDEX_KEY).httpMetadata.cacheControl, INDEX_CACHE_CONTROL);
    assert.equal(github.length, 0);
    // La primera escritura del índice es «solo si no existe».
    const indexPut = publicBucket.calls.find((item) => item.op === 'put' && item.key === COVER_INDEX_KEY);
    assert.equal(indexPut.options.onlyIf.get('if-none-match'), '*');
  });

  test('otra portada del mismo id la sustituye en el índice (con If-Match del ETag) y no borra la anterior', async () => {
    const { call, publicBucket } = setup();
    const first = await (await call('/api/portada', coverInit(jpeg(1)))).json();
    const etag = publicBucket.objects.get(COVER_INDEX_KEY).etag;
    const second = await (await call('/api/portada', coverInit(jpeg(2)))).json();
    assert.notEqual(first.portada, second.portada);
    assert.equal(parseCoverIndex(publicBucket.text(COVER_INDEX_KEY)).get(SONG), second.portada);
    assert.ok(publicBucket.objects.has(first.portada));
    const lastIndexPut = publicBucket.calls.filter((item) => item.op === 'put' && item.key === COVER_INDEX_KEY).at(-1);
    assert.deepEqual(lastIndexPut.options.onlyIf, { etagMatches: etag });
    // La misma imagen otra vez: mismo fichero y el índice no se reescribe.
    const before = publicBucket.calls.length;
    const again = await (await call('/api/portada', coverInit(jpeg(2)))).json();
    assert.equal(again.portada, second.portada);
    assert.equal(publicBucket.calls.slice(before).filter((item) => item.op === 'put' && item.key === COVER_INDEX_KEY).length, 0);
  });

  test('dos portadas a la vez: el índice se reintenta y conserva las dos', async () => {
    const { call, publicBucket } = setup();
    publicBucket.seed(COVER_INDEX_KEY, '{}');
    let raced = false;
    publicBucket.hooks.beforePut = (key) => {
      // Otra petición escribe la portada del álbum justo antes de la primera escritura del índice.
      if (key === COVER_INDEX_KEY && !raced) {
        raced = true;
        publicBucket.seed(COVER_INDEX_KEY, JSON.stringify({ [FOLDER]: `portadas/${FOLDER}-0123456789abcdef.jpg` }));
      }
    };
    const reply = await (await call('/api/portada', coverInit(jpeg(3)))).json();
    const index = parseCoverIndex(publicBucket.text(COVER_INDEX_KEY));
    assert.equal(index.get(SONG), reply.portada);
    assert.equal(index.get(FOLDER), `portadas/${FOLDER}-0123456789abcdef.jpg`);
    assert.equal(publicBucket.calls.filter((item) => item.op === 'put' && item.key === COVER_INDEX_KEY).length, 2);
  });

  test('si el índice cambia en cada intento, 503 tras los reintentos', async () => {
    const bucket = fakeR2();
    bucket.seed(COVER_INDEX_KEY, '{}');
    let others = 0;
    bucket.hooks.beforePut = (key) => {
      if (key !== COVER_INDEX_KEY) return;
      others += 1;
      bucket.seed(COVER_INDEX_KEY, JSON.stringify({ [FOLDER]: `portadas/${FOLDER}-${String(others).padStart(16, '0')}.jpg` }));
    };
    const sleeps = [];
    await assert.rejects(
      updateCoverIndex(bucket, SONG, `portadas/${SONG}-0123456789abcdef.jpg`, { attempts: 3, sleep: async (ms) => { sleeps.push(ms); } }),
      (error) => error.status === 503,
    );
    assert.equal(sleeps.length, 3);
  });

  test('rechazos de portada: no JPEG, id no válido, más de 1 MB, otro tipo, GET', async () => {
    const { call, publicBucket } = setup();
    assert.equal((await call('/api/portada', coverInit(new Uint8Array([1, 2, 3, 4, 5, 6])))).status, 400);
    assert.equal((await call('/api/portada', coverInit(jpeg(1), 'S123'))).status, 400);
    assert.equal((await call('/api/portada', coverInit(jpeg(1), 'F0123456789'))).status, 400);
    assert.equal((await call('/api/portada', coverInit(jpeg(1, 1024 * 1024 + 1)))).status, 413);
    assert.equal((await call('/api/portada', coverInit(jpeg(1), SONG, { type: 'image/png' }))).status, 415);
    assert.equal((await call('/api/portada')).status, 405);
    assert.equal(publicBucket.objects.size, 0);
  });

  test('sin bucket público: 500 claro', async () => {
    const { call } = setup({ env: { PUBLIC_BUCKET: undefined } });
    const response = await call('/api/portada', coverInit(jpeg(1)));
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /no están configuradas/);
  });

  test('GET /api/portadas devuelve el índice sin caché', async () => {
    const { call } = setup();
    const reply = await (await call('/api/portada', coverInit(jpeg(5)))).json();
    const response = await call('/api/portadas', { headers: { Origin: WEB_ORIGIN } });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { [SONG]: reply.portada });
  });
});

describe('audio público por el Worker (ADR-0031)', () => {
  const AUDIO_ID = 'S0123456789abcdef';
  const AUDIO_PATH = `/audio/${AUDIO_ID}.opus`;
  const BYTES = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);
  const withAudio = (env) => {
    const world = setup(env ? { env } : {});
    world.publicBucket.seed(`audio/${AUDIO_ID}.opus`, BYTES, { contentType: 'audio/ogg' });
    world.publicBucket.calls.length = 0;
    return world;
  };
  const bytesOf = async (response) => new Uint8Array(await response.arrayBuffer());

  test('GET sin Range: 200 con el audio entero, tipo Opus, caché de un año, ETag y la cabecera del Worker', async () => {
    const { call, publicBucket } = withAudio();
    const response = await call(AUDIO_PATH);
    assert.equal(response.status, 200);
    assert.deepEqual(await bytesOf(response), BYTES);
    assert.equal(response.headers.get('content-type'), 'audio/ogg; codecs=opus');
    assert.equal(response.headers.get('accept-ranges'), 'bytes');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(response.headers.get('content-length'), '1000');
    assert.equal(response.headers.get('etag'), `"${createHash('md5').update(BYTES).digest('hex')}"`);
    assert.equal(response.headers.get(API_HEADER), '1');
    // Sin Origin (la APK, el elemento <audio>): se atiende, sin CORS.
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    // Una sola lectura del bucket, sin head().
    assert.deepEqual(publicBucket.calls.map((item) => item.op), ['get']);
  });

  test('CORS para la web: expone Content-Range, Content-Length, Accept-Ranges y ETag; preflight con Range y HEAD', async () => {
    const { call } = withAudio();
    const response = await call(AUDIO_PATH, { headers: { Origin: WEB_ORIGIN, Range: 'bytes=0-9' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('access-control-allow-origin'), WEB_ORIGIN);
    const exposed = response.headers.get('access-control-expose-headers').split(',').map((item) => item.trim());
    for (const name of [API_HEADER, 'Content-Range', 'Content-Length', 'Accept-Ranges', 'ETag']) assert.ok(exposed.includes(name), name);
    const preflight = await call(AUDIO_PATH, { method: 'OPTIONS', headers: { Origin: WEB_ORIGIN, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'range' } });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers'), /\bRange\b/);
    assert.match(preflight.headers.get('access-control-allow-methods'), /HEAD/);
  });

  test('otro origen: 403 sin leer el bucket', async () => {
    const { call, publicBucket } = withAudio();
    const response = await call(AUDIO_PATH, { headers: { Origin: 'https://malo.example' } });
    assert.equal(response.status, 403);
    assert.equal(publicBucket.calls.length, 0);
  });

  test('rangos de un tramo: 206 con Content-Range, leídos por R2 (range) del mismo objeto, también abiertos y sufijos', async () => {
    const { call, publicBucket } = withAudio();
    const cases = [
      ['bytes=0-99', 0, 99],
      ['bytes=990-', 990, 999],
      ['bytes=-10', 990, 999],
      ['bytes=500-5000', 500, 999],
      ['bytes=0-0', 0, 0],
      ['bytes=-5000', 0, 999],
    ];
    for (const [header, start, end] of cases) {
      publicBucket.calls.length = 0;
      const response = await call(AUDIO_PATH, { headers: { Range: header } });
      assert.equal(response.status, 206, header);
      assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/1000`, header);
      assert.equal(response.headers.get('content-length'), String(end - start + 1), header);
      assert.equal(response.headers.get('content-type'), 'audio/ogg; codecs=opus');
      assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.deepEqual(await bytesOf(response), BYTES.slice(start, end + 1), header);
      const get = publicBucket.calls.find((item) => item.op === 'get');
      assert.deepEqual(get.options.range, { offset: start, length: end - start + 1 }, header);
      assert.deepEqual(get.options.onlyIf, { etagMatches: publicBucket.objects.get(get.key).etag }, header);
    }
  });

  test('rango fuera del audio: 416 con Content-Range bytes */tamaño; rango inválido o de varios tramos: 200 entero', async () => {
    const { call } = withAudio();
    for (const header of ['bytes=1000-', 'bytes=5000-6000', 'bytes=-0']) {
      const response = await call(AUDIO_PATH, { headers: { Range: header } });
      assert.equal(response.status, 416, header);
      assert.equal(response.headers.get('content-range'), 'bytes */1000', header);
    }
    for (const header of ['bytes=0-1,5-6', 'items=0-5', 'bytes=9-3', 'bytes=abc']) {
      const response = await call(AUDIO_PATH, { headers: { Range: header } });
      assert.equal(response.status, 200, header);
      assert.equal(response.headers.get('content-range'), null, header);
      assert.equal((await bytesOf(response)).length, 1000, header);
    }
  });

  test('If-Range con otra etiqueta: se ignora el Range y se sirve entero; con la suya, el tramo', async () => {
    const { call } = withAudio();
    const etag = (await call(AUDIO_PATH, { method: 'HEAD' })).headers.get('etag');
    assert.equal((await call(AUDIO_PATH, { headers: { Range: 'bytes=0-9', 'If-Range': '"otra"' } })).status, 200);
    assert.equal((await call(AUDIO_PATH, { headers: { Range: 'bytes=0-9', 'If-Range': etag } })).status, 206);
  });

  test('HEAD: cabeceras sin cuerpo (entero o tramo) y sin leer el audio', async () => {
    const { call, publicBucket } = withAudio();
    const whole = await call(AUDIO_PATH, { method: 'HEAD' });
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('content-length'), '1000');
    assert.equal(whole.headers.get('content-type'), 'audio/ogg; codecs=opus');
    assert.equal(whole.headers.get('accept-ranges'), 'bytes');
    assert.equal((await bytesOf(whole)).length, 0);
    const part = await call(AUDIO_PATH, { method: 'HEAD', headers: { Range: 'bytes=10-19' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 10-19/1000');
    assert.equal(part.headers.get('content-length'), '10');
    assert.ok(publicBucket.calls.every((item) => item.op === 'head'));
    assert.equal((await call('/audio/S00000000000000ff.opus', { method: 'HEAD' })).status, 404);
  });

  test('If-None-Match con su ETag: 304 sin cuerpo (GET, HEAD y con Range); con otra: 200', async () => {
    const { call } = withAudio();
    const etag = (await call(AUDIO_PATH)).headers.get('etag');
    for (const [init, label] of [
      [{ headers: { 'If-None-Match': etag } }, 'GET'],
      [{ headers: { 'If-None-Match': `W/${etag}` } }, 'GET débil'],
      [{ headers: { 'If-None-Match': `"otra", ${etag}` } }, 'GET lista'],
      [{ headers: { 'If-None-Match': '*' } }, 'GET *'],
      [{ method: 'HEAD', headers: { 'If-None-Match': etag } }, 'HEAD'],
      [{ headers: { 'If-None-Match': etag, Range: 'bytes=0-9' } }, 'Range'],
    ]) {
      const response = await call(AUDIO_PATH, init);
      assert.equal(response.status, 304, label);
      assert.equal(response.headers.get('etag'), etag, label);
      assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable', label);
      assert.equal((await bytesOf(response)).length, 0, label);
    }
    const changed = await call(AUDIO_PATH, { headers: { 'If-None-Match': '"otra"' } });
    assert.equal(changed.status, 200);
    assert.equal((await bytesOf(changed)).length, 1000);
  });

  test('audio que no está en el bucket público (privado o inexistente): 404 sin caché', async () => {
    const { call } = withAudio();
    const response = await call('/audio/S00000000000000ff.opus');
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get(API_HEADER), '1');
    assert.equal((await call('/audio/S00000000000000ff.opus', { headers: { Range: 'bytes=0-9' } })).status, 404);
  });

  test('ids no válidos y rutas fuera de audio/: 404 sin tocar el bucket', async () => {
    const { call, publicBucket } = withAudio();
    publicBucket.seed('portadas/indice.json', '{}');
    publicBucket.seed('audio/L0123456789abcdef.opus', BYTES);
    publicBucket.calls.length = 0;
    for (const path of [
      '/audio/L0123456789abcdef.opus', // subida local de un navegador
      '/audio/S0123456789ABCDEF.opus', // mayúsculas
      '/audio/S0123456789abcde.opus', // 15 hex
      '/audio/S0123456789abcdef0.opus', // 17 hex
      '/audio/S0123456789abcdef.mp3',
      '/audio/S0123456789abcdef.opus/x',
      '/audio/..%2Fportadas%2Findice.json',
      '/audio/%2e%2e/portadas/indice.json',
      '/audio/',
      '/audio/portadas/indice.json',
      '/audio/../portadas/indice.json',
    ]) {
      const response = await call(path);
      assert.equal(response.status, 404, path);
    }
    assert.equal(publicBucket.calls.length, 0);
  });

  test('POST u otro método: 405; sin bucket público: 503; R2 que falla: 502', async () => {
    const { call } = withAudio();
    const post = await call(AUDIO_PATH, { method: 'POST', body: 'x' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
    const noBucket = await setup({ env: { PUBLIC_BUCKET: undefined } }).call(AUDIO_PATH);
    assert.equal(noBucket.status, 503);
    assert.equal(noBucket.headers.get(API_HEADER), '1');
    const failing = fakeR2({ failOn: (operation) => operation === 'get' || operation === 'head' });
    for (const init of [{}, { headers: { Range: 'bytes=0-9' } }]) {
      const broken = await handleRequest(new Request(`https://w.example${AUDIO_PATH}`, init), { PUBLIC_BUCKET: failing });
      assert.equal(broken.status, 502);
      assert.equal(broken.headers.get(API_HEADER), '1');
    }
  });

  test('si el audio cambia entre head() y get(), 503 para reintentar (nunca un tramo de otro fichero)', async () => {
    const { call, publicBucket } = withAudio();
    const originalHead = publicBucket.head;
    publicBucket.head = async (key) => {
      const meta = await originalHead(key);
      publicBucket.seed(key, BYTES.slice(0, 500));
      return meta;
    };
    const response = await call(AUDIO_PATH, { headers: { Range: 'bytes=0-9' } });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '1');
  });
});

describe('web en Cloudflare (ADR-0034) y YouTube por Netlify con fallback propio del Worker (ADR-0038)', () => {
  const SITE = 'https://reminiscencia.cometia.es';
  // La memoria de salud de los upstreams es de módulo (por isolate): cada caso empieza limpio.
  beforeEach(() => resetYoutubeUpstreamHealth());
  /** Binding ASSETS simulado: anota lo que se le pide. */
  const fakeAssets = () => {
    const seen = [];
    return {
      seen,
      fetch: async (request) => {
        seen.push(new URL(request.url).pathname);
        return new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      },
    };
  };
  /** Respuesta con la cabecera-marca (ADR-0038): simula que NUESTRA función de YouTube se ejecutó en el upstream. */
  const marked = (body = '{"items":[]}', init = {}) => new Response(body, {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json', [YOUTUBE_MARK_HEADER]: '1', ...(init.headers ?? {}) },
  });
  /** WAV mínimo usable (≥ 5 MB; fix 2026-12-24 contra WAVs truncados del pool). Header RIFF/WAVE real. */
  const FAKE_WAV_SIZE = 5 * 1024 * 1024 + 128;
  const fakeWav = () => {
    const wav = new Uint8Array(FAKE_WAV_SIZE);
    wav.set(new TextEncoder().encode('RIFF'), 0);
    wav.set(new TextEncoder().encode('WAVE'), 8);
    return wav;
  };

  test('el dominio propio es un origen admitido; el de Vercel sigue en la lista por si llega alguna petición residual', async () => {
    assert.equal(SITE_ORIGIN, SITE);
    assert.ok(isAllowedOrigin(SITE));
    // WEB_ORIGIN (vercel.app) se mantiene aquí aunque ahora solo redirige a cometia.es (2026-12-14): una petición
    // residual con Origin: vercel.app (p. ej. un service worker viejo) debe seguir pasando el CORS, no romperse.
    assert.ok(isAllowedOrigin(WEB_ORIGIN));
    assert.ok(!isAllowedOrigin('https://otra.cometia.es'));
    assert.ok(!isAllowedOrigin('https://reminiscencia.cometia.es.malo.example'));
    const { call } = setup();
    const response = await call('/api/salud', { headers: { Origin: SITE } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), SITE);
  });

  test('lo que no es /api/* ni /audio/* lo sirve ASSETS, sin pasar por CORS ni por las rutas del API', async () => {
    const assets = fakeAssets();
    const env = { ASSETS: assets, PUBLIC_BUCKET: fakeR2() };
    const paths = ['/', '/index.html', '/data/songs.json', '/js/app.js', '/api', '/apis/x'];
    for (const path of paths) {
      const response = await handleRequest(new Request(`${SITE}${path}`, { headers: { Origin: 'https://malo.example' } }), env);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get(API_HEADER), null, path);
    }
    assert.deepEqual(assets.seen, paths);
    // El API y el audio siguen siendo del Worker.
    const health = await handleRequest(new Request(`${SITE}/api/salud`), env);
    assert.equal(health.headers.get(API_HEADER), '1');
    const audio = await handleRequest(new Request(`${SITE}/audio/S0000000000000001.opus`), env);
    assert.equal(audio.status, 404);
    assert.equal(audio.headers.get(API_HEADER), '1');
    assert.equal(assets.seen.length, paths.length);
  });

  test('youtubeUpstreams: por defecto solo Netlify (Vercel retirado 2026-12-14); env.YOUTUBE_UPSTREAMS lo cambia', () => {
    assert.equal(YOUTUBE_UPSTREAM, NETLIFY_ORIGIN);
    assert.deepEqual([...DEFAULT_YOUTUBE_UPSTREAMS], [NETLIFY_ORIGIN]);
    assert.deepEqual(youtubeUpstreams(), [NETLIFY_ORIGIN]);
    assert.deepEqual(youtubeUpstreams({}), [NETLIFY_ORIGIN]);
    assert.deepEqual(youtubeUpstreams({ YOUTUBE_UPSTREAMS: '' }), [NETLIFY_ORIGIN]);
    assert.deepEqual(youtubeUpstreams({ YOUTUBE_UPSTREAMS: 'https://a.test, https://b.test ' }), ['https://a.test', 'https://b.test']);
  });

  test('convert/status/download los ejecuta el propio Worker (nativo), sin reenviar a ninguna plataforma', async () => {
    // convert: valida la URL y llama al conversor (api.yttowav.org), no a Vercel/Netlify.
    const convertCalls = [];
    const convert = await handleRequest(new Request(`${SITE}/api/youtube/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: SITE },
      body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abcdefghijk', title: 'Tema' }),
    }), {}, {
      fetchImpl: async (url, init) => {
        convertCalls.push({ url: String(url), body: init?.body });
        return new Response(JSON.stringify({ jobId: 'job_1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });
    assert.equal(convert.status, 200);
    assert.deepEqual(await convert.json(), { jobId: 'job_1' });
    assert.equal(convert.headers.get(API_HEADER), '1');
    assert.equal(convert.headers.get(YOUTUBE_MARK_HEADER), '1', 'la respuesta nativa también lleva la cabecera-marca');
    assert.equal(convert.headers.get('access-control-allow-origin'), SITE);
    assert.equal(convertCalls.length, 1);
    assert.ok(convertCalls[0].url.startsWith('https://api.yttowav.org/api/convert'), 'va al conversor, no a una plataforma');

    // status: filtra y normaliza (no acepta una URL de descarga externa).
    const status = await handleRequest(new Request(`${SITE}/api/youtube/status?jobId=job_1`), {}, {
      fetchImpl: async () => new Response(JSON.stringify({ status: 'completed', downloadUrl: 'https://attacker.test/x' }), { status: 200 }),
    });
    assert.deepEqual(await status.json(), { status: 'completed' });
    assert.equal(status.headers.get(YOUTUBE_MARK_HEADER), '1');

    // download: transmite el WAV del conversor en flujo.
    const downloadUrls = [];
    const download = await handleRequest(new Request(`${SITE}/api/youtube/download?jobId=job_1`), {}, {
      fetchImpl: async (url) => {
        downloadUrls.push(String(url));
        if (String(url).includes('/api/status')) return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
        return new Response(fakeWav(), { status: 200, headers: { 'content-type': 'audio/wav', 'content-length': String(FAKE_WAV_SIZE) } });
      },
    });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'audio/wav');
    assert.equal(download.headers.get(YOUTUBE_MARK_HEADER), '1');
    assert.equal((await download.arrayBuffer()).byteLength, FAKE_WAV_SIZE);
    assert.ok(downloadUrls.some((url) => url.startsWith('https://api.yttowav.org/api/download/')));
  });

  test('search/playlist se reenvían al upstream (Netlify) con la cabecera-marca: método, ruta, cuerpo y cabeceras útiles', async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      const target = new URL(url);
      calls.push({ origin: target.origin, url: target.href, method: init.method, headers: new Headers(init.headers), body: init.body, redirect: init.redirect });
      return marked('{"items":[]}', { headers: { 'X-Nf-Request-Id': 'nf1' } });
    };
    const search = await handleRequest(new Request(`${SITE}/api/youtube/search?q=bolero`, {
      headers: { Origin: SITE, 'X-Homeostasia-Trace': 't1', Cookie: 'no', Authorization: 'no' },
    }), {}, { fetchImpl });
    assert.equal(search.status, 200);
    assert.equal(search.headers.get('access-control-allow-origin'), SITE);
    assert.equal(search.headers.get('x-nf-request-id'), 'nf1');
    assert.equal(search.headers.get(API_HEADER), '1');
    assert.equal(calls.length, 1);
    const [sent] = calls;
    assert.equal(sent.origin, YOUTUBE_UPSTREAM, 'Netlify es el único upstream por defecto');
    assert.equal(sent.url, `${YOUTUBE_UPSTREAM}/api/youtube/search?q=bolero`);
    assert.equal(sent.method, 'GET');
    assert.equal(sent.body, undefined);
    assert.equal(sent.headers.get('x-homeostasia-trace'), 't1');
    assert.equal(sent.headers.get('cookie'), null);
    assert.equal(sent.headers.get('authorization'), null);
    assert.equal(sent.headers.get('origin'), null);
    assert.equal(sent.redirect, 'manual');

    const playlist = await handleRequest(new Request(`${SITE}/api/youtube/playlist?url=https%3A%2F%2Fwww.youtube.com%2Fplaylist%3Flist%3DPL1`), {}, { fetchImpl });
    assert.equal(playlist.status, 200);
    assert.equal(calls[1].url, `${YOUTUBE_UPSTREAM}/api/youtube/playlist?url=https%3A%2F%2Fwww.youtube.com%2Fplaylist%3Flist%3DPL1`);
  });

  test('un error legítimo de la función de Netlify (502 CON cabecera-marca) se devuelve tal cual, sin caer al scraping', async () => {
    const tried = [];
    const fetchImpl = async (url) => {
      tried.push(new URL(url).origin);
      return marked('{"ok":false,"error":"YouTube devolvió demasiados datos."}', { status: 502 });
    };
    const response = await handleRequest(new Request(`${SITE}/api/youtube/search?q=x`), {}, { fetchImpl });
    assert.equal(response.status, 502);
    assert.deepEqual(tried, [NETLIFY_ORIGIN], 'un error de la función no es una caída de plataforma');
    assert.equal((await response.json()).ok, false);
  });

  test('fallback a YT Music cuando el upstream de Netlify cae (ADR-0038 ampliado 2026-11-24): /search sirve desde el Worker', async () => {
    const { resetMusicCredsCache } = await import('../../frontend/web/server/youtube-music.js');
    resetMusicCredsCache();
    // Variante del caso real del 2026-11-24 adaptada a 2026-12-14 (Vercel retirado, solo Netlify como upstream):
    // Netlify con cupo mensual agotado (usage_exceeded, un 429 sin la cabecera-marca). El Worker tiene que caer a
    // searchYoutubeMusic directamente y servir el /search.
    const fetchImpl = async (url) => {
      const u = new URL(url);
      if (u.origin === NETLIFY_ORIGIN) return new Response('{"error":"usage_exceeded"}', { status: 429 });
      // YouTube Music home (devuelve el HTML con las creds de InnerTube)
      if (u.hostname === 'music.youtube.com' && u.pathname === '/') {
        return new Response(
          '<html>var ytcfg = {"INNERTUBE_API_KEY":"TEST_KEY","INNERTUBE_CLIENT_VERSION":"1.20260101.01.00"};</html>',
          { status: 200, headers: { 'Content-Type': 'text/html' } },
        );
      }
      // YouTube Music search API
      if (u.hostname === 'music.youtube.com' && u.pathname.includes('/youtubei/v1/search')) {
        const body = JSON.stringify({
          contents: { tabbedSearchResultsRenderer: { tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [
            { musicShelfRenderer: { contents: [
              { musicResponsiveListItemRenderer: {
                flexColumns: [
                  { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Orgullo Banderillero' }] } } },
                  // cols[1] lleva artista + bullets + duración, que es como YT Music lo serializa en el renderer
                  { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [
                    { text: 'SFDK' }, { text: ' • ' }, { text: '4:28' },
                  ] } } },
                ],
                navigationEndpoint: { watchEndpoint: { videoId: 'abcdefghijk' } },
              } },
            ] } },
          ] } } } }] } },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new TypeError('fetch failed');
    };
    const response = await handleRequest(new Request(`${SITE}/api/youtube/search?q=SFDK+Orgullo+Banderillero`), {}, { fetchImpl });
    assert.equal(response.status, 200);
    // La respuesta trae la cabecera-marca para que el navegador vea que es del Worker, no de la plataforma.
    assert.equal(response.headers.get('X-Reminiscencia-Youtube'), 'worker-fallback');
    const data = await response.json();
    assert.ok(Array.isArray(data.items));
    assert.ok(data.items.length > 0, 'YT Music devolvió candidatos cuando los upstreams estaban caídos');
  });

  test('fallback de /playlist: con upstreams caídos, scrapeamos youtube.com/playlist (ADR-0038 ampliado 2026-11-25)', async () => {
    // YouTube migró en 2026-11 a `lockupViewModel` — nuestro parser acepta tanto ese como el antiguo
    // `playlistVideoRenderer`. Antes, con ambos upstreams caídos, importar una playlist daba 502.
    const ytInitialData = {
      header: { pageHeaderRenderer: { pageTitle: 'Mi Lista' } },
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [{ playlistVideoListRenderer: { contents: [
            // Formato clásico (sigue funcionando).
            { playlistVideoRenderer: { videoId: 'aaaaaaaaaaa', title: { runs: [{ text: 'Primera' }] } } },
            // Formato nuevo (lockupViewModel).
            { lockupViewModel: {
              contentId: 'bbbbbbbbbbb',
              contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
              metadata: { lockupMetadataViewModel: { title: { content: 'Segunda' } } },
            } },
          ] } }] } }] } } } }],
        },
      },
    };
    const page = `<!doctype html><html><head></head><body>
      <script>var ytInitialData = ${JSON.stringify(ytInitialData)};</script>
    </body></html>`;
    const fetchImpl = async (url) => {
      const u = new URL(String(url));
      // Netlify caído (único upstream desde 2026-12-14).
      if (u.hostname === 'reminiscencia.netlify.app') {
        return new Response('', { status: 402 });
      }
      if (u.hostname === 'www.youtube.com' && u.pathname === '/playlist') {
        return new Response(page, { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      throw new TypeError('fetch failed');
    };
    const response = await handleRequest(
      new Request(`${SITE}/api/youtube/playlist?list=PLabc123`),
      {},
      { fetchImpl },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Reminiscencia-Youtube'), 'worker-fallback');
    const data = await response.json();
    assert.equal(data.title, 'Mi Lista');
    assert.equal(data.items.length, 2);
    assert.match(data.items[0].url, /aaaaaaaaaaa/);
    // Contrato de `/playlist` que espera homeostasia.js (ADR-0038 ampliado 2026-11-25): `playlist.{id,title}`.
    assert.equal(data.playlist?.id, 'PLabc123');
    assert.equal(data.playlist?.title, 'Mi Lista');
  });

  test('fallback de /playlist con URL de VÍDEO suelto: resuelve el título vía oEmbed (ADR-0038 ampliado 2026-11-25)', async () => {
    // Un enlace de vídeo (no playlist) por `/api/youtube/playlist` antes caía a 502 cuando Vercel+Netlify estaban caídos:
    // el scrape de youtube.com/playlist no aplicaba (no hay `list=`) y no había alternativa. Ahora el Worker resuelve el
    // título con oEmbed de YouTube (público, sin API key).
    const fetchImpl = async (url) => {
      const u = new URL(String(url));
      if (u.hostname === 'reminiscencia.netlify.app') {
        return new Response('', { status: 402 });
      }
      if (u.hostname === 'www.youtube.com' && u.pathname === '/oembed') {
        return new Response(JSON.stringify({ title: 'SIX the Musical - Haus of Holbein' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new TypeError('fetch failed');
    };
    const response = await handleRequest(
      new Request(`${SITE}/api/youtube/playlist?url=${encodeURIComponent('https://youtu.be/KbyNfnlPCn4?si=JWMuxvGNz6QKuiOh')}`),
      {},
      { fetchImpl },
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Reminiscencia-Youtube'), 'worker-fallback');
    const data = await response.json();
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].title, 'SIX the Musical - Haus of Holbein');
    assert.equal(data.items[0].url, 'https://www.youtube.com/watch?v=KbyNfnlPCn4');
  });

  test('si ningún upstream responde, 502 con la cabecera del Worker; otro origen, 403 sin reenviar', async () => {
    const failing = async () => { throw new TypeError('fetch failed'); };
    const down = await handleRequest(new Request(`${SITE}/api/youtube/search?q=x`), {}, { fetchImpl: failing });
    assert.equal(down.status, 502);
    assert.equal(down.headers.get(API_HEADER), '1');
    assert.equal((await down.json()).ok, false);

    const calls = [];
    const fetchImpl = async (url) => { calls.push(String(url)); return marked(); };
    const foreign = await handleRequest(new Request(`${SITE}/api/youtube/search?q=x`, { headers: { Origin: 'https://malo.example' } }), {}, { fetchImpl });
    assert.equal(foreign.status, 403);
    assert.equal(calls.length, 0);
  });

  test('/api/subir sigue siendo del Worker en el dominio propio (no se reenvía a Vercel)', async () => {
    const { call, privateBucket } = setup();
    const response = await call('/api/subir', chunkInit({ index: 0, total: 1, body: OPUS, origin: SITE }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), SITE);
    assert.ok(privateBucket.objects.size > 0);
  });
});

describe('rate limit de la API (ADR-0046)', () => {
  // Limitador simulado con la forma del binding de Cloudflare: { limit: async ({key}) => ({success}) }.
  const fakeLimiter = (success) => {
    const keys = [];
    return { keys, limit: async ({ key }) => { keys.push(key); return { success }; } };
  };

  test('sin binding (fail-open) una petición de API no se bloquea', async () => {
    const { call } = setup(); // fullEnv no trae API_RATE_LIMITER
    const response = await call('/api/salud', { headers: { Origin: WEB_ORIGIN } });
    assert.equal(response.status, 200);
  });

  test('cuando el limitador dice que no, /api/* responde 429 antes de enrutar', async () => {
    const limiter = fakeLimiter(false);
    const { call } = setup({ env: { API_RATE_LIMITER: limiter } });
    const response = await call('/api/portadas', { headers: { Origin: WEB_ORIGIN } });
    assert.equal(response.status, 429);
    assert.equal(limiter.keys.length, 1, 'se consultó el limitador una vez');
  });

  test('la comprobación de salud NO está limitada (ni aunque el limitador niegue)', async () => {
    const limiter = fakeLimiter(false);
    const { call } = setup({ env: { API_RATE_LIMITER: limiter } });
    const response = await call('/api/salud', { headers: { Origin: WEB_ORIGIN } });
    assert.equal(response.status, 200);
    assert.equal(limiter.keys.length, 0, '/api/salud no consulta el limitador');
  });

  test('el audio NO está limitado (reproducción con rangos)', async () => {
    const limiter = fakeLimiter(false);
    const { call } = setup({ env: { API_RATE_LIMITER: limiter } });
    const response = await call('/audio/S0000000000000004.opus');
    assert.notEqual(response.status, 429);
    assert.equal(limiter.keys.length, 0, '/audio/ no consulta el limitador');
  });

  test('cuando el limitador permite, la API sigue su curso', async () => {
    const limiter = fakeLimiter(true);
    const { call } = setup({ env: { API_RATE_LIMITER: limiter } });
    const response = await call('/api/salud', { headers: { Origin: WEB_ORIGIN } });
    assert.equal(response.status, 200);
  });
});

// ─── ADR-0052: catálogo e historial en R2 ─────────────────────────────────────
describe('catálogo en R2 (ADR-0052)', () => {
  const AUTH = 'pass_de_prueba_para_X_Auth_que_no_sale_a_logs';
  const seededCatalog = () => ({
    version: 7,
    folders: [{ id: 'F0000000000000001', name: 'Álbum 1', parent_id: null }],
    songs: [
      { id: 'S0000000000000010', title: 'Antigua', artist: 'A1', year: 2000, tags: [], folder_id: 'F0000000000000001', sha256: 'sha_antigua' },
      { id: 'S0000000000000011', title: 'Otra',    artist: 'A2', year: 2001, tags: [], folder_id: null,                sha256: 'sha_otra' },
    ],
    updated_at: '2026-11-25T10:00:00.000Z',
  });
  const callCat = (env = {}) => {
    const publicBucket = fakeR2();
    const privateBucket = fakeR2();
    const fullEnv = { AUTH_PASSWORD: AUTH, GITHUB_TOKEN: TOKEN, PRIVATE_BUCKET: privateBucket, PUBLIC_BUCKET: publicBucket, ALLOW_LOCALHOST: '1', ...env };
    const call = (path, init = {}) => handleRequest(new Request(`https://reminiscencia-api.prueba.workers.dev${path}`, init), fullEnv);
    return { call, publicBucket, privateBucket };
  };
  const seed = (bucket, catalog) => bucket.seed('catalog/catalog.json', JSON.stringify(catalog), { contentType: 'application/json; charset=utf-8' });
  /** Sube un fichero al bucket privado (sin audio en el servidor no se publica nada; ADR-0059) y devuelve lo que manda el cliente. */
  const uploaded = (bucket, name) => {
    const bytes = new TextEncoder().encode(`OggS audio de prueba de ${name}`);
    const uploadId = `subida-${name}`;
    bucket.seed(`entrada/${uploadId}/${name}.opus`, bytes);
    return { sha256: createHash('sha256').update(bytes).digest('hex'), size_bytes: bytes.length, upload_id: uploadId };
  };

  test('GET /api/catalogo/latest sin catálogo subido devuelve 503', async () => {
    const { call } = callCat();
    const response = await call('/api/catalogo/latest');
    assert.equal(response.status, 503);
    const data = await response.json();
    assert.equal(data.ok, false);
    assert.match(data.error, /migrado/);
  });

  test('GET /api/catalogo/latest con catálogo devuelve 200 + ETag y el contenido', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/latest');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('etag'), 'W/"v7"');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.equal(data.version, 7);
    assert.equal(data.songs.length, 2);
  });

  test('POST /api/catalogo/edit sin X-Auth devuelve 401', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'rename_song', params: { song_id: 'S0000000000000010', new_title: 'Nueva' }, if_match: 7 }) });
    assert.equal(response.status, 401);
    assert.equal(publicBucket.text('catalog/catalog.json').includes('"version":7'), true);
  });

  test('POST /api/catalogo/edit con X-Auth mala devuelve 401 (timing-safe: no early return por longitud)', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const malBreve = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': 'x' }, body: '{}' });
    assert.equal(malBreve.status, 401);
    const malLarga = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': `${AUTH}____extra` }, body: '{}' });
    assert.equal(malLarga.status, 401);
    const malPrimerByte = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH.replace(/^./, '!') }, body: '{}' });
    assert.equal(malPrimerByte.status, 401);
  });

  test('POST /api/catalogo/edit con if_match desactualizado devuelve 412', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'rename_song', params: { song_id: 'S0000000000000010', new_title: 'X' }, if_match: 3 }) });
    assert.equal(response.status, 412);
    const data = await response.json();
    assert.equal(data.current_version, 7);
  });

  test('POST /api/catalogo/edit con rename_song válido incrementa versión, registra evento y escribe snapshot diaria', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'rename_song', params: { song_id: 'S0000000000000010', new_title: 'Antigua (mejor título)' }, if_match: 7 }) });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.version, 8);
    assert.equal(data.event.kind, 'rename_song');
    assert.equal(data.event.version_before, 7);
    assert.equal(data.event.version_after, 8);
    // catálogo nuevo escrito
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    assert.equal(catalog.version, 8);
    assert.equal(catalog.songs.find((s) => s.id === 'S0000000000000010').title, 'Antigua (mejor título)');
    // historial: el fichero latest.jsonl trae el evento, y hay un fichero history/YYYY/MM/<ulid>.json
    const jsonl = publicBucket.text('history/latest.jsonl');
    assert.ok(jsonl && jsonl.includes('"kind":"rename_song"'), 'latest.jsonl tiene el evento');
    const hasEventFile = [...publicBucket.objects.keys()].some((k) => /^history\/\d{4}\/\d{2}\/[A-Z0-9]{26}\.json$/.test(k));
    assert.ok(hasEventFile, 'hay un fichero history/YYYY/MM/<ulid>.json');
    // snapshot diaria (primer cambio del día)
    const hasDaily = [...publicBucket.objects.keys()].some((k) => /^snapshots\/\d{4}-\d{2}-\d{2}\.json$/.test(k));
    assert.ok(hasDaily, 'se creó snapshot del día');
    // snapshot por versión anterior (para rollback)
    assert.ok(publicBucket.text('snapshots/by-version/v7.json'), 'se guardó snapshot by-version/v7.json');
  });

  test('dos POST en paralelo con el mismo if_match: uno 200 y el otro 423 o 412', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    // Metemos un retardo artificial en el put del catálogo para asegurar que los dos coinciden dentro del lock.
    let primeroEnLock = null;
    publicBucket.hooks.beforePut = async (key) => {
      if (key === 'catalog/catalog.json' && primeroEnLock === null) {
        primeroEnLock = Promise.resolve();
        await primeroEnLock;
      }
    };
    const edit = () => call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'rename_song', params: { song_id: 'S0000000000000010', new_title: 'A' }, if_match: 7 }) });
    const [r1, r2] = await Promise.all([edit(), edit()]);
    const statuses = [r1.status, r2.status].sort();
    // Al menos una debe pasar (200) y la otra debe perder (423 lock o 412 if_match una vez liberado).
    assert.ok(statuses.includes(200), `una debería ser 200, llegaron ${statuses}`);
    assert.ok(statuses.includes(412) || statuses.includes(423), `la otra debe ser 412 o 423, llegaron ${statuses}`);
    // La versión acaba en 8 (solo un escritor ganó).
    assert.equal(JSON.parse(publicBucket.text('catalog/catalog.json')).version, 8);
  });

  test('POST /api/buzon/publish añade canciones con ids nuevos y added_at ISO', async () => {
    const { call, publicBucket, privateBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/buzon/publish', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({
      songs: [{ title: 'Nueva 1', artist: 'Buzón', duration_s: 120, codec: 'opus', ...uploaded(privateBucket, 'nueva-1') }],
      if_match: 7,
    }) });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.version, 8);
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    assert.equal(catalog.songs.length, 3);
    const added = catalog.songs.find((s) => s.title === 'Nueva 1');
    assert.ok(/^S[0-9a-f]{16}$/.test(added.id), `id generado: ${added.id}`);
    assert.ok(!Number.isNaN(Date.parse(added.added_at)));
  });

  // Memoria entre importaciones (2026-12-23): tras publicar canciones con folder_id = playlist YouTube,
  // el catálogo debe recoger la entrada en `imported_playlists`; el endpoint playlist-info la devuelve.
  test('buzon.publish con folder_id = YouTube playlist ID crea/actualiza imported_playlists', async () => {
    const { call, publicBucket, privateBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const playlistId = 'PLtestfiesta_01';
    // Primer batch: dos canciones con el mismo playlist id.
    const r1 = await call('/api/buzon/publish', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({
      songs: [
        { title: 'Pista A', artist: 'X', duration_s: 60, codec: 'opus', folder_id: playlistId, folder_name: 'Fiesta', ...uploaded(privateBucket, 'a') },
        { title: 'Pista B', artist: 'X', duration_s: 60, codec: 'opus', folder_id: playlistId, folder_name: 'Fiesta', ...uploaded(privateBucket, 'b') },
      ],
      if_match: 7,
    }) });
    assert.equal(r1.status, 200);
    let catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    assert.ok(Array.isArray(catalog.imported_playlists));
    assert.equal(catalog.imported_playlists.length, 1);
    const firstEntry = catalog.imported_playlists[0];
    assert.equal(firstEntry.playlist_id, playlistId);
    assert.equal(firstEntry.name, 'Fiesta');
    assert.equal(firstEntry.songs_count, 2);
    assert.ok(!Number.isNaN(Date.parse(firstEntry.first_imported_at)));
    assert.equal(firstEntry.first_imported_at, firstEntry.last_imported_at);
    // Segundo batch sobre la misma playlist: `last_imported_at` cambia (o se mantiene si misma ms), songs_count += 1.
    const firstImported = firstEntry.first_imported_at;
    const r2 = await call('/api/buzon/publish', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({
      songs: [
        { title: 'Pista C', artist: 'X', duration_s: 60, codec: 'opus', folder_id: playlistId, ...uploaded(privateBucket, 'c') },
      ],
      if_match: 8,
    }) });
    assert.equal(r2.status, 200);
    catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    assert.equal(catalog.imported_playlists.length, 1, 'no duplica entrada');
    const entry2 = catalog.imported_playlists[0];
    assert.equal(entry2.songs_count, 3);
    assert.equal(entry2.first_imported_at, firstImported, 'first_imported_at NO cambia');
    // Un batch SIN playlist id no toca imported_playlists.
    const r3 = await call('/api/buzon/publish', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({
      songs: [{ title: 'Solitaria', artist: 'Y', duration_s: 60, codec: 'opus', ...uploaded(privateBucket, 'solitaria') }],
      if_match: 9,
    }) });
    assert.equal(r3.status, 200);
    catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    assert.equal(catalog.imported_playlists.length, 1, 'batch sin playlist id no añade');
    assert.equal(catalog.imported_playlists[0].songs_count, 3);
  });

  test('GET /api/catalogo/playlist-info devuelve known_video_ids y fechas de la playlist', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const playlistId = 'PLtestinfo_02';
    // Publica tres canciones; dos llevan youtube_video_id (via cover_id no funciona — usamos source
    // injection vía el shape que ya respeta `addBuzonSongs`). Para simplificar seedeamos el catálogo
    // directamente con las canciones ya con el campo.
    seed(publicBucket, {
      version: 7,
      folders: [
        { id: 'F0000000000000001', name: 'Álbum 1', parent_id: null },
        { id: playlistId, name: 'Mi playlist', parent_id: null, youtube_playlist_id: playlistId },
      ],
      songs: [
        { id: 'S0000000000000010', title: 'Antigua', artist: 'A1', year: 2000, tags: [], folder_id: 'F0000000000000001', sha256: 'sha_antigua' },
        { id: 'S0000000000000020', title: 'YT1', artist: 'YT', year: 2024, tags: [], folder_id: playlistId, sha256: 'yt1', youtube_video_id: 'vid_AAA' },
        { id: 'S0000000000000021', title: 'YT2', artist: 'YT', year: 2024, tags: [], folder_id: playlistId, sha256: 'yt2', youtube_video_id: 'vid_BBB' },
        { id: 'S0000000000000022', title: 'YT3 sin videoId', artist: 'YT', year: 2024, tags: [], folder_id: playlistId, sha256: 'yt3' },
      ],
      imported_playlists: [
        { playlist_id: playlistId, name: 'Mi playlist', first_imported_at: '2026-11-15T10:00:00.000Z', last_imported_at: '2026-12-20T09:30:00.000Z', songs_count: 3 },
      ],
      updated_at: '2026-12-20T09:30:00.000Z',
    });
    const response = await call(`/api/catalogo/playlist-info?id=${playlistId}`);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.playlist_id, playlistId);
    assert.deepEqual(data.known_video_ids.sort(), ['vid_AAA', 'vid_BBB']);
    assert.equal(data.first_imported_at, '2026-11-15T10:00:00.000Z');
    assert.equal(data.last_imported_at, '2026-12-20T09:30:00.000Z');
    assert.equal(data.songs_count, 3);
    assert.equal(data.name, 'Mi playlist');
    // id fuera de forma → 400.
    const bad = await call('/api/catalogo/playlist-info?id=');
    assert.equal(bad.status, 400);
    // Sin entrada previa: fechas null pero known_video_ids desde el catálogo.
    const nunca = await call('/api/catalogo/playlist-info?id=PLnunca_importada');
    assert.equal(nunca.status, 200);
    const nuncaData = await nunca.json();
    assert.equal(nuncaData.last_imported_at, null);
    assert.equal(nuncaData.first_imported_at, null);
    assert.deepEqual(nuncaData.known_video_ids, []);
  });

  // Filtro acústico (ADR-0048 ampliado, 2026-12-23): un fake D1 con una canción cuyos 400 hashes alinean en el mismo
  // delta de offset dispara match >200 votos, ratio y share altos → 409. Sin fingerprint en el payload (comportamiento
  // histórico) o sin `RECOGNIZE_DB` binding, el flujo es el de siempre.
  const makeFingerprintDb = ({ songId, hashes }) => ({
    prepare(sql) {
      const stmt = {
        bind(...args) {
          return {
            async all() {
              if (!sql.includes('FROM hashes')) return { results: [] };
              const results = [];
              // A cada hash del catálogo le damos offset 0; la query mantiene offset 0 → delta=0 para todas.
              for (const h of args) if (hashes.includes(h)) results.push({ hash: h, song_id: songId, offset: 0 });
              return { results };
            },
            async first() {
              if (sql.includes('FROM songs')) return { id: songId, title: 'Catalogada', artist: 'A' };
              return null;
            },
          };
        },
      };
      return stmt;
    },
  });

  test('buzon.publish con fingerprint que matchea una del catálogo → 409 (dedup acústico)', async () => {
    const seededId = 'S0000000000000010';
    const hashes = Array.from({ length: 400 }, (_, i) => 1000 + i);
    const db = makeFingerprintDb({ songId: seededId, hashes });
    const { call, publicBucket } = callCat({ RECOGNIZE_DB: db });
    seed(publicBucket, seededCatalog());
    const response = await call('/api/buzon/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
      body: JSON.stringify({
        songs: [{
          title: 'Mismo audio con otros metadatos',
          artist: 'Otro autor',
          duration_s: 120, size_bytes: 1024, sha256: 'sha_distinto', codec: 'opus',
          fingerprint: { hashes, offsets: hashes.map(() => 0) },
        }],
        if_match: 7,
      }),
    });
    assert.equal(response.status, 409);
    const data = await response.json();
    assert.match(data.error, /ya estaba en la biblioteca.*match acústico/);
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    assert.equal(catalog.songs.length, 2, 'no se añadió la canción duplicada');
  });

  test('buzon.publish sin fingerprint ignora RECOGNIZE_DB y publica normal', async () => {
    const db = makeFingerprintDb({ songId: 'ignored', hashes: [] });
    const { call, publicBucket, privateBucket } = callCat({ RECOGNIZE_DB: db });
    seed(publicBucket, seededCatalog());
    const response = await call('/api/buzon/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
      body: JSON.stringify({
        songs: [{ title: 'Sin huella', artist: 'X', duration_s: 60, codec: 'opus', ...uploaded(privateBucket, 'sin-huella') }],
        if_match: 7,
      }),
    });
    assert.equal(response.status, 200);
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    assert.equal(catalog.songs.length, 3);
  });

  test('buzon.publish con fingerprint REALISTA (10k hashes) dispara el 409 (regresión share)', async () => {
    // Regresión del fix auditoría 2026-12-23: antes `share` se dividía por hashes totales (10k) en vez de por los
    // consultados a D1 (stride cap ~2000), así share≈0.1 < 0.15 y matched:false siempre. Ahora share se mide
    // sobre los consultados (todos los 2000 votan en el mismo delta), así que share=1 y 409.
    const seededId = 'S0000000000000010';
    // Generamos 10 000 hashes únicos consecutivos; stride=ceil(10000/2000)=5 → se consultan 2000.
    const totalHashes = 10_000;
    const hashes = Array.from({ length: totalHashes }, (_, i) => 100_000 + i);
    // La D1 solo conoce los que vamos a consultar (los de índice 0,5,10,...): el resto no retorna fila.
    const dbKnownHashes = hashes.filter((_, i) => i % 5 === 0);
    const db = makeFingerprintDb({ songId: seededId, hashes: dbKnownHashes });
    const { call, publicBucket } = callCat({ RECOGNIZE_DB: db });
    seed(publicBucket, seededCatalog());
    const response = await call('/api/buzon/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
      body: JSON.stringify({
        songs: [{
          title: 'Canción larga, misma grabación',
          artist: 'Alguien',
          duration_s: 360, size_bytes: 8192, sha256: 'sha_largo_distinto', codec: 'opus',
          fingerprint: { hashes, offsets: hashes.map(() => 0) },
        }],
        if_match: 7,
      }),
    });
    assert.equal(response.status, 409, 'un fingerprint realista también debe dispararse');
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    assert.equal(catalog.songs.length, 2, 'no se añadió la duplicada');
  });

  test('buzon.publish con fingerprint DÉBIL (pocos votos) no bloquea: publica normal', async () => {
    // Solo 30 hashes alineados → <200 votos → no supera minVotes estricto.
    const hashes = Array.from({ length: 30 }, (_, i) => 500 + i);
    const db = makeFingerprintDb({ songId: 'S0000000000000011', hashes });
    const { call, publicBucket, privateBucket } = callCat({ RECOGNIZE_DB: db });
    seed(publicBucket, seededCatalog());
    const response = await call('/api/buzon/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
      body: JSON.stringify({
        songs: [{
          title: 'Casi pero no',
          artist: 'X',
          duration_s: 60, codec: 'opus', ...uploaded(privateBucket, 'casi'),
          fingerprint: { hashes, offsets: hashes.map(() => 0) },
        }],
        if_match: 7,
      }),
    });
    assert.equal(response.status, 200);
  });

  // Tuning post code-review 2026-12-23: `addBuzonSongs` saltaba el filtro acústico uno a uno en bucle, lo que
  // con un batch grande (p. ej. Spotify transfer con cientos de canciones) podía disparar miles de subrequests a
  // D1 (hasta 20 SELECTs por canción) y agotar el presupuesto CPU/subrequest del Worker. Decisión: desactivar el
  // filtro cuando `songs.length > 1`; el sha256 dedup sigue cazando re-subidas idénticas. Las subidas reales de
  // web y APK pasan 1 canción por POST (ver `frontend/web/js/app.js:publishToCatalog`), así que el 100% del
  // flujo real sigue filtrando. Estos dos tests son el contrato del tuning.

  /** Fake D1 instrumentado: cuenta cuántas veces se ejecuta `all()` sobre la tabla hashes. */
  const makeCountingFingerprintDb = ({ songId, hashes }) => {
    const state = { hashesQueryCount: 0 };
    const db = {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async all() {
                if (!sql.includes('FROM hashes')) return { results: [] };
                state.hashesQueryCount += 1;
                const results = [];
                for (const h of args) if (hashes.includes(h)) results.push({ hash: h, song_id: songId, offset: 0 });
                return { results };
              },
              async first() { return null; },
            };
          },
        };
      },
    };
    return { db, state };
  };

  test('buzon.publish con songs.length === 1 y match acústico → 409 (filtro activo)', async () => {
    const seededId = 'S0000000000000010';
    const hashes = Array.from({ length: 400 }, (_, i) => 2000 + i);
    const { db, state } = makeCountingFingerprintDb({ songId: seededId, hashes });
    const { call, publicBucket } = callCat({ RECOGNIZE_DB: db });
    seed(publicBucket, seededCatalog());
    const response = await call('/api/buzon/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
      body: JSON.stringify({
        songs: [{
          title: 'Mismo audio con otros metadatos',
          artist: 'Otro autor',
          duration_s: 120, size_bytes: 1024, sha256: 'sha_distinto_1', codec: 'opus',
          fingerprint: { hashes, offsets: hashes.map(() => 0) },
        }],
        if_match: 7,
      }),
    });
    assert.equal(response.status, 409);
    assert.ok(state.hashesQueryCount > 0, 'con 1 canción se consulta D1');
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    assert.equal(catalog.songs.length, 2, 'la duplicada no entra');
  });

  test('buzon.publish con batch >1 canción NO consulta D1 (filtro acústico desactivado para no inflar subrequests)', async () => {
    // 10 canciones, todas con fingerprint, una de ellas con huella que matchearía la seedId del catálogo. Con el
    // filtro desactivado a partir de 2 canciones, la D1 no debe tocarse NI UNA vez y las 10 deben publicarse (el
    // sha256 de cada una es nuevo, así que tampoco rebota por dedup histórico).
    const seededId = 'S0000000000000010';
    const matchHashes = Array.from({ length: 400 }, (_, i) => 3000 + i);
    const { db, state } = makeCountingFingerprintDb({ songId: seededId, hashes: matchHashes });
    const { call, publicBucket, privateBucket } = callCat({ RECOGNIZE_DB: db });
    seed(publicBucket, seededCatalog());
    const songs = Array.from({ length: 10 }, (_, i) => ({
      title: `Batch ${i}`,
      artist: 'Alguien',
      duration_s: 60,
      ...uploaded(privateBucket, `batch-${i}`),
      codec: 'opus',
      // La #5 lleva una huella que, si el filtro estuviera activo, dispararía 409.
      fingerprint: {
        hashes: i === 5 ? matchHashes : [10_000 + i, 10_001 + i, 10_002 + i],
        offsets: i === 5 ? matchHashes.map(() => 0) : [0, 0, 0],
      },
    }));
    const response = await call('/api/buzon/publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
      body: JSON.stringify({ songs, if_match: 7 }),
    });
    assert.equal(response.status, 200, 'el batch publica sin bloqueo');
    assert.equal(state.hashesQueryCount, 0, 'D1 no se consulta cuando songs.length > 1');
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    assert.equal(catalog.songs.length, 2 + 10, 'las 10 canciones del batch se añaden al catálogo');
  });

  test('POST /api/catalogo/rollback restaura el catálogo y registra evento', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    // Hacemos una edición para que haya snapshot v7 y pasemos a v8.
    const edit = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'rename_song', params: { song_id: 'S0000000000000010', new_title: 'X' }, if_match: 7 }) });
    assert.equal(edit.status, 200);
    // Rollback a v7
    const response = await call('/api/catalogo/rollback', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ to_version: 7 }) });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.version, 9); // rollback cuenta como nueva versión
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    assert.equal(catalog.version, 9);
    // la canción recupera su título original
    assert.equal(catalog.songs.find((s) => s.id === 'S0000000000000010').title, 'Antigua');
    assert.equal(data.event.kind, 'rollback');
    assert.equal(data.event.to_version, 7);
  });

  // ── Tiempo real sin coste (long-poll ADR-0052) ─────────────────────────────

  test('GET /api/catalogo/wait con catálogo no migrado devuelve 503', async () => {
    const { call } = callCat();
    const response = await call('/api/catalogo/wait?if_version=0');
    assert.equal(response.status, 503);
  });

  test('GET /api/catalogo/wait?if_version=0 con catálogo en v7 devuelve 200 inmediato con el catálogo', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const t0 = Date.now();
    const response = await call('/api/catalogo/wait?if_version=0&timeout=5');
    const elapsed = Date.now() - t0;
    assert.equal(response.status, 200);
    assert.ok(elapsed < 500, `debía ser inmediato, tardó ${elapsed}ms`);
    const body = await response.json();
    assert.equal(body.version, 7);
    assert.equal(response.headers.get('ETag'), 'W/"v7"');
  });

  test('GET /api/catalogo/wait?if_version=7&timeout=0 sin cambios devuelve 204 directo', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/wait?if_version=7&timeout=0');
    assert.equal(response.status, 204);
  });

  test('GET /api/catalogo/wait responde 200 con v8 cuando llega un edit mientras espera', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    // Lanza wait con 3 s de ventana y, tras 1.2 s, dispara un edit en paralelo.
    const waitPromise = call('/api/catalogo/wait?if_version=7&timeout=3');
    const editPromise = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return call('/api/catalogo/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
        body: JSON.stringify({ action: 'rename_song', params: { song_id: 'S0000000000000010', new_title: 'Z' }, if_match: 7 }),
      });
    })();
    const [waitResp, editResp] = await Promise.all([waitPromise, editPromise]);
    assert.equal(editResp.status, 200);
    assert.equal(waitResp.status, 200);
    const body = await waitResp.json();
    assert.equal(body.version, 8);
  });

  test('GET /api/catalogo/wait aborta cuando el cliente cancela y responde sin esperar al deadline', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const controller = new AbortController();
    const promise = (async () => {
      try {
        return await handleRequest(new Request('https://reminiscencia-api.prueba.workers.dev/api/catalogo/wait?if_version=7&timeout=10', { signal: controller.signal }), { AUTH_PASSWORD: AUTH, GITHUB_TOKEN: TOKEN, PRIVATE_BUCKET: fakeR2(), PUBLIC_BUCKET: publicBucket, ALLOW_LOCALHOST: '1' });
      } catch (err) {
        return err;
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const t0 = Date.now();
    controller.abort();
    const result = await promise;
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `debía parar pronto tras abort, tardó ${elapsed}ms`);
    // Result puede ser un Response (204) o una excepción AbortError, ambas aceptables.
    if (result instanceof Response) assert.equal(result.status, 204);
  });

  test('GET /api/catalogo/historial?limit=50 devuelve los últimos eventos', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'rename_song', params: { song_id: 'S0000000000000010', new_title: 'A' }, if_match: 7 }) });
    await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'rename_song', params: { song_id: 'S0000000000000011', new_title: 'B' }, if_match: 8 }) });
    const response = await call('/api/catalogo/historial?limit=50');
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.events.length, 2);
    // más nuevo primero
    assert.equal(data.events[0].version_after, 9);
    assert.equal(data.events[1].version_after, 8);
  });

  // ── Acciones de orden y bulk (ADR-0052 ampliación 2026-11-26) ──────────────
  const seededConTresEnAlbum = () => ({
    version: 7,
    folders: [{ id: 'F0000000000000001', name: 'Álbum 1', parent_id: null }],
    songs: [
      { id: 'S0000000000000010', title: 'Primera', artist: 'A1', year: 2000, tags: [], folder_id: 'F0000000000000001', sha256: 'sha_a' },
      { id: 'S0000000000000020', title: 'Segunda', artist: 'A1', year: 2001, tags: [], folder_id: 'F0000000000000001', sha256: 'sha_b' },
      { id: 'S0000000000000030', title: 'Tercera', artist: 'A1', year: 2002, tags: [], folder_id: 'F0000000000000001', sha256: 'sha_c' },
    ],
    updated_at: '2026-11-25T10:00:00.000Z',
  });

  test('set_track_index válido mueve la canción y reasigna índices', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededConTresEnAlbum());
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'set_track_index', params: { song_id: 'S0000000000000030', index: 0 }, if_match: 7 }) });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.event.kind, 'set_track_index');
    assert.equal(data.event.to, 0);
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    const byId = Object.fromEntries(catalog.songs.map((s) => [s.id, s.track_index]));
    assert.equal(byId['S0000000000000030'], 0);
    assert.equal(byId['S0000000000000010'], 1);
    assert.equal(byId['S0000000000000020'], 2);
  });

  test('set_track_index con song_id fuera de folders devuelve 400 con mensaje claro', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'set_track_index', params: { song_id: 'S0000000000000011', index: 0 }, if_match: 7 }) });
    assert.equal(response.status, 400);
    const data = await response.json();
    assert.match(data.error, /no pertenece a un álbum/);
  });

  test('reorder_folder con todos los ids correctos aplica orden y sube versión', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededConTresEnAlbum());
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({
      action: 'reorder_folder',
      params: { folder_id: 'F0000000000000001', order: ['S0000000000000030', 'S0000000000000010', 'S0000000000000020'] },
      if_match: 7,
    }) });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.version, 8);
    assert.equal(data.event.kind, 'reorder_folder');
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    const byId = Object.fromEntries(catalog.songs.map((s) => [s.id, s.track_index]));
    assert.equal(byId['S0000000000000030'], 0);
    assert.equal(byId['S0000000000000010'], 1);
    assert.equal(byId['S0000000000000020'], 2);
  });

  test('reorder_folder con un id sobrante devuelve 400', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededConTresEnAlbum());
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({
      action: 'reorder_folder',
      params: { folder_id: 'F0000000000000001', order: ['S0000000000000030', 'S0000000000000010', 'S0000000000000020', 'S0000000000000099'] },
      if_match: 7,
    }) });
    assert.equal(response.status, 400);
    const data = await response.json();
    assert.match(data.error, /order no coincide/);
  });

  test('set_song_fields con {title, year} actualiza solo esos campos', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({
      action: 'set_song_fields',
      params: { song_id: 'S0000000000000010', fields: { title: 'Nuevo título', year: 1999 } },
      if_match: 7,
    }) });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.event.kind, 'set_song_fields');
    assert.deepEqual(data.event.changes, { title: 'Nuevo título', year: 1999 });
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    const song = catalog.songs.find((s) => s.id === 'S0000000000000010');
    assert.equal(song.title, 'Nuevo título');
    assert.equal(song.year, 1999);
    assert.equal(song.artist, 'A1', 'el artista no debe haber cambiado');
    assert.deepEqual(song.tags, []);
  });

  // ── unpublish_song y folder.artist (ADR-0052 ampliación 2026-11-26 bis) ────
  test('unpublish_song marca la canción como public:false y crea el evento', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, { ...seededCatalog(), songs: seededCatalog().songs.map((s) => ({ ...s, public: true })) });
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'unpublish_song', params: { song_id: 'S0000000000000010' }, if_match: 7 }) });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.event.kind, 'unpublish_song');
    assert.equal(data.event.song_id, 'S0000000000000010');
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    const song = catalog.songs.find((s) => s.id === 'S0000000000000010');
    assert.equal(song.public, false);
    const otra = catalog.songs.find((s) => s.id === 'S0000000000000011');
    assert.equal(otra.public, true, 'solo cambia la canción pedida');
  });

  test('unpublish_song con song_id inexistente devuelve 404', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'unpublish_song', params: { song_id: 'S0000000000099999' }, if_match: 7 }) });
    assert.equal(response.status, 404);
    const data = await response.json();
    assert.match(data.error, /No existe la canción/);
  });

  test('rename_folder con {artist} graba el artista del álbum', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({
      action: 'rename_folder',
      params: { folder_id: 'F0000000000000001', new_name: 'Álbum renombrado', artist: 'Los Nuevos' },
      if_match: 7,
    }) });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.event.kind, 'rename_folder');
    assert.equal(data.event.artist, 'Los Nuevos');
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    const folder = catalog.folders.find((f) => f.id === 'F0000000000000001');
    assert.equal(folder.name, 'Álbum renombrado');
    assert.equal(folder.artist, 'Los Nuevos');
    // Un string vacío borra el artista del folder
    const response2 = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({
      action: 'rename_folder',
      params: { folder_id: 'F0000000000000001', new_name: 'Álbum renombrado', artist: '' },
      if_match: 8,
    }) });
    assert.equal(response2.status, 200);
    const catalog2 = JSON.parse(publicBucket.text('catalog/catalog.json'));
    const folder2 = catalog2.folders.find((f) => f.id === 'F0000000000000001');
    assert.equal(folder2.artist, undefined, 'artist vacío borra el campo');
  });

  test('create_folder con {artist} graba el artista en el folder nuevo', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({
      action: 'create_folder',
      params: { name: 'Álbum nuevo', artist: 'Los Nuevos' },
      if_match: 7,
    }) });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.event.kind, 'create_folder');
    assert.equal(data.event.artist, 'Los Nuevos');
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    const folder = catalog.folders.find((f) => f.id === data.event.folder_id);
    assert.equal(folder.name, 'Álbum nuevo');
    assert.equal(folder.artist, 'Los Nuevos');
  });

  test('withLockedWrite: appendEvent (history) va ANTES que writeCatalog (atomicidad, ADR-0052 cierre findings)', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const before = publicBucket.calls.length;
    const response = await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'rename_song', params: { song_id: 'S0000000000000010', new_title: 'Atomic' }, if_match: 7 }) });
    assert.equal(response.status, 200);
    const puts = publicBucket.calls.slice(before).filter((c) => c.op === 'put').map((c) => c.key);
    const idxHistoryLatest = puts.findIndex((k) => k === 'history/latest.jsonl');
    const idxWriteCatalog = puts.findIndex((k) => k === 'catalog/catalog.json');
    assert.ok(idxHistoryLatest >= 0, 'debe haberse escrito history/latest.jsonl');
    assert.ok(idxWriteCatalog >= 0, 'debe haberse escrito catalog/catalog.json');
    assert.ok(idxHistoryLatest < idxWriteCatalog, `historial (${idxHistoryLatest}) debe ir antes que el catálogo (${idxWriteCatalog})`);
  });

  test('withLockedWrite: snapshots/by-version/v<new> existe tras cada edición (rollback O(1))', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    await call('/api/catalogo/edit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ action: 'rename_song', params: { song_id: 'S0000000000000010', new_title: 'V8' }, if_match: 7 }) });
    assert.ok(publicBucket.text('snapshots/by-version/v8.json'), 'snapshot de la versión nueva debe existir inmediatamente');
    const snap = JSON.parse(publicBucket.text('snapshots/by-version/v8.json'));
    assert.equal(snap.version, 8);
    // Rollback a v8 funciona ya (sin esperar a la siguiente edición).
    const roll = await call('/api/catalogo/rollback', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH }, body: JSON.stringify({ to_version: 8 }) });
    assert.equal(roll.status, 200);
    const rollData = await roll.json();
    assert.equal(rollData.already_there, true);
  });

  test('appendEvent: en rotación de latest.jsonl, latest.jsonl se escribe ANTES que la copia rotada', async () => {
    const { appendEvent, LATEST_JSONL_KEY, LATEST_ROTATED_PREFIX, LATEST_MAX_LINES } = await import('../../worker/src/history.js');
    const bucket = fakeR2();
    // Llenamos latest.jsonl con MAX líneas para forzar rotación en la próxima.
    const seedLines = Array.from({ length: LATEST_MAX_LINES }, (_, i) => JSON.stringify({ kind: 'noop', n: i }));
    bucket.seed(LATEST_JSONL_KEY, seedLines.join('\n') + '\n', { contentType: 'application/x-ndjson; charset=utf-8' });
    const before = bucket.calls.length;
    await appendEvent(bucket, { kind: 'rename_song', song_id: 'S1', version_before: 7, version_after: 8 });
    const puts = bucket.calls.slice(before).filter((c) => c.op === 'put').map((c) => c.key);
    const idxLatest = puts.findIndex((k) => k === LATEST_JSONL_KEY);
    const idxRotated = puts.findIndex((k) => k.startsWith(LATEST_ROTATED_PREFIX));
    assert.ok(idxLatest >= 0 && idxRotated >= 0, 'deben escribirse latest.jsonl y la copia rotada');
    assert.ok(idxLatest < idxRotated, `latest.jsonl (${idxLatest}) debe escribirse antes que el rotado (${idxRotated})`);
    // latest.jsonl queda con SOLO la línea nueva (arranque limpio).
    const nuevo = bucket.text(LATEST_JSONL_KEY).trim().split('\n');
    assert.equal(nuevo.length, 1);
    assert.equal(JSON.parse(nuevo[0]).kind, 'rename_song');
  });

  // ── Hardenings auditoría (2026-11-26 cierre findings) ─────────────────────
  test('buzon.publish con 500 canciones (cap) pasa; con 501 devuelve 400 claro', async () => {
    const mkSong = (i) => ({
      sha256: 'f'.repeat(63) + (i % 10),
      title: `t${i}`,
      duration_s: 180,
      size_bytes: 1000,
      codec: 'opus',
      license: 'x',
    });
    // 501 → rechazado
    const { call: callExc, publicBucket: bExc } = callCat();
    seed(bExc, seededCatalog());
    const tooMany = Array.from({ length: 501 }, (_, i) => mkSong(i));
    const rExc = await callExc('/api/buzon/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
      body: JSON.stringify({ songs: tooMany, if_match: 7 }),
    });
    assert.equal(rExc.status, 400);
    const dExc = await rExc.json();
    assert.match(dExc.error ?? '', /máximo es 500|demasiadas/i);

    // 500 con sha256 únicos → aceptado
    const { call: callOk, publicBucket: bOk, privateBucket: pOk } = callCat();
    seed(bOk, seededCatalog());
    const exact = Array.from({ length: 500 }, (_, i) => ({ ...mkSong(i), ...uploaded(pOk, `cap-${i}`) }));
    const rOk = await callOk('/api/buzon/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
      body: JSON.stringify({ songs: exact, if_match: 7 }),
    });
    assert.equal(rOk.status, 200);
  });

  test('set_cover escribe en song.cover (no cover_id) y acepta rutas "covers/Sxxx.jpg"', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
      body: JSON.stringify({
        action: 'set_cover',
        params: { song_id: 'S0000000000000010', cover: 'covers/S0000000000000010.jpg' },
        if_match: 7,
      }),
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.event.kind, 'set_cover');
    assert.equal(data.event.cover, 'covers/S0000000000000010.jpg');
    const catalog = JSON.parse(publicBucket.text('catalog/catalog.json'));
    const song = catalog.songs.find((s) => s.id === 'S0000000000000010');
    assert.equal(song.cover, 'covers/S0000000000000010.jpg', 'escribe song.cover');
    assert.equal(song.cover_id, undefined, 'NO escribe song.cover_id');
  });

  test('set_cover acepta base64url (+, /, =) y rechaza caracteres fuera de la regex', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const r1 = await call('/api/catalogo/edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
      body: JSON.stringify({
        action: 'set_cover',
        params: { song_id: 'S0000000000000010', cover: 'abcABC+/=._-123' },
        if_match: 7,
      }),
    });
    assert.equal(r1.status, 200);

    const { call: call2, publicBucket: b2 } = callCat();
    seed(b2, seededCatalog());
    const r2 = await call2('/api/catalogo/edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
      body: JSON.stringify({
        action: 'set_cover',
        params: { song_id: 'S0000000000000010', cover: 'bad cover con espacios' },
        if_match: 7,
      }),
    });
    assert.equal(r2.status, 400);
    const d2 = await r2.json();
    assert.match(d2.error ?? '', /no válido/i);
  });

  test('CORS: /api/catalogo/latest incluye ETag en Access-Control-Expose-Headers', async () => {
    const { call, publicBucket } = callCat({ ALLOWED_ORIGINS: 'https://reminiscencia.netlify.app' });
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/latest', {
      method: 'GET',
      headers: { Origin: 'https://reminiscencia.netlify.app' },
    });
    const expose = response.headers.get('Access-Control-Expose-Headers') ?? '';
    assert.match(expose, /ETag/, 'ETag debe estar en Expose-Headers para que clientes cross-origin lean el ETag');
  });

  // ─── Endpoints de snapshot (descarga como backup) y feed Atom ─────────────
  test('GET /api/catalogo/snapshot/latest sin catálogo → 404', async () => {
    const { call } = callCat();
    const response = await call('/api/catalogo/snapshot/latest');
    assert.equal(response.status, 404);
    const data = await response.json();
    assert.match(data.error, /catálogo/i);
  });

  test('GET /api/catalogo/snapshot/latest con catálogo devuelve JSON adjunto con el nombre por versión', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    // Guarda la snapshot by-version para que el handler la encuentre.
    publicBucket.seed('snapshots/by-version/v7.json', JSON.stringify(seededCatalog()), { contentType: 'application/json; charset=utf-8' });
    const response = await call('/api/catalogo/snapshot/latest');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.match(response.headers.get('content-disposition'), /reminiscencia-catalogo-v7\.json/);
    assert.match(response.headers.get('cache-control'), /max-age=86400/);
    const data = await response.json();
    assert.equal(data.version, 7);
    assert.equal(data.songs.length, 2);
  });

  test('GET /api/catalogo/snapshot/v<N> con versión inexistente → 404 con mensaje claro', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    const response = await call('/api/catalogo/snapshot/v999');
    assert.equal(response.status, 404);
    const data = await response.json();
    assert.match(data.error, /999/);
  });

  test('GET /api/catalogo/snapshot/v<N> con versión existente devuelve JSON inmutable', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    publicBucket.seed('snapshots/by-version/v3.json', JSON.stringify({ version: 3, folders: [], songs: [] }), { contentType: 'application/json; charset=utf-8' });
    const response = await call('/api/catalogo/snapshot/v3');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-disposition'), /v3/);
    assert.match(response.headers.get('cache-control'), /immutable/);
    assert.equal(response.headers.get('etag'), '"v3"');
    const data = await response.json();
    assert.equal(data.version, 3);
  });

  test('GET /api/catalogo/feed.atom devuelve atom:feed válido con al menos una entry', async () => {
    const { call, publicBucket } = callCat();
    seed(publicBucket, seededCatalog());
    // Semilla de latest.jsonl con dos eventos.
    const line1 = JSON.stringify({ id: '01ABCDEFGHJKMNPQRSTVWXYZ01', at: '2026-11-26T10:00:00Z', kind: 'rename_song', new_title: 'Noche sin ti', by: 'web', version_before: 1, version_after: 2 });
    const line2 = JSON.stringify({ id: '01ABCDEFGHJKMNPQRSTVWXYZ02', at: '2026-11-26T11:00:00Z', kind: 'create_folder', name: 'Jazz', by: 'apk', version_before: 2, version_after: 3 });
    publicBucket.seed('history/latest.jsonl', `${line1}\n${line2}\n`, { contentType: 'application/x-ndjson; charset=utf-8' });
    const response = await call('/api/catalogo/feed.atom');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/atom\+xml/);
    assert.match(response.headers.get('cache-control'), /max-age=300/);
    const text = await response.text();
    assert.match(text, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/);
    assert.match(text, /<title>Reminiscencia · Cambios en el catálogo<\/title>/);
    assert.match(text, /<link rel="self" href="https:\/\/reminiscencia\.cometia\.es\/api\/catalogo\/feed\.atom"\/>/);
    assert.match(text, /<entry>/);
    assert.match(text, /Canción renombrada: Noche sin ti/);
    assert.match(text, /Álbum creado: Jazz/);
    assert.match(text, /urn:ulid:01ABCDEFGHJKMNPQRSTVWXYZ01/);
  });
});

describe('poda de snapshots por versión (ADR-0052: snapshots-gc)', async () => {
  const { pruneOldVersionSnapshots, versionFromKey } = await import('../../worker/src/snapshots-gc.js');
  const seedMany = (bucket, versions) => {
    for (const v of versions) {
      bucket.seed(`snapshots/by-version/v${v}.json`, JSON.stringify({ version: v }), { contentType: 'application/json' });
    }
  };

  test('versionFromKey parsea las claves esperadas', () => {
    assert.equal(versionFromKey('snapshots/by-version/v0.json'), 0);
    assert.equal(versionFromKey('snapshots/by-version/v123.json'), 123);
    assert.equal(versionFromKey('snapshots/by-version/latest.json'), null);
    assert.equal(versionFromKey('history/latest.jsonl'), null);
  });

  test('con menos versiones que keepLatest no borra nada', async () => {
    const bucket = fakeR2();
    seedMany(bucket, [1, 2, 3, 4, 5]);
    const { kept, pruned } = await pruneOldVersionSnapshots(bucket, { keepLatest: 50, snapshotEveryN: 10 });
    assert.deepEqual(pruned, []);
    assert.deepEqual(kept, [1, 2, 3, 4, 5]);
  });

  test('mantiene las últimas keepLatest + los milestones múltiplo de snapshotEveryN + v0; borra el resto', async () => {
    const bucket = fakeR2();
    seedMany(bucket, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
    const { kept, pruned } = await pruneOldVersionSnapshots(bucket, { keepLatest: 5, snapshotEveryN: 10 });
    // Últimas 5: 21, 22, 23, 24, 25. Milestones (<21, múltiplos de 10): 10, 20. v0 siempre. Total kept: [0, 10, 20, 21, 22, 23, 24, 25].
    assert.deepEqual(kept, [0, 10, 20, 21, 22, 23, 24, 25]);
    assert.deepEqual(pruned, [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    // Bucket refleja la poda:
    for (const v of pruned) assert.equal(bucket.has(`snapshots/by-version/v${v}.json`), false);
    for (const v of kept) assert.equal(bucket.has(`snapshots/by-version/v${v}.json`), true);
  });

  test('idempotente: una segunda pasada no borra nada', async () => {
    const bucket = fakeR2();
    seedMany(bucket, [10, 11, 12, 13, 14, 15]);
    await pruneOldVersionSnapshots(bucket, { keepLatest: 3, snapshotEveryN: 10 });
    const { kept, pruned } = await pruneOldVersionSnapshots(bucket, { keepLatest: 3, snapshotEveryN: 10 });
    assert.deepEqual(pruned, []);
    assert.deepEqual(kept, [10, 13, 14, 15]);
  });

  test('nunca toca catalog/catalog.json ni catalog/VERSION.txt ni history/', async () => {
    const bucket = fakeR2();
    bucket.seed('catalog/catalog.json', '{}', { contentType: 'application/json' });
    bucket.seed('catalog/VERSION.txt', '42', { contentType: 'text/plain' });
    bucket.seed('history/latest.jsonl', 'x\n', { contentType: 'application/x-ndjson' });
    seedMany(bucket, [1, 2, 3, 4, 5]);
    await pruneOldVersionSnapshots(bucket, { keepLatest: 2, snapshotEveryN: 10 });
    assert.equal(bucket.has('catalog/catalog.json'), true);
    assert.equal(bucket.has('catalog/VERSION.txt'), true);
    assert.equal(bucket.has('history/latest.jsonl'), true);
  });
});

describe('/api/subir con AUTH_PASSWORD no dispara repository_dispatch (ADR-0052)', () => {
  test('con AUTH_PASSWORD presente responde song_ready y no habla con GitHub; sin AUTH_PASSWORD sí dispara', async () => {
    const AUTH = 'pass_de_prueba_para_X_Auth_que_no_sale_a_logs';
    // Modo nuevo: AUTH_PASSWORD presente → no dispatch
    const nuevo = setup({ env: { AUTH_PASSWORD: AUTH } });
    const rNuevo = await nuevo.call('/api/subir', chunkInit({ index: 0, total: 1, body: OPUS }));
    assert.equal(rNuevo.status, 200);
    const dataNuevo = await rNuevo.json();
    assert.equal(dataNuevo.ok, true);
    assert.equal(dataNuevo.song_ready, true);
    assert.equal(dataNuevo.upload_id, ID);
    assert.match(dataNuevo.next_step, /api\/buzon\/publish/);
    assert.deepEqual(nuevo.github.filter((call) => call.path.endsWith('/dispatches')), []);
    // Modo legacy: sin AUTH_PASSWORD → sí dispara dispatch
    const viejo = setup();
    const rViejo = await viejo.call('/api/subir', chunkInit({ index: 0, total: 1, body: OPUS }));
    assert.equal(rViejo.status, 200);
    const dataViejo = await rViejo.json();
    assert.equal(dataViejo.completa, true);
    assert.equal(viejo.github.filter((call) => call.path.endsWith('/dispatches')).length, 1);
  });
});

// ─── ADR-0052 ampliación: /api/catalogo/public.json (cache edge 10 s) ────────
describe('/api/catalogo/public.json (cache edge, ADR-0052)', () => {
  const AUTH = 'pass_de_prueba_para_X_Auth_que_no_sale_a_logs';
  const seededCatalog = () => ({ version: 3, folders: [], songs: [], updated_at: '2026-11-26T10:00:00.000Z' });
  const callPublic = (env = {}) => {
    const publicBucket = fakeR2();
    const fullEnv = { AUTH_PASSWORD: AUTH, PUBLIC_BUCKET: publicBucket, ALLOW_LOCALHOST: '1', ...env };
    const call = (path, init = {}) => handleRequest(new Request(`https://reminiscencia-api.prueba.workers.dev${path}`, init), fullEnv);
    return { call, publicBucket };
  };

  test('devuelve 200 con Cache-Control: max-age=10 y sin ETag', async () => {
    const { call, publicBucket } = callPublic();
    publicBucket.seed('catalog/catalog.json', JSON.stringify(seededCatalog()), { contentType: 'application/json; charset=utf-8' });
    const response = await call('/api/catalogo/public.json');
    assert.equal(response.status, 200);
    const cc = response.headers.get('Cache-Control') ?? '';
    assert.match(cc, /max-age=10/);
    assert.match(cc, /public/);
    assert.equal(response.headers.get('ETag'), null, 'public.json no debe exponer ETag (coste del edge cache)');
    const data = await response.json();
    assert.equal(data.version, 3);
  });

  test('sin catálogo responde 503', async () => {
    const { call } = callPublic();
    const response = await call('/api/catalogo/public.json');
    assert.equal(response.status, 503);
  });
});

// ─── ADR-0052 ampliación: /api/upload/presign y /api/upload/complete ──────────
describe('/api/upload/presign y /api/upload/complete (ADR-0052)', () => {
  const AUTH = 'pass_de_prueba_para_X_Auth_que_no_sale_a_logs';
  const R2_CREDS = {
    R2_ACCOUNT_ID: 'abcdef1234567890abcdef1234567890',
    R2_ACCESS_KEY_ID: 'AKIAEJEMPLO',
    R2_SECRET_ACCESS_KEY: 'secretoejemplodeprueba',
  };
  const callUpload = (env = {}) => {
    const publicBucket = fakeR2();
    const privateBucket = fakeR2();
    const fullEnv = { AUTH_PASSWORD: AUTH, PUBLIC_BUCKET: publicBucket, PRIVATE_BUCKET: privateBucket, ALLOW_LOCALHOST: '1', ...env };
    const call = (path, init = {}) => handleRequest(new Request(`https://reminiscencia-api.prueba.workers.dev${path}`, init), fullEnv);
    return { call };
  };
  const authedBody = (payload) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH },
    body: JSON.stringify(payload),
  });

  test('sin X-Auth devuelve 401', async () => {
    const { call } = callUpload(R2_CREDS);
    const response = await call('/api/upload/presign', { method: 'POST', body: '{}' });
    assert.equal(response.status, 401);
  });

  test('con X-Auth mala devuelve 401', async () => {
    const { call } = callUpload(R2_CREDS);
    const response = await call('/api/upload/presign', {
      method: 'POST',
      headers: { 'X-Auth': 'basura', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 401);
  });

  test('sin secretos R2 devuelve 503 claro', async () => {
    const { call } = callUpload(/* sin R2_* */);
    const response = await call('/api/upload/presign', authedBody({ filename: 'x.opus', sizeBytes: 1024 }));
    assert.equal(response.status, 503);
    const data = await response.json();
    assert.match(data.error, /no configurada/i);
  });

  test('presign simple <100MB devuelve uploadUrl firmada y expiración', async () => {
    const { call } = callUpload(R2_CREDS);
    const response = await call('/api/upload/presign', authedBody({ filename: 'cancion.opus', sizeBytes: 5 * 1024 * 1024 }));
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.mode, 'simple');
    assert.match(data.r2Key, /^entrada\/[0-9a-f-]+\/cancion\.opus$/);
    assert.match(data.uploadUrl, /^https:\/\/abcdef1234567890abcdef1234567890\.r2\.cloudflarestorage\.com\//);
    assert.match(data.uploadUrl, /X-Amz-Algorithm=AWS4-HMAC-SHA256/);
    assert.match(data.uploadUrl, /X-Amz-Signature=[0-9a-f]{64}/);
    assert.ok(data.expiresAt > Math.floor(Date.now() / 1000));
  });

  test('sizeBytes inválido devuelve 400', async () => {
    const { call } = callUpload(R2_CREDS);
    const response = await call('/api/upload/presign', authedBody({ filename: 'x.opus', sizeBytes: -1 }));
    assert.equal(response.status, 400);
  });

  test('complete simple (sin partes) devuelve r2Key', async () => {
    const { call } = callUpload(R2_CREDS);
    const response = await call('/api/upload/complete', authedBody({ r2Key: 'entrada/abc/cancion.opus' }));
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.r2Key, 'entrada/abc/cancion.opus');
  });

  test('complete con r2Key fuera de entrada/ rechaza 400', async () => {
    const { call } = callUpload(R2_CREDS);
    const response = await call('/api/upload/complete', authedBody({ r2Key: 'catalog/catalog.json' }));
    assert.equal(response.status, 400);
  });
});

describe('optimización de espacio en R2 (ADR-0052)', () => {
  test('rotación de latest.jsonl se guarda gzipeada con .jsonl.gz y Content-Encoding gzip', async () => {
    const { appendEvent, LATEST_JSONL_KEY, LATEST_ROTATED_PREFIX } = await import('../../worker/src/history.js');
    const bucket = fakeR2();
    // Rellenamos latest.jsonl con 1000 líneas falsas a pelo para que el próximo evento rote.
    const previous = Array.from({ length: 1000 }, (_, i) => JSON.stringify({ at: `t${i}`, kind: 'noise' })).join('\n');
    await bucket.put(LATEST_JSONL_KEY, `${previous}\n`, { httpMetadata: { contentType: 'application/x-ndjson; charset=utf-8' } });
    await appendEvent(bucket, { kind: 'rename_song', song_id: 'S1' });
    const keys = [];
    let cursor;
    do {
      const page = await bucket.list({ prefix: 'history/', cursor });
      for (const o of page.objects) keys.push(o.key);
      cursor = page.truncated ? page.cursor : null;
    } while (cursor);
    const rotated = keys.find((k) => k.startsWith(LATEST_ROTATED_PREFIX));
    assert.ok(rotated, 'debe existir una clave rotada');
    assert.ok(rotated.endsWith('.jsonl.gz'), 'la rotación se escribe gzipeada');
    const rotatedObj = await bucket.get(rotated);
    assert.equal(rotatedObj.httpMetadata.contentEncoding, 'gzip');
    assert.ok(rotatedObj.size < previous.length, 'debe ocupar menos que el jsonl plano');
  });

  test('readVersionSnapshot encuentra snapshots antiguas comprimidas (.json.gz)', async () => {
    const { ensureVersionSnapshot, readVersionSnapshot, gzipVersionSnapshot } = await import('../../worker/src/snapshots.js');
    const bucket = fakeR2();
    // Catálogo repetitivo para que gzip rinda de verdad (los objetos pequeños crecen por el header).
    const songs = Array.from({ length: 50 }, (_, i) => ({
      id: `S${i}`, title: 'cancion-repetida-para-que-gzip-funcione-bien', artist: 'repetido', sha256: 'a'.repeat(64),
    }));
    const catalog = { version: 5, songs, folders: [] };
    await ensureVersionSnapshot(bucket, catalog);
    const res = await gzipVersionSnapshot(bucket, 5);
    assert.equal(res.ok, true);
    assert.ok(res.compressedBytes < res.originalBytes, `compress ${res.compressedBytes} < orig ${res.originalBytes}`);
    const plainAfter = await bucket.head('snapshots/by-version/v5.json');
    assert.equal(plainAfter, null, 'el .json plano se borra tras comprimir');
    const read = await readVersionSnapshot(bucket, 5);
    assert.deepEqual(read, catalog);
  });

  test('gzipOldVersionSnapshots solo toca las de >30 días', async () => {
    const { ensureVersionSnapshot } = await import('../../worker/src/snapshots.js');
    const { gzipOldVersionSnapshots } = await import('../../worker/src/snapshots-gc.js');
    const bucket = fakeR2();
    // v1 con uploaded antiguo, v2 reciente; ensureVersionSnapshot usa Date.now por defecto → forzamos put a mano.
    const old = { version: 1, songs: [{ id: 'S1' }], folders: [] };
    const recent = { version: 2, songs: [{ id: 'S2' }], folders: [] };
    const now = Date.now();
    await bucket.put('snapshots/by-version/v1.json', JSON.stringify(old), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
      uploaded: now - 60 * 24 * 60 * 60 * 1000,
    });
    await bucket.put('snapshots/by-version/v2.json', JSON.stringify(recent), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
      uploaded: now - 5 * 24 * 60 * 60 * 1000,
    });
    const out = await gzipOldVersionSnapshots(bucket, { olderThanDays: 30, now });
    assert.deepEqual(out.compressed, [1]);
    const gz = await bucket.head('snapshots/by-version/v1.json.gz');
    assert.ok(gz, 'v1 debe tener su .gz');
    const plainV2 = await bucket.head('snapshots/by-version/v2.json');
    assert.ok(plainV2, 'v2 no se toca');
  });

  test('/api/catalogo/storage-report requiere X-Auth y responde JSON agregado', async () => {
    const env = {
      AUTH_PASSWORD: 'secreta',
      PUBLIC_BUCKET: fakeR2(),
      ALLOWED_ORIGINS: SITE_ORIGIN,
    };
    await env.PUBLIC_BUCKET.put('catalog/catalog.json', '{"version":1}', { httpMetadata: { contentType: 'application/json' } });
    await env.PUBLIC_BUCKET.put('history/latest.jsonl', 'a\nb\n', { httpMetadata: { contentType: 'application/x-ndjson' } });
    await env.PUBLIC_BUCKET.put('audio/S1.opus', new Uint8Array(1024));
    const noAuth = await handleRequest(new Request(`${SITE_ORIGIN}/api/catalogo/storage-report`), env);
    assert.equal(noAuth.status, 401);
    const ok = await handleRequest(new Request(`${SITE_ORIGIN}/api/catalogo/storage-report`, {
      headers: { 'X-Auth': 'secreta' },
    }), env);
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(typeof data.total_r2_bytes, 'number');
    assert.ok(data.total_r2_bytes > 0);
    assert.equal(data.catalog_size_bytes, '{"version":1}'.length);
    assert.equal(data.audio_total_size_bytes, 1024);
    assert.ok(data.limits.percent_used >= 0);
    assert.ok(data.object_counts['catalog/'] === 1);
  });
});

// -------------------------------------------------------------
// Búsqueda full-text server-side (ADR-0052 ampliación)
// -------------------------------------------------------------
import { searchCatalog, normalize } from '../../worker/src/search.js';

describe('búsqueda full-text server-side (ADR-0052)', () => {
  const catalog = {
    version: 1,
    folders: [
      { id: 'F1', name: 'Fiestas' },
      { id: 'F2', name: 'Rayden Álbum' },
    ],
    songs: [
      { id: 'S1', title: 'Averno', artist: 'Rayden', tags: ['rap'] },
      { id: 'S2', title: 'No hago rap', artist: 'Rayden', tags: [] },
      { id: 'S3', title: 'Haciéndonos los muertos', artist: 'Rayden', tags: [] },
      { id: 'S4', title: 'Despacito', artist: 'Luis Fonsi', tags: ['reggaeton'] },
      { id: 'S5', title: 'Un Veneno', artist: 'C. Tangana', tags: [] },
    ],
  };
  test('normalize quita acentos y minúsculas', () => {
    assert.equal(normalize('Haciéndonos los MUERTOS'), 'haciendonos los muertos');
    assert.equal(normalize('ÁÉÍÓÚ'), 'aeiou');
  });
  test('substring en medio del título cuenta como hit', () => {
    const { songs } = searchCatalog(catalog, { query: 'veneno' });
    assert.ok(songs.some((s) => s.id === 'S5'));
  });
  test('acentos de la query y del catálogo se igualan', () => {
    const { songs } = searchCatalog(catalog, { query: 'haciendonos' });
    assert.ok(songs.some((s) => s.id === 'S3'));
  });
  test('busca por artista y tags', () => {
    const r1 = searchCatalog(catalog, { query: 'rayden' });
    assert.ok(r1.songs.length >= 3);
    const r2 = searchCatalog(catalog, { query: 'reggaeton' });
    assert.ok(r2.songs.some((s) => s.id === 'S4'));
  });
  test('también busca folders', () => {
    const { folders } = searchCatalog(catalog, { query: 'fiestas' });
    assert.ok(folders.some((f) => f.id === 'F1'));
  });
  test('query vacía devuelve cero candidatos', () => {
    const r = searchCatalog(catalog, { query: '   ' });
    assert.equal(r.total_candidates, 0);
  });
  test('limit recorta los resultados', () => {
    const r = searchCatalog(catalog, { query: 'rayden', limit: 2 });
    assert.ok(r.songs.length <= 2);
  });
  test('/api/search endpoint responde 200 con hits', async () => {
    const env = {
      PUBLIC_BUCKET: fakeR2(),
      ALLOWED_ORIGINS: SITE_ORIGIN,
    };
    await env.PUBLIC_BUCKET.put('catalog/catalog.json', JSON.stringify(catalog), {
      httpMetadata: { contentType: 'application/json' },
    });
    const req = new Request(`${SITE_ORIGIN}/api/search?q=rayden&limit=5`);
    const res = await handleRequest(req, env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data.songs));
    assert.ok(data.songs.length >= 1);
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=10');
  });
});

// -------------------------------------------------------------
// Request coalescing en YouTube convert (ADR-0052 ampliación)
// -------------------------------------------------------------
import {
  handleCachedConvert, _coalesceStateForTests, _clearCoalesceStateForTests,
} from '../../worker/src/youtube-cache-handlers.js';

describe('request coalescing en YouTube convert (ADR-0052)', () => {
  test('2 llamadas concurrentes con mismo videoId → 1 sola llamada al handler nativo', async () => {
    _clearCoalesceStateForTests();
    const env = { PUBLIC_BUCKET: fakeR2() };
    let nativeCalls = 0;
    const nativeHandler = async () => {
      nativeCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({ jobId: 'native-job-123' }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    };
    const mkReq = () => new Request('https://example.com/api/youtube/convert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
    });
    const [a, b] = await Promise.all([
      handleCachedConvert(mkReq(), env, nativeHandler),
      handleCachedConvert(mkReq(), env, nativeHandler),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(nativeCalls, 1);
  });
  test('tras completarse la primera, el inFlight se limpia', async () => {
    _clearCoalesceStateForTests();
    const env = { PUBLIC_BUCKET: fakeR2() };
    const nativeHandler = async () => new Response(JSON.stringify({ jobId: 'ok' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
    const req = new Request('https://example.com/api/youtube/convert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
    });
    await handleCachedConvert(req, env, nativeHandler);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(_coalesceStateForTests().size, 0);
  });
});
