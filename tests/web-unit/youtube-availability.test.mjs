// Vídeos que YouTube no deja usar desde España (ADR-0021): no salen en la búsqueda y, si se llega a uno por otro camino,
// el motivo se entiende. Las respuestas de YouTube son las de verdad, vistas desde Cloudflare y desde una casa.
// Ejecución: node --test tests/web-unit/youtube-availability.test.mjs
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { handleRequest, resetYoutubeUpstreamHealth } from '../../worker/src/index.js';
import { isUnavailable, withoutUnavailable } from '../../worker/src/youtube-availability.js';
import { safeUpstreamMessage } from '../../frontend/web/server/youtube-common.js';
import { handleStatus } from '../../frontend/web/server/youtube-status.js';
import { esErrorDeCandidatoEquivocado } from '../../frontend/web/js/views/homeostasia.js';

const answer = (status, reason, countries) => ({
  playabilityStatus: { status, ...(reason ? { reason } : {}) },
  ...(countries ? { microformat: { playerMicroformatRenderer: { availableCountries: countries } } } : {}),
});
const NOT_A_BOT = answer('LOGIN_REQUIRED', 'Sign in to confirm you’re not a bot');
const ONLY_USA = answer('UNPLAYABLE', 'Video unavailable', ['US']);
const GONE = answer('UNPLAYABLE', 'Video unavailable');

const song = (id) => ({ id, url: `https://www.youtube.com/watch?v=${id}`, title: `Canción ${id}`, artist: 'Artista', durationS: 200, source: 'search' });
const ids = (items) => items.map((item) => item.id);

/** YouTube y el buscador, simulados: `answers[id]` es lo que contesta YouTube por cada vídeo. */
function fakeNetwork(answers, { search = () => new Response(JSON.stringify({ items: Object.keys(answers).map(song) }), { headers: { 'X-Reminiscencia-Youtube': '1' } }) } = {}) {
  const asked = [];
  const fetchImpl = async (url, init = {}) => {
    const target = new URL(String(url));
    if (target.hostname === 'reminiscencia.netlify.app') return search();
    assert.equal(target.pathname, '/youtubei/v1/player', `petición inesperada: ${target.href}`);
    const body = JSON.parse(init.body);
    asked.push({ id: body.videoId, client: body.context.client, method: init.method, fields: new Headers(init.headers).get('x-goog-fieldmask') });
    const value = answers[body.videoId];
    if (value instanceof Error) throw value;
    return value instanceof Response ? value : new Response(JSON.stringify(value));
  };
  return { asked, fetchImpl };
}

describe('¿se puede usar el vídeo desde España?', () => {
  for (const [name, value, expected] of [
    ['solo se ve en Estados Unidos', ONLY_USA, true],
    ['no está disponible, sin decir dónde sí', GONE, true],
    ['borrado', answer('ERROR', 'This video is unavailable'), true],
    ['bueno, preguntado desde un servidor', NOT_A_BOT, false],
    ['bueno, preguntado desde una casa', answer('UNPLAYABLE', 'The page needs to be reloaded.', ['ES', 'FR']), false],
    ['bueno, sin más', answer('OK', null, ['ES', 'US']), false],
    ['para mayores de edad', answer('LOGIN_REQUIRED', 'Sign in to confirm your age', ['ES', 'US']), false],
    // El servidor puede estar un rato en otro país: manda la lista, no lo que pase allí.
    ['bloqueado donde está el servidor, pero no en España', answer('UNPLAYABLE', 'Video unavailable', ['ES', 'PT']), false],
    ['un fallo suyo', answer('ERROR', 'An error occurred. Please try again later.'), false],
    ['una respuesta vacía', {}, false],
    ['nada', null, false],
  ]) {
    test(`${name}: ${expected ? 'no' : 'sí'}`, () => assert.equal(isUnavailable(value), expected));
  }
});

