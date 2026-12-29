// Tests para el helper de subida presigned (ADR-0052 ampliación). Cubre el happy path simple, el fallback
// cuando el Worker responde 503, y la detección de errores en cada fase.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';

import { PresignedUploadError, sendOpusPresigned, sha256Hex } from '../../frontend/web/js/cuidador/subida-presigned.js';

const AUDIO_BYTES = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const AUDIO_SHA = createHash('sha256').update(AUDIO_BYTES).digest('hex');

function makeAuthFetch(handler) {
  return async (path, init) => handler(path, init);
}

describe('subida presigned (ADR-0052)', () => {
  test('sha256Hex coincide con crypto estándar', async () => {
    const got = await sha256Hex(AUDIO_BYTES);
    assert.equal(got, AUDIO_SHA);
  });

  test('con un solo PUT: firma y PUT, sin cerrar nada', async () => {
    const calls = [];
    const authFetch = makeAuthFetch(async (path, init) => {
      calls.push({ path, body: JSON.parse(init.body) });
      if (path === '/api/upload/presign') {
        return new Response(JSON.stringify({
          ok: true, mode: 'simple', uploadId: 'uuid-123',
          r2Key: 'entrada/uuid-123/cancion.opus',
          uploadUrl: 'https://abc.r2.cloudflarestorage.com/presigned?X-Amz-Signature=xx',
          expiresAt: Math.floor(Date.now() / 1000) + 900,
        }), { status: 200 });
      }
      return new Response('no', { status: 404 });
    });
    const putCalls = [];
    const fetchImpl = async (url, init) => {
      putCalls.push({ url, method: init.method, bodyLength: init.body.length });
      return new Response(null, { status: 200 });
    };
    const result = await sendOpusPresigned(AUDIO_BYTES, { fileName: 'cancion.opus', authFetch, fetchImpl });
    assert.equal(result.r2Key, 'entrada/uuid-123/cancion.opus');
    assert.equal(result.sha256, AUDIO_SHA);
    assert.equal(result.sizeBytes, AUDIO_BYTES.length);
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0].method, 'PUT');
    // El audio ya está: pedir /api/upload/complete solo añadía una petición que podía fallar y hacer que se mandara dos veces.
    assert.deepEqual(calls, [{
      path: '/api/upload/presign',
      body: { filename: 'cancion.opus', sizeBytes: AUDIO_BYTES.length, contentType: 'audio/ogg' },
    }]);
  });

  test('el título, el artista y el álbum van ya con la firma, por si la página se cierra antes de publicar', async () => {
    let body;
    const authFetch = makeAuthFetch(async (path, init) => {
      body = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true, mode: 'simple', r2Key: 'entrada/u/x.opus', uploadUrl: 'https://abc/x' }), { status: 200 });
    });
    await sendOpusPresigned(AUDIO_BYTES, {
      fileName: 'x.opus',
      title: 'Mediterráneo',
      artist: 'Joan Manuel Serrat',
      album: { id: 'Fserrat', name: 'Serrat', cover: 'covers/x.jpg' },
      authFetch,
      fetchImpl: async () => new Response(null, { status: 200 }),
    });
    assert.equal(body.title, 'Mediterráneo');
    assert.equal(body.artist, 'Joan Manuel Serrat');
    assert.deepEqual(body.album, { id: 'Fserrat', name: 'Serrat' });
  });

  test('en varias partes: cada una con su etiqueta, y se cierra', async () => {
    const calls = [];
    const authFetch = makeAuthFetch(async (path, init) => {
      calls.push({ path, body: JSON.parse(init.body) });
      if (path === '/api/upload/complete') return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response(JSON.stringify({
        ok: true, mode: 'multipart', r2Key: 'entrada/u/x.opus', s3UploadId: 'mp-1', chunkBytes: 6,
        parts: [{ partNumber: 1, uploadUrl: 'https://abc/1' }, { partNumber: 2, uploadUrl: 'https://abc/2' }],
      }), { status: 200 });
    });
    const sent = [];
    const fetchImpl = async (url, init) => {
      sent.push([url, Array.from(init.body)]);
      return new Response(null, { status: 200, headers: { etag: `"${url.at(-1)}"` } });
    };
    await sendOpusPresigned(AUDIO_BYTES, { fileName: 'x.opus', authFetch, fetchImpl });
    assert.deepEqual(sent, [
      ['https://abc/1', [1, 2, 3, 4, 5, 6]],
      ['https://abc/2', [7, 8, 9, 10]],
    ]);
    assert.deepEqual(calls.map((call) => call.path), ['/api/upload/presign', '/api/upload/complete']);
    assert.deepEqual(calls[1].body, {
      r2Key: 'entrada/u/x.opus',
      s3UploadId: 'mp-1',
      parts: [{ partNumber: 1, etag: '"1"' }, { partNumber: 2, etag: '"2"' }],
    });
  });

  test('si no se puede cerrar una subida en varias partes, falla: sin cerrarla el audio no existe', async () => {
    const authFetch = makeAuthFetch(async (path) => (path === '/api/upload/complete'
      ? new Response(JSON.stringify({ ok: false, error: 'No se ha podido cerrar.' }), { status: 500 })
      : new Response(JSON.stringify({
        ok: true, mode: 'multipart', r2Key: 'entrada/u/x.opus', s3UploadId: 'mp-1', chunkBytes: 100,
        parts: [{ partNumber: 1, uploadUrl: 'https://abc/1' }],
      }), { status: 200 })));
    const fetchImpl = async () => new Response(null, { status: 200, headers: { etag: '"1"' } });
    await assert.rejects(
      sendOpusPresigned(AUDIO_BYTES, { fileName: 'x.opus', authFetch, fetchImpl }),
      (err) => err instanceof PresignedUploadError && err.phase === 'complete-http' && err.message === 'No se ha podido cerrar.',
    );
  });

  test('presign 503 lanza PresignedUploadError con phase presign-503', async () => {
    const authFetch = makeAuthFetch(async () => new Response(JSON.stringify({ ok: false, error: 'Subida directa no configurada.' }), { status: 503 }));
    await assert.rejects(
      sendOpusPresigned(AUDIO_BYTES, { fileName: 'x.opus', authFetch }),
      (err) => err instanceof PresignedUploadError && err.phase === 'presign-503',
    );
  });

  test('presign 401 lanza phase presign-auth', async () => {
    const authFetch = makeAuthFetch(async () => new Response(JSON.stringify({ ok: false }), { status: 401 }));
    await assert.rejects(
      sendOpusPresigned(AUDIO_BYTES, { fileName: 'x.opus', authFetch }),
      (err) => err instanceof PresignedUploadError && err.phase === 'presign-auth',
    );
  });

  test('error en PUT se propaga como put-simple', async () => {
    const authFetch = makeAuthFetch(async (path) => {
      if (path === '/api/upload/presign') {
        return new Response(JSON.stringify({
          ok: true, mode: 'simple', uploadId: 'u', r2Key: 'entrada/u/x.opus',
          uploadUrl: 'https://abc/x', expiresAt: 0,
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    const fetchImpl = async () => new Response('', { status: 500 });
    await assert.rejects(
      sendOpusPresigned(AUDIO_BYTES, { fileName: 'x.opus', authFetch, fetchImpl }),
      (err) => err instanceof PresignedUploadError && err.phase === 'put-simple',
    );
  });

  test('dice en qué carpeta va a quedar el audio antes de mandarlo, y también si luego falla', async () => {
    for (const status of [200, 500]) {
      const order = [];
      const authFetch = makeAuthFetch(async (path) => {
        order.push(path);
        return new Response(JSON.stringify({ ok: true, mode: 'simple', uploadId: 'uuid-123', r2Key: 'entrada/uuid-123/x.opus', uploadUrl: 'https://abc/x' }), { status: 200 });
      });
      const sending = sendOpusPresigned(AUDIO_BYTES, {
        fileName: 'x.opus',
        authFetch,
        onUploadId: (id) => order.push(id),
        fetchImpl: async (url) => { order.push(url); return new Response(null, { status }); },
      });
      if (status === 200) await sending;
      else await assert.rejects(sending, PresignedUploadError);
      assert.deepEqual(order, ['/api/upload/presign', 'uuid-123', 'https://abc/x']);
    }
  });

  test('sin authFetch lanza config', async () => {
    await assert.rejects(
      sendOpusPresigned(AUDIO_BYTES, { fileName: 'x.opus' }),
      (err) => err instanceof PresignedUploadError && err.phase === 'config',
    );
  });
});
