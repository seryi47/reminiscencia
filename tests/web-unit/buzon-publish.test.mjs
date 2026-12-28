// Pruebas del endpoint del buzón publicando por el Worker (ADR-0052). fetchImpl inyectado.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { BUZON_PATH, sendBuzonPublish } from '../../frontend/web/js/catalog-remote.js';

describe('sendBuzonPublish', () => {
  test('manda songs + if_match al endpoint correcto', async () => {
    let seen;
    const fetchImpl = async (path, init) => {
      seen = { path, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ ok: true, version: 11, event: { kind: 'buzon' } }), { status: 200 });
    };
    const authorizedFetch = (path, init) => fetchImpl(path, init);
    const songs = [
      { sha256: 'a'.repeat(64), title: 'Uno', artist: 'A' },
      { sha256: 'b'.repeat(64), title: 'Dos', artist: 'B' },
    ];
    const result = await sendBuzonPublish({ songs, ifMatch: 10 }, { authorizedFetch });
    assert.equal(seen.path, BUZON_PATH);
    assert.deepEqual(seen.body, { songs, if_match: 10 });
    assert.equal(result.version, 11);
    assert.equal(result.event.kind, 'buzon');
  });

  test('un 412 se reintenta tras recargar la versión actual', async () => {
    let calls = 0;
    const authorizedFetch = async (_path, init) => {
      calls += 1;
      const body = JSON.parse(init.body);
      if (calls === 1) {
        assert.equal(body.if_match, 10);
        return new Response(JSON.stringify({ ok: false, error: 'conflicto', current_version: 12 }), { status: 412 });
      }
      assert.equal(body.if_match, 12);
      return new Response(JSON.stringify({ ok: true, version: 13 }), { status: 200 });
    };
    const result = await sendBuzonPublish(
      { songs: [{ sha256: 'a'.repeat(64), title: 'X', artist: 'Y' }], ifMatch: 10 },
      { authorizedFetch, reloadLatest: async () => ({ version: 12 }) },
    );
    assert.equal(result.version, 13);
    assert.equal(calls, 2);
  });

  test('devuelve las canciones con el id que les ha puesto el servidor', async () => {
    const songs = [{ id: 'S00000000000000aa', title: 'Uno', artist: 'A', status: 'added' }];
    const authorizedFetch = async () => new Response(JSON.stringify({ ok: true, version: 11, songs }), { status: 200 });
    assert.deepEqual((await sendBuzonPublish({ songs: [{}], ifMatch: 10 }, { authorizedFetch })).songs, songs);
  });

  test('los errores llevan su código: quien publica sabe si repetir, volver a subir o dar la canción por puesta', async () => {
    const existing = { id: 'S00000000000000bb', title: 'Otra', artist: 'B' };
    const cases = [
      [424, { error: 'El audio no ha llegado.', code: 'audio_missing' }, { status: 424, code: 'audio_missing', message: 'El audio no ha llegado.' }],
      [503, { error: 'Prueba en un momento.', code: 'storage_unavailable' }, { status: 503, code: 'storage_unavailable' }],
      [409, { error: 'Ya estaba.', code: 'duplicate', existing }, { status: 409, name: 'BuzonDuplicateError', existing }],
      [423, { error: 'Ocupado.' }, { status: 423 }],
    ];
    for (const [status, body, expected] of cases) {
      const authorizedFetch = async () => new Response(JSON.stringify({ ok: false, ...body }), { status });
      await assert.rejects(sendBuzonPublish({ songs: [{}], ifMatch: 10 }, { authorizedFetch, sleep: async () => {} }), (error) => {
        for (const [field, value] of Object.entries(expected)) assert.deepEqual(error[field], value, `${status}: ${field}`);
        return true;
      });
    }
    await assert.rejects(sendBuzonPublish({ songs: [{}], ifMatch: 10 }, { authorizedFetch: async () => { throw new TypeError('red'); } }), (error) => error.status === undefined);
  });
});
