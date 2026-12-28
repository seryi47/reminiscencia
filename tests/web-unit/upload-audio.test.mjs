// Cómo se encuentra y se copia el audio de una subida (worker/src/upload-audio.js, ADR-0059). Sustituye a las pruebas del
// «move» de ADR-0057, con las mismas garantías y dos más: el Worker no lee en memoria las canciones que copia, y la suma la
// comprueba R2 al escribir.
//   - Con el id de la subida, solo se toca esa: ni se leen ni se listan las demás (con 40 a medias, el barrido completo
//     agotaba la CPU del Worker el 2026-12-25).
//   - Sin él, solo se prueba con las que tienen el mismo tamaño exacto.
//   - Un contenido que no es el declarado no se escribe nunca, ni se borra del privado.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';

import { handleRequest } from '../../worker/src/index.js';
import { audioKey, listUploads, markRejected, opusDuration, readUpload, removeUpload, stageAudio } from '../../worker/src/upload-audio.js';
import { fakeR2 } from './r2-falso.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const SONG = 'S0000000000000017';

function audio(seed, size) {
  const out = new Uint8Array(size);
  let x = (seed * 2654435761) >>> 0;
  for (let i = 0; i < size; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/** 40 subidas a medias de tamaños distintos, como las que había en producción el 25-dic (aquí, más pequeñas). */
function withPending(count = 40) {
  const env = { PRIVATE_BUCKET: fakeR2(), PUBLIC_BUCKET: fakeR2() };
  const uploads = Array.from({ length: count }, (_, i) => {
    const bytes = audio(i + 1, 10_000 + i * 137);
    const uploadId = `uuid-${String(i).padStart(4, '0')}`;
    env.PRIVATE_BUCKET.seed(`entrada/${uploadId}/upload.opus`, bytes);
    return { uploadId, bytes, sha256: sha256(bytes), sizeBytes: bytes.length };
  });
  return { env, uploads };
}

const inventoryOf = (env) => {
  let cached;
  return () => (cached ??= listUploads(env.PRIVATE_BUCKET));
};
const ops = (bucket, op) => bucket.calls.filter((call) => call.op === op).map((call) => call.key ?? call.prefix);
const publicBytes = (env, id = SONG) => env.PUBLIC_BUCKET.objects.get(audioKey(id))?.bytes ?? null;

describe('stageAudio: el audio de una canción, a su sitio', () => {
  test('con el id de la subida, solo toca esa aunque haya 40 a medias', async () => {
    const { env, uploads } = withPending();
    const target = uploads[17];
    const found = await stageAudio(env, { songId: SONG, ...target }, inventoryOf(env));
    assert.equal(found.source, 'upload_id');
    assert.deepEqual([...publicBytes(env)], [...target.bytes]);
    assert.deepEqual(ops(env.PRIVATE_BUCKET, 'list'), [`entrada/${target.uploadId}/`]);
    assert.deepEqual(ops(env.PRIVATE_BUCKET, 'get'), [`entrada/${target.uploadId}/upload.opus`]);
    assert.equal(ops(env.PUBLIC_BUCKET, 'put').length, 1);
    assert.equal(env.PRIVATE_BUCKET.objects.size, 40, 'copiar no borra: eso va después de escribir el catálogo');
  });

  test('copia en flujo y con la suma: R2 la comprueba, el Worker no carga la canción en memoria', async () => {
    const { env, uploads } = withPending(1);
    const put = env.PUBLIC_BUCKET.put.bind(env.PUBLIC_BUCKET);
    let value;
    env.PUBLIC_BUCKET.put = (key, body, options) => { value = body; return put(key, body, options); };
    await stageAudio(env, { songId: SONG, ...uploads[0] }, inventoryOf(env));
    assert.ok(value instanceof ReadableStream);
    assert.equal(env.PUBLIC_BUCKET.calls.find((call) => call.op === 'put').options.sha256, uploads[0].sha256);
  });

  test('con la clave completa (r2_key) usa esa subida, diga lo que diga upload_id', async () => {
    const { env, uploads } = withPending();
    const target = uploads[3];
    const found = await stageAudio(env, { songId: SONG, ...target, r2Key: `entrada/${target.uploadId}/upload.opus`, uploadId: 'otra-cosa' }, inventoryOf(env));
    assert.equal(found.source, 'r2_key');
    assert.deepEqual([...publicBytes(env)], [...target.bytes]);
  });

  test('sin un id que valga, solo prueba con las del mismo tamaño', async () => {
    const { env, uploads } = withPending();
    const target = uploads[7];
    const found = await stageAudio(env, { songId: SONG, ...target, uploadId: 'id-equivocado' }, inventoryOf(env));
    assert.equal(found.source, 'contenido');
    assert.deepEqual([...publicBytes(env)], [...target.bytes]);
    assert.equal(ops(env.PRIVATE_BUCKET, 'get').length, 1, 'un solo fichero leído, no los 40');
  });

  test('varias con el mismo tamaño exacto: acierta con la que tiene esa suma', async () => {
    const env = { PRIVATE_BUCKET: fakeR2(), PUBLIC_BUCKET: fakeR2() };
    const [a, b, c] = [1, 2, 3].map((seed) => audio(seed, 15_000));
    env.PRIVATE_BUCKET.seed('entrada/uuid-a/upload.opus', a);
    env.PRIVATE_BUCKET.seed('entrada/uuid-b/upload.opus', b);
    env.PRIVATE_BUCKET.seed('entrada/uuid-c/upload.opus', c);
    const found = await stageAudio(env, { songId: SONG, sha256: sha256(b), sizeBytes: 15_000 }, inventoryOf(env));
    assert.equal(found.upload.uploadId, 'uuid-b');
    assert.deepEqual([...publicBytes(env)], [...b]);
  });

  test('el contenido no es el declarado: no escribe nada y conserva la subida', async () => {
    const { env, uploads } = withPending(1);
    const found = await stageAudio(env, { songId: SONG, ...uploads[0], sha256: 'a'.repeat(64) }, inventoryOf(env));
    assert.equal(found, null);
    assert.equal(publicBytes(env), null);
    assert.equal(env.PRIVATE_BUCKET.objects.size, 1);
  });

  test('un reintento con el audio ya puesto no vuelve a copiar', async () => {
    const { env, uploads } = withPending(1);
    await stageAudio(env, { songId: SONG, ...uploads[0] }, inventoryOf(env));
    const again = await stageAudio(env, { songId: SONG, ...uploads[0] }, inventoryOf(env));
    assert.deepEqual(again, { source: 'ya-estaba', upload: null });
    assert.equal(ops(env.PUBLIC_BUCKET, 'put').length, 1);
  });

  test('un fallo del almacén no se confunde con «no es ese contenido»', async () => {
    const { env, uploads } = withPending(1);
    env.PUBLIC_BUCKET = fakeR2({ failOn: (op) => op === 'put' });
    await assert.rejects(stageAudio(env, { songId: SONG, ...uploads[0] }, inventoryOf(env)), /fallo simulado/);
  });

  test('un id de subida con forma rara no lista nada fuera de su carpeta', async () => {
    const { env, uploads } = withPending(2);
    for (const uploadId of ['', '../catalog', 'a/b', '*', 'x'.repeat(200)]) {
      assert.equal(await stageAudio(env, { songId: SONG, sha256: uploads[0].sha256, uploadId }, inventoryOf(env)), null);
    }
    assert.deepEqual(ops(env.PRIVATE_BUCKET, 'list'), []);
  });
});

describe('listUploads: qué hay subido', () => {
  test('reconoce las tres formas de subida y las rechazadas; un hueco entre trozos no es audio', async () => {
    const bucket = fakeR2();
    bucket.seed('entrada/firmada/Mi-cancion.opus', audio(1, 300));
    for (const i of [10, 2, 0, 1, 3, 4, 5, 6, 7, 8, 9]) bucket.seed(`entrada/trozos/${i}.part`, new Uint8Array([i]));
    bucket.seed('entrada/trozos/manifiesto.json', '{"nombre":"x.opus","partes":11}');
    bucket.seed('entrada/hueco/0.part', audio(2, 10));
    bucket.seed('entrada/hueco/2.part', audio(3, 10));
    bucket.seed('entrada/unida/0.part', audio(4, 10));
    bucket.seed('entrada/unida/combined.opus', audio(5, 20));
    bucket.seed('entrada/repe/x.opus', audio(6, 30));
    bucket.seed('entrada/suelto', 'no es una subida');
    await markRejected(bucket, (await listUploads(bucket)).get('repe'), { id: 'S1' });

    const all = await listUploads(bucket);
    assert.deepEqual([...all.keys()].sort(), ['firmada', 'hueco', 'repe', 'trozos', 'unida']);
    assert.deepEqual([all.get('firmada').filename, all.get('firmada').size, all.get('firmada').byParts], ['Mi-cancion.opus', 300, false]);
    assert.deepEqual([...await readUpload(bucket, all.get('trozos'))], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'en orden numérico, no alfabético');
    assert.deepEqual([all.get('hueco').size, await readUpload(bucket, all.get('hueco'))], [0, null]);
    assert.equal(all.get('unida').size, 20);
    assert.equal(all.get('repe').rejected, true);
    assert.equal(all.get('firmada').rejected, false);
  });

  test('con más de una página de objetos no se deja ninguna, y borrar una subida borra solo la suya', async () => {
    const bucket = fakeR2({ pageSize: 1000 });
    for (let i = 0; i < 1100; i += 1) bucket.seed(`entrada/u-${i}/x.opus`, 'x');
    const all = await listUploads(bucket);
    assert.equal(all.size, 1100);
    await removeUpload(bucket, all.get('u-5'));
    assert.equal(bucket.has('entrada/u-5/x.opus'), false);
    assert.equal(bucket.objects.size, 1099);
  });
});

describe('duración de un Ogg Opus', () => {
  test('la de un fichero de verdad (10,0065 s según ffprobe)', async () => {
    assert.equal(opusDuration(new Uint8Array(await readFile(new URL('../fixtures/tono-prueba.opus', import.meta.url)))), 10.01);
  });

  test('sin páginas Ogg, o con un fichero diminuto, null', () => {
    assert.equal(opusDuration(audio(1, 20_000)), null);
    assert.equal(opusDuration(new Uint8Array(3)), null);
  });
});

describe('subidas sin publicar, a mano (/api/admin)', () => {
  const AUTH = 'clave-de-prueba';
  const call = async (env, path, init = {}) => {
    const response = await handleRequest(new Request(`https://reminiscencia-api.prueba.workers.dev${path}`, { headers: { 'X-Auth': AUTH }, ...init }), { AUTH_PASSWORD: AUTH, ...env });
    return { status: response.status, data: await response.json() };
  };

  test('se listan con lo que se sabe de cada una, y descartar borra solo la que se dice', async () => {
    const { env } = withPending(2);
    env.PRIVATE_BUCKET.seed('entrada/trozos/0.part', audio(9, 11_000));
    env.PRIVATE_BUCKET.seed('entrada/trozos/1.part', audio(10, 4_000));
    env.PRIVATE_BUCKET.seed('entrada/trozos/manifiesto.json', '{"nombre":"X.opus","partes":2}');
    const { data } = await call(env, '/api/admin/entradas-pendientes');
    assert.equal(data.total, 3);
    assert.deepEqual(data.entries.find((entry) => entry.uploadId === 'trozos'), { uploadId: 'trozos', hasManifest: true, partsCount: 2, totalBytes: 15_000, presignedFilename: null, rejected: false });
    assert.deepEqual(data.entries.find((entry) => entry.uploadId === 'uuid-0000'), { uploadId: 'uuid-0000', hasManifest: false, partsCount: 0, totalBytes: 10_000, presignedFilename: 'upload.opus', rejected: false });

    assert.deepEqual((await call(env, '/api/admin/rescate/descartar?uploadId=trozos', { method: 'POST' })).data, { ok: true, uploadId: 'trozos', deletedKeys: 3 });
    assert.deepEqual([...(await listUploads(env.PRIVATE_BUCKET)).keys()], ['uuid-0000', 'uuid-0001']);
  });

  test('sin uploadId, con uno que no existe o sin contraseña no se borra nada', async () => {
    const { env } = withPending(2);
    for (const query of ['', '?uploadId=', '?uploadId=no-existe', '?uploadId=../audio']) {
      assert.equal((await call(env, `/api/admin/rescate/descartar${query}`, { method: 'POST' })).status, 404, query);
    }
    assert.equal((await call(env, '/api/admin/rescate/descartar?uploadId=uuid-0000', { method: 'POST', headers: {} })).status, 401);
    assert.equal((await listUploads(env.PRIVATE_BUCKET)).size, 2);
  });

  test('las rutas retiradas ya no existen', async () => {
    const { env } = withPending(1);
    for (const path of ['rescate/preparar', 'rescate/finalizar', 'rescate/descartar-basura']) {
      assert.equal((await call(env, `/api/admin/${path}?uploadId=uuid-0000`, { method: 'POST', body: '{}', headers: { 'X-Auth': AUTH } })).status, 404, path);
    }
    assert.equal((await listUploads(env.PRIVATE_BUCKET)).size, 1);
  });
});
