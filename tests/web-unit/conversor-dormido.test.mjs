// Bajar de YouTube con el Mac dormido o apagado (ADR-0054 y ADR-0063). Cloudflare contesta 530 por él. Hasta el 2027-01-01 ese 530 contaba como
// «vídeo rechazado»: no se probaba el conversor de reserva y no se podía escuchar, descargar ni importar nada.

import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { converterIsDown, resetConverterUpstreamHealth, safeUpstreamMessage } from '../../frontend/web/server/youtube-common.js';
import { handleConvert } from '../../frontend/web/server/youtube-convert.js';
import { handleStatus } from '../../frontend/web/server/youtube-status.js';
import { wakeBackupConverters } from '../../worker/src/convert-pool-health.js';

const env = { CONVERT_UPSTREAMS: 'https://mac.test,https://reserva.test' };
const asleep = () => new Response('error code: 1033', { status: 530, headers: { 'content-type': 'text/plain; charset=UTF-8' } });
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Un `fetch` en el que cada conversor contesta lo suyo; apunta a quién se ha llamado. */
function pool(answers) {
  const calls = [];
  const fetchImpl = async (url) => {
    const { hostname, pathname } = new URL(url);
    calls.push(`${hostname}${pathname}`);
    return answers[hostname]();
  };
  return { calls, fetchImpl };
}

const convert = (fetchImpl) => handleConvert(new Request('https://reminiscencia.test/api/youtube/convert', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abcdefghijk', title: 'Tema' }),
}), { fetchImpl, env });
const status = (jobId, fetchImpl) => handleStatus(new Request(`https://reminiscencia.test/api/youtube/status?jobId=${encodeURIComponent(jobId)}`), { fetchImpl, env });

describe('bajar de YouTube con el Mac dormido', () => {
  beforeEach(resetConverterUpstreamHealth);

  test('pasa a la reserva, y durante un rato no vuelve a preguntar al Mac', async () => {
    const { calls, fetchImpl } = pool({ 'mac.test': asleep, 'reserva.test': () => json(200, { jobId: 'job_1' }) });
    const first = await convert(fetchImpl);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { jobId: '1#job_1' });
    await convert(fetchImpl);
    assert.deepEqual(calls, ['mac.test/api/convert', 'reserva.test/api/convert', 'reserva.test/api/convert']);
  });

  test('también si quien contesta no es el conversor, sino una página', async () => {
    const page = () => new Response('<!doctype html><title>Acceso denegado</title>', { status: 403, headers: { 'content-type': 'text/html' } });
    const { fetchImpl } = pool({ 'mac.test': page, 'reserva.test': () => json(200, { jobId: 'job_2' }) });
    assert.deepEqual(await (await convert(fetchImpl)).json(), { jobId: '1#job_2' });
  });

  test('si lo que falla es el vídeo, lo dice y no molesta a la reserva', async () => {
    const { calls, fetchImpl } = pool({ 'mac.test': () => json(400, { ok: false, error: 'URL de YouTube inválida' }), 'reserva.test': () => json(200, { jobId: 'job_3' }) });
    const response = await convert(fetchImpl);
    assert.equal(response.status, 422);
    assert.match((await response.json()).error, /URL de YouTube inválida/);
    assert.deepEqual(calls, ['mac.test/api/convert']);
  });

  test('si no contesta ninguno, es un fallo del servicio (503), no del vídeo', async () => {
    const { fetchImpl } = pool({ 'mac.test': asleep, 'reserva.test': asleep });
    assert.equal((await convert(fetchImpl)).status, 503);
  });

  test('si se duerme a medias, el trabajo se da por perdido y el siguiente ya va a la reserva', async () => {
    const { calls, fetchImpl } = pool({ 'mac.test': asleep, 'reserva.test': () => json(200, { jobId: 'job_4' }) });
    // Con un 404 crean otro trabajo la app y la web, también las versiones anteriores a este arreglo.
    assert.equal((await status('0#job_mac', fetchImpl)).status, 404);
    assert.deepEqual(await (await convert(fetchImpl)).json(), { jobId: '1#job_4' });
    assert.deepEqual(calls, ['mac.test/api/status', 'reserva.test/api/convert']);
  });

  test('un fallo suelto al preguntar no da el trabajo por perdido', async () => {
    const { fetchImpl } = pool({ 'mac.test': () => json(500, { error: 'un tropiezo' }), 'reserva.test': asleep });
    assert.equal((await status('0#job_mac', fetchImpl)).status, 502);
  });

  test('distingue un conversor caído de un vídeo que no se puede', () => {
    for (const code of [408, 425, 429, 500, 502, 503, 504, 521, 524, 530]) assert.ok(converterIsDown(code, { error: 'x' }), String(code));
    for (const code of [400, 403, 404, 422]) {
      assert.ok(!converterIsDown(code, { error: 'x' }), String(code));
      assert.ok(converterIsDown(code, null), `${code} sin respuesta del conversor`);
    }
  });

  test('cuando YouTube no se fía de la reserva, no le echa la culpa al vídeo', () => {
    const message = safeUpstreamMessage({ error: 'yt-dlp exit 1: ERROR: [youtube] abcdefghijk: Sign in to confirm you’re not a bot. Use --cookies' });
    assert.match(message, /desde el servidor/);
    // Con «Prueba con otro vídeo» la web buscaría otra versión, que fallaría igual.
    assert.doesNotMatch(message, /otro vídeo/);
  });
});

describe('mantener despierta la reserva', () => {
  test('visita a la reserva y no al Mac, y no falla aunque no conteste', async () => {
    const { calls, fetchImpl } = pool({ 'reserva.test': () => { throw new Error('sin red'); } });
    await wakeBackupConverters(env, { fetchImpl });
    assert.deepEqual(calls, ['reserva.test/']);
  });
});