describe('quitar de los resultados los que no se pueden usar', () => {
  test('salen los demás, en su orden, y se pregunta lo mínimo por cada uno', async () => {
    const { asked, fetchImpl } = fakeNetwork({ aaaaaaaaaaa: NOT_A_BOT, bbbbbbbbbbb: ONLY_USA, ccccccccccc: GONE, ddddddddddd: answer('OK') });
    const items = ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd'].map(song);
    const usable = await withoutUnavailable(items, { fetchImpl });
    assert.deepEqual(usable, [items[0], items[3]]);
    assert.deepEqual(asked.map((question) => question.id), ids(items));
    for (const question of asked) {
      assert.equal(question.method, 'POST');
      assert.equal(question.client.hl, 'en', 'el motivo se compara en inglés');
      assert.match(question.fields, /playabilityStatus\.status/);
      assert.match(question.fields, /availableCountries/);
    }
  });

  test('si la pregunta falla, el resultado se queda', async () => {
    const { fetchImpl } = fakeNetwork({
      aaaaaaaaaaa: new TypeError('fetch failed'),
      bbbbbbbbbbb: new Response('<html>', { status: 200 }),
      ccccccccccc: new Response(JSON.stringify(GONE), { status: 429 }),
      ddddddddddd: GONE,
    });
    const items = ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd'].map(song);
    assert.deepEqual(ids(await withoutUnavailable(items, { fetchImpl })), ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']);
  });

  test('si YouTube no contesta, no se espera más de la cuenta', async () => {
    const fetchImpl = (url, { signal }) => new Promise((resolve, reject) => {
      const forever = setTimeout(resolve, 60_000);
      signal.addEventListener('abort', () => { clearTimeout(forever); reject(signal.reason); });
    });
    const items = ['aaaaaaaaaaa', 'bbbbbbbbbbb'].map(song);
    const startedAt = performance.now();
    assert.deepEqual(await withoutUnavailable(items, { fetchImpl, timeoutMs: 30 }), items);
    assert.ok(performance.now() - startedAt < 2_000);
  });

  test('si los quitara todos, no quita ninguno: lo raro es la respuesta', async () => {
    const { fetchImpl } = fakeNetwork({ aaaaaaaaaaa: GONE, bbbbbbbbbbb: GONE });
    const items = ['aaaaaaaaaaa', 'bbbbbbbbbbb'].map(song);
    assert.deepEqual(await withoutUnavailable(items, { fetchImpl }), items);
  });
});

describe('GET /api/youtube/search del Worker', () => {
  beforeEach(resetYoutubeUpstreamHealth);
  const search = (network) => handleRequest(new Request('https://reminiscencia.test/api/youtube/search?q=bolero'), {}, network);

  test('los resultados llegan sin los que no se pueden usar', async () => {
    const response = await search(fakeNetwork(
      { aaaaaaaaaaa: NOT_A_BOT, bbbbbbbbbbb: ONLY_USA, ccccccccccc: NOT_A_BOT },
      { search: () => new Response(JSON.stringify({ items: ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'].map(song) }), {
        headers: { 'X-Reminiscencia-Youtube': '1', 'Cache-Control': 'public, max-age=300', ETag: '"entera"', 'Content-Length': '9999', 'Content-Type': 'application/json; charset=utf-8' },
      }) },
    ));
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).items, [song('aaaaaaaaaaa'), song('ccccccccccc')]);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=300');
    assert.equal(response.headers.get('x-reminiscencia-youtube'), '1');
    assert.equal(response.headers.get('etag'), null, 'el cuerpo ya no es el suyo');
    assert.notEqual(response.headers.get('content-length'), '9999');
  });

  test('sin resultados, o con un error del buscador, no se pregunta nada y pasa tal cual', async () => {
    for (const [status, body] of [[200, '{"items":[]}'], [200, 'no es json'], [400, '{"ok":false,"error":"Escribe algo."}']]) {
      const network = fakeNetwork({}, { search: () => new Response(body, { status, headers: { 'X-Reminiscencia-Youtube': '1' } }) });
      const response = await search(network);
      assert.equal(response.status, status);
      assert.equal(await response.text(), body);
      assert.equal(network.asked.length, 0);
    }
  });
});

describe('el motivo, cuando se llega a un vídeo que no se puede usar', () => {
  const OTHER = 'Prueba con otro vídeo de la misma canción.';
  const ERRORS = [
    ['yt-dlp exit 1: ERROR: [youtube] aaaaaaaaaaa: Video unavailable. This video is not available\n', `YouTube no deja usar ese vídeo desde aquí. ${OTHER}`],
    ['yt-dlp exit 1: ERROR: [youtube] aaaaaaaaaaa: This video is not available\n', `YouTube no deja usar ese vídeo desde aquí. ${OTHER}`],
    ['yt-dlp exit 1: ERROR: [youtube] aaaaaaaaaaa: Video unavailable. The uploader has not made this video available in your country', `YouTube no deja usar ese vídeo desde aquí. ${OTHER}`],
    ['yt-dlp exit 1: ERROR: [youtube] aaaaaaaaaaa: Video unavailable. This video has been removed by the uploader', `Ese vídeo ya no está en YouTube. ${OTHER}`],
    ['yt-dlp exit 1: ERROR: [youtube] aaaaaaaaaaa: Private video. Sign in if you\'ve been granted access to this video', `Ese vídeo ya no está en YouTube. ${OTHER}`],
    ['yt-dlp exit 1: ERROR: [youtube] aaaaaaaaaaa: Sign in to confirm your age. This video may be inappropriate for some users.', `YouTube pide iniciar sesión para ese vídeo. ${OTHER}`],
    ['audio truncado (19.0s < 30.0s); yt-dlp acabó OK pero el stream vino cortado', `Ese vídeo es muy corto o ha llegado cortado. ${OTHER}`],
  ];

  test('se dice en español y sin nada técnico, en /status', async () => {
    for (const [raw, expected] of ERRORS) {
      const response = await handleStatus(new Request('https://reminiscencia.test/api/youtube/status?jobId=job_1'), {
        fetchImpl: async () => new Response(JSON.stringify({ status: 'error', progress: 0, error: raw })),
      });
      assert.deepEqual(await response.json(), { status: 'error', error: expected });
    }
  });

  test('la web prueba sola otra versión de la canción, si la tiene', () => {
    for (const [raw] of ERRORS) assert.equal(esErrorDeCandidatoEquivocado(new Error(safeUpstreamMessage({ error: raw }))), true, raw);
  });

  test('un fallo del programa no enseña sus tripas ni culpa al vídeo', () => {
    for (const raw of [
      'yt-dlp exit 1: ERROR: unable to download video data: HTTP Error 403: Forbidden',
      "Command '['yt-dlp', '--cookies', '/casa/de/alguien/cookies.txt']' timed out after 600 seconds",
      // «no disponible» es aquí el formato, no el vídeo.
      'yt-dlp exit 1: ERROR: [youtube] aaaaaaaaaaa: Requested format is not available. Use --list-formats for a list',
    ]) {
      const message = safeUpstreamMessage({ error: raw });
      assert.equal(message, 'YouTube no ha dejado descargar ese vídeo. Inténtalo otra vez dentro de un rato.');
      assert.equal(esErrorDeCandidatoEquivocado(new Error(message)), false);
    }
  });

  test('lo que ya se entendía, y lo que no se conoce, llega igual', () => {
    assert.equal(safeUpstreamMessage({ error: 'Servicio temporalmente saturado.' }), 'Servicio temporalmente saturado.');
    assert.equal(safeUpstreamMessage({}), 'El conversor no pudo completar el trabajo.');
  });
});
