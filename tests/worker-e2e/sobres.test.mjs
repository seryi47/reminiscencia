// Sobres (ADR-0062) con el Worker de verdad (workerd y R2 de Miniflare). Se ejecuta con:
//   node --test tests/worker-e2e/sobres.test.mjs

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { LOCAL_AUTH, startLocalServer } from '../../scripts/servidor_local.mjs';
import { sameAnswer } from '../../worker/src/letters.js';

const LINK = 'enlace-de-prueba-0001';
const LETTER = {
  id: 'prueba', to: 'Para alguien', from: 'De otro', prompt: '¿Contraseña?', hint: 'La de los cuentos', answers: ['Ábrete, sésamo', 'sésamo'],
  models: ['SM-X12'], link: LINK, text: 'Texto secreto.\n\nSegundo párrafo.', photo: 'data:image/jpeg;base64,/9j/4AAQ', song: `S${'a'.repeat(16)}`,
  list: { name: 'Para ti', description: 'De arriba abajo', songs: [`S${'a'.repeat(16)}`, `S${'b'.repeat(16)}`] },
};

let local;
const call = (path, { method = 'GET', body, headers = {}, auth = false } = {}) => fetch(local.url + path, {
  method, headers: { 'Content-Type': 'application/json', ...(auth ? { 'X-Auth': LOCAL_AUTH } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
});
const open = (body, headers) => call('/api/sobre/abrir', { method: 'POST', body, headers });

before(async () => {
  local = await startLocalServer();
  assert.equal((await call('/api/sobre', { method: 'PUT', body: LETTER, auth: true })).status, 200);
});
after(() => local?.stop());

describe('sobres', () => {
  test('solo lo ve quien tiene el teléfono o el enlace, y por fuera no se lee nada de dentro', async () => {
    for (const request of [call('/api/sobre', { headers: { 'X-Modelo': 'SM-X123F' } }), call(`/api/sobre?enlace=${LINK}`)]) {
      const response = await request;
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await response.json(), { ok: true, sobre: { id: 'prueba', to: 'Para alguien', from: 'De otro', prompt: '¿Contraseña?', hint: 'La de los cuentos' } });
    }
    for (const request of [call('/api/sobre'), call('/api/sobre', { headers: { 'X-Modelo': 'SM-Z999' } }), call('/api/sobre?enlace=otro'), call('/api/sobre?enlace=')]) {
      assert.deepEqual(await (await request).json(), { ok: true, sobre: null });
    }
  });

  test('con la respuesta se abre; sin ella, sale la pista y nada más', async () => {
    const wrong = await open({ id: 'prueba', enlace: LINK, respuesta: 'pimienta' });
    assert.equal(wrong.status, 403);
    assert.deepEqual(await wrong.json(), { ok: false, error: 'La de los cuentos' });

    const right = await open({ id: 'prueba', enlace: LINK, respuesta: '¡¡Ábrete sésamoooo!!' });
    assert.equal(right.status, 200);
    const { carta } = await right.json();
    assert.equal(carta.text, LETTER.text);
    assert.equal(carta.photo, LETTER.photo);
    assert.deepEqual(carta.list, LETTER.list);
    assert.equal('answers' in carta || 'models' in carta || 'link' in carta, false);
    assert.equal((await open({ id: 'prueba', respuesta: 'SESAMO' }, { 'X-Modelo': 'SM-X12' })).status, 200);
  });

  test('la respuesta no sirve sin ser de quien es', async () => {
    assert.equal((await open({ id: 'prueba', respuesta: 'sésamo' })).status, 404);
    assert.equal((await open({ id: 'prueba', enlace: 'otro', respuesta: 'sésamo' }, { 'X-Modelo': 'Pixel' })).status, 404);
    assert.equal((await open({ id: 'otra', enlace: LINK, respuesta: 'sésamo' })).status, 404);
  });

  test('el modelo del teléfono lo puede decir cualquiera: tras 30 respuestas malas ya solo vale el enlace', async () => {
    const letter = { ...LETTER, id: 'intentos', models: ['SM-Y34'], link: 'enlace-de-prueba-0003' };
    assert.equal((await call('/api/sobre', { method: 'PUT', body: letter, auth: true })).status, 200);
    const phone = { 'X-Modelo': 'SM-Y345B' };
    assert.equal((await open({ id: 'intentos', enlace: letter.link, respuesta: 'pimienta' })).status, 403, 'por el enlace no cuenta');
    for (let i = 0; i < 30; i += 1) assert.equal((await open({ id: 'intentos', respuesta: `pimienta ${i}` }, phone)).status, 403);
    assert.deepEqual(await (await call('/api/sobre', { headers: phone })).json(), { ok: true, sobre: null });
    assert.equal((await open({ id: 'intentos', respuesta: 'sésamo' }, phone)).status, 404);
    assert.equal((await open({ id: 'intentos', enlace: letter.link, respuesta: 'sésamo' })).status, 200);
    // Guardarlo otra vez empieza la cuenta de nuevo.
    assert.equal((await call('/api/sobre', { method: 'PUT', body: letter, auth: true })).status, 200);
    assert.equal((await open({ id: 'intentos', respuesta: 'sésamo' }, phone)).status, 200);
  });

  test('guardar y quitar piden la contraseña, y no se guarda un sobre a medias', async () => {
    assert.equal((await call('/api/sobre', { method: 'PUT', body: LETTER })).status, 401);
    assert.equal((await call('/api/sobre?id=prueba', { method: 'DELETE' })).status, 401);
    for (const wrong of [{ text: '' }, { answers: [] }, { id: '../x' }, { song: 'x' }, { link: 'corto' }, { photo: 'https://x/y.jpg' }, { list: { name: 'Vacía', songs: [] } }]) {
      assert.equal((await call('/api/sobre', { method: 'PUT', body: { ...LETTER, ...wrong }, auth: true })).status, 400, JSON.stringify(wrong));
    }
    assert.equal((await call('/api/sobre', { method: 'PUT', body: { ...LETTER, id: 'temporal', link: 'enlace-de-prueba-0002', models: [] }, auth: true })).status, 200);
    assert.equal((await call('/api/sobre?id=temporal', { method: 'DELETE', auth: true })).status, 200);
    assert.deepEqual(await (await call('/api/sobre?enlace=enlace-de-prueba-0002')).json(), { ok: true, sobre: null });
    assert.equal((await call(`/api/sobre?enlace=${LINK}`).then((r) => r.json())).sobre.id, 'prueba', 'el otro sigue');
  });

  test('compara la respuesta como la escribiría una persona', () => {
    assert.ok(sameAnswer('  ÁBRETE!! ', ['abrete']));
    assert.ok(sameAnswer('síiiii', ['Si']));
    assert.equal(sameAnswer('', ['']), false);
    assert.equal(sameAnswer('🎵', ['si']), false);
  });
});
