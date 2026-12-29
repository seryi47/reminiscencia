// Cartas (ADR-0062) con el Worker de verdad (workerd y R2 de Miniflare). Se ejecuta con:
//   node --test tests/worker-e2e/sobres.test.mjs

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { LOCAL_AUTH, startLocalServer } from '../../scripts/servidor_local.mjs';
import { handleLetterRoute } from '../../worker/src/letters.js';

const LINK = 'enlace-de-prueba-0001';
const LETTER = {
  id: 'prueba', to: 'Para alguien', from: 'Otra persona', models: ['SM-X12'], link: LINK, text: 'Texto secreto.\n\nSegundo párrafo.', photo: 'data:image/jpeg;base64,/9j/4AAQ',
  list: { name: 'Para ti', description: 'De arriba abajo', songs: [`S${'a'.repeat(16)}`, `S${'b'.repeat(16)}`] },
};
const PHONE = { 'X-Modelo': 'SM-X123F' };

let local;
const call = (path, { method = 'GET', body, headers = {}, auth = false } = {}) => fetch(local.url + path, {
  method, headers: { 'Content-Type': 'application/json', ...(auth ? { 'X-Auth': LOCAL_AUTH } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
});
const open = (body, headers) => call('/api/sobre/abrir', { method: 'POST', body, headers });
const save = (letter) => call('/api/sobre', { method: 'PUT', body: letter, auth: true });

before(async () => {
  local = await startLocalServer();
  assert.equal((await save(LETTER)).status, 200);
});
after(() => local?.stop());

describe('cartas', () => {
  test('el teléfono sabe que tiene una carta, y hasta abrirla solo ve el sobre', async () => {
    const response = await call('/api/sobre', { headers: PHONE });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { ok: true, sobre: { id: 'prueba', to: 'Para alguien', from: 'Otra persona' } });
    for (const headers of [{}, { 'X-Modelo': 'SM-Z999' }, { 'X-Modelo': 'SM-X1' }]) {
      assert.deepEqual(await (await call('/api/sobre', { headers })).json(), { ok: true, sobre: null });
    }
  });

  test('con el enlace se abre las veces que haga falta, y no cuenta como abierta', async () => {
    for (let i = 0; i < 2; i += 1) {
      const response = await open({ enlace: LINK });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).carta, { id: 'prueba', to: 'Para alguien', from: 'Otra persona', text: LETTER.text, photo: LETTER.photo, list: LETTER.list });
    }
    const saved = (await (await call('/api/sobre', { auth: true })).json()).sobres.find((item) => item.id === 'prueba');
    assert.equal(saved.openedAt, undefined);
    assert.deepEqual(saved.openings.map((opening) => opening.by), ['link', 'link'], 'pero quien la escribió puede saberlo');
  });

  test('sin el enlace ni el teléfono no se abre', async () => {
    for (const [body, headers] of [[{ id: 'prueba' }], [{ enlace: 'otro' }], [{ enlace: '' }], [{ id: 'prueba', enlace: 'otro' }, PHONE], [{ id: 'prueba' }, { 'X-Modelo': 'Pixel' }], [{ id: 'otra' }, PHONE], [undefined, PHONE]]) {
      assert.equal((await open(body, headers)).status, 404, JSON.stringify([body, headers]));
    }
  });

  test('el teléfono la abre una vez: queda una hora por si se cortó la conexión, y después ya no sale para nadie', async () => {
    const files = new Map();
    const env = {
      AUTH_PASSWORD: 'x',
      PRIVATE_BUCKET: { get: async (key) => (files.has(key) ? { json: async () => JSON.parse(files.get(key)) } : null), put: async (key, value) => { files.set(key, value); } },
    };
    const start = Date.parse('2026-01-01T10:00:00Z');
    const ask = async (path, init, minutes) => {
      const response = await handleLetterRoute(path, new Request(`http://x${path}`, init), env, start + minutes * 60_000);
      return { status: response.status, ...await response.json() };
    };
    const openIt = (minutes) => ask('/api/sobre/abrir', { method: 'POST', headers: PHONE, body: '{"id":"prueba"}' }, minutes);
    const put = () => ask('/api/sobre', { method: 'PUT', headers: { 'X-Auth': 'x' }, body: JSON.stringify(LETTER) }, 0);
    assert.equal((await put()).status, 200);
    assert.equal((await openIt(0)).carta.text, LETTER.text);
    assert.equal((await openIt(59)).status, 200);
    assert.equal((await openIt(61)).status, 404);
    assert.equal((await ask('/api/sobre', { headers: PHONE }, 61)).sobre, null);
    assert.equal((await ask('/api/sobre', { headers: { 'X-Auth': 'x' } }, 61)).sobres[0].openedAt, '2026-01-01T10:00:00.000Z');
    assert.equal((await ask('/api/sobre/abrir', { method: 'POST', body: JSON.stringify({ enlace: LINK }) }, 61)).status, 200, 'por el enlace, siempre');
    // Guardarla otra vez la deja sin abrir.
    assert.equal((await put()).status, 200);
    assert.equal((await openIt(120)).status, 200);
  });

  test('para todos: cada teléfono abre la suya sin gastarla para los demás, y al pasar la fecha se acaba', async () => {
    const files = new Map();
    const env = {
      AUTH_PASSWORD: 'x',
      PRIVATE_BUCKET: { get: async (key) => (files.has(key) ? { json: async () => JSON.parse(files.get(key)) } : null), put: async (key, value) => { files.set(key, value); } },
    };
    const start = Date.parse('2026-01-01T10:00:00Z');
    const DAY = 24 * 60;
    const ask = async (path, init, minutes) => {
      const response = await handleLetterRoute(path, new Request(`http://x${path}`, init), env, start + minutes * 60_000);
      return { status: response.status, ...await response.json() };
    };
    const sees = async (model, minutes) => (await ask('/api/sobre', { headers: model ? { 'X-Modelo': model } : {} }, minutes)).sobre?.id ?? null;
    const opens = async (model, minutes) => (await ask('/api/sobre/abrir', { method: 'POST', headers: { 'X-Modelo': model }, body: '{"id":"prueba"}' }, minutes)).status;
    const put = (everyoneUntil) => ask('/api/sobre', { method: 'PUT', headers: { 'X-Auth': 'x' }, body: JSON.stringify({ ...LETTER, everyoneUntil }) }, 0);
    for (const wrong of ['mañana', '', 7, null, '2026-02-02T10:00:00Z']) assert.equal((await put(wrong)).status, 400, `${wrong}`);
    assert.equal((await put('2026-01-08T10:00:00Z')).status, 200);
    for (const [model, minutes] of [['Pixel 9', 0], ['SM-X123F', 5], ['Pixel 9', 3 * DAY], ['Otro', 6 * DAY]]) {
      assert.equal(await sees(model, minutes), 'prueba', `${model} al minuto ${minutes}`);
      assert.equal(await opens(model, minutes), 200, `${model} al minuto ${minutes}`);
    }
    assert.equal(await sees('', 1), null, 'sin decir el teléfono, no: por ahí pasa la web');
    const [saved] = (await ask('/api/sobre', { headers: { 'X-Auth': 'x' } }, 1)).sobres;
    assert.equal(saved.openedAt, '2026-01-01T10:00:00.000Z');
    assert.deepEqual(saved.openings, [
      { at: '2026-01-01T10:00:00.000Z', by: 'other' }, { at: '2026-01-01T10:05:00.000Z', by: 'recipient' },
      { at: '2026-01-04T10:00:00.000Z', by: 'other' }, { at: '2026-01-07T10:00:00.000Z', by: 'other' },
    ], 'se sabe cuándo la abrió su teléfono y no otro');
    assert.doesNotMatch(files.get('sobres/indice.json'), /Pixel|X123F|Otro/, 'el modelo no se guarda');
    // Pasada la fecha manda otra vez la regla de siempre: su teléfono, y una sola vez.
    for (const model of ['Pixel 9', 'SM-X123F']) {
      assert.equal(await sees(model, 7 * DAY), null, model);
      assert.equal(await opens(model, 7 * DAY), 404, model);
    }
  });

  test('guardar, quitar y ver el índice piden la contraseña, y no se guarda una carta a medias', async () => {
    assert.equal((await call('/api/sobre', { method: 'PUT', body: LETTER })).status, 401);
    assert.equal((await call('/api/sobre?id=prueba', { method: 'DELETE' })).status, 401);
    assert.equal((await call('/api/sobre', { headers: { 'X-Auth': 'otra' } })).status, 401);
    for (const wrong of [{ text: '' }, { id: '../x' }, { link: 'corto' }, { models: ['S'] }, { models: 'SM-X12' }, { photo: 'https://x/y.jpg' }, { list: { name: 'Vacía', songs: [] } }]) {
      assert.equal((await save({ ...LETTER, ...wrong })).status, 400, JSON.stringify(wrong));
    }
    assert.equal((await save({ ...LETTER, id: 'temporal', link: 'enlace-de-prueba-0002', models: [] })).status, 200);
    assert.equal((await call('/api/sobre?id=temporal', { method: 'DELETE', auth: true })).status, 200);
    assert.equal((await open({ enlace: 'enlace-de-prueba-0002' })).status, 404);
    assert.equal((await open({ enlace: LINK })).status, 200, 'la otra sigue');
  });
});
