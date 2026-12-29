// Publicar canciones de punta a punta con el Worker de verdad sobre workerd y R2 de Miniflare (ADR-0059), sin tocar
// producción. Se ejecuta con:  node --test tests/worker-e2e/publicar.test.mjs
//
// Un vigilante hace de «los demás móviles» durante todas las pruebas: lee el catálogo sin parar y, en cuanto aparece una
// canción pública nueva, pide su audio. El fallo que esto cubre es que la canción saliera en el catálogo antes que su
// audio (98 s y 218 s de 404 medidos en producción el 2026-12-27).
//
// Con WORKER_DIR se prueba otra copia del Worker (así se comprobó que con el código anterior estas pruebas fallan).

import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { LOCAL_AUTH, startLocalServer } from '../../scripts/servidor_local.mjs';
import { reconcileOrphanedUploads } from '../../worker/src/reconciler.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const songId = (bytes) => `S${sha256(bytes).slice(0, 16)}`;

/** Un fichero con cabecera Ogg Opus (la que comprueba /api/subir) y contenido único. */
function opus(sizeBytes = 200_000) {
  const head = Buffer.alloc(47);
  head.write('OggS', 0, 'latin1');
  head[5] = 2; // página de inicio de flujo
  head[26] = 1;
  head[27] = 19;
  head.write('OpusHead', 28, 'latin1');
  head[36] = 1;
  return Buffer.concat([head, randomBytes(sizeBytes - head.length)]);
}

const SEEDED = opus();
const SEEDED_ROW = {
  id: songId(SEEDED), title: 'La de siempre', artist: 'Grupo Antiguo', audio: `audio/${songId(SEEDED)}.opus`, sha256: sha256(SEEDED), size_bytes: SEEDED.length, duration_s: 180, codec: 'opus', year: null, tags: [], folder_id: null, public: true, added_at: '2026-11-01T10:00:00.000Z',
};

let local;
let watcher;

const api = (path, { method = 'POST', body, headers = {}, signal } = {}) => fetch(local.url + path, {
  method, signal, headers: { 'X-Auth': LOCAL_AUTH, 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
});
const catalog = async () => (await api('/api/catalogo/latest', { method: 'GET' })).json();
const rowOf = async (id) => (await catalog()).songs.find((song) => song.id === id);
const keys = async (bucket, prefix) => (await local.env[bucket].list({ prefix })).objects.map((object) => object.key);

/** Sube como la APK y la web: URL firmada (con lo que se sabe de la canción, `details`) y PUT directo. Devuelve { uploadId, r2Key }. */
async function upload(bytes, filename = 'Cancion.opus', details = {}) {
  const signed = await (await api('/api/upload/presign', { body: { filename, sizeBytes: bytes.length, ...details } })).json();
  assert.equal(signed.mode, 'simple');
  const put = await fetch(signed.uploadUrl, { method: 'PUT', body: bytes });
  assert.equal(put.status, 200);
  return { uploadId: signed.uploadId, r2Key: signed.r2Key };
}

const songOf = (bytes, title, extra = {}) => ({ title, artist: 'Grupo de Prueba', duration_s: 200, sha256: sha256(bytes), size_bytes: bytes.length, codec: 'opus', public: true, ...extra });
const publish = async (song, options) => {
  const response = await api('/api/buzon/publish', { body: { songs: [song] }, ...options });
  return { status: response.status, body: await response.json() };
};
const audioBytes = async (id) => {
  const response = await fetch(`${local.url}/audio/${id}.opus`);
  return { status: response.status, cache: response.headers.get('cache-control'), bytes: Buffer.from(await response.arrayBuffer()) };
};

/** Mira el catálogo sin parar y pide el audio de cada canción pública en cuanto la ve. */
function startWatcher() {
  const seen = new Set();
  const silent = [];
  let reads = 0;
  let running = true;
  const loop = (async () => {
    while (running) {
      const { songs = [] } = await catalog();
      reads += 1;
      const fresh = songs.filter((song) => song.public !== false && !seen.has(song.id));
      await Promise.all(fresh.map(async (song) => {
        seen.add(song.id);
        const { status } = await fetch(`${local.url}/audio/${song.id}.opus`, { method: 'HEAD' });
        if (status !== 200) silent.push({ id: song.id, title: song.title, status });
      }));
      await sleep(2);
    }
  })();
  return { seen, silent, reads: () => reads, stop: async () => { running = false; await loop; } };
}

before(async () => {
  local = await startLocalServer({ songs: [SEEDED_ROW], workerDir: process.env.WORKER_DIR });
  await local.env.PUBLIC_BUCKET.put(`audio/${SEEDED_ROW.id}.opus`, SEEDED);
  watcher = startWatcher();
});

after(async () => {
  await watcher?.stop();
  await local?.stop();
});

describe('publicar sobre el motor real', () => {
  test('subida directa: la canción entra con su audio, con el id de su contenido, y el privado queda limpio', async () => {
    const bytes = opus(3_000_000);
    const { uploadId, r2Key } = await upload(bytes);
    const { status, body } = await publish(songOf(bytes, 'Subida directa', { upload_id: uploadId, r2_key: r2Key }));
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.songs, [{ id: songId(bytes), title: 'Subida directa', artist: 'Grupo de Prueba', status: 'added' }]);
    const audio = await audioBytes(songId(bytes));
    assert.equal(audio.status, 200);
    assert.ok(audio.bytes.equals(bytes), 'suena exactamente lo que se subió');
    assert.match(audio.cache, /immutable/);
    const head = await local.env.PUBLIC_BUCKET.head(`audio/${songId(bytes)}.opus`);
    assert.equal(Buffer.from(head.checksums.sha256).toString('hex'), sha256(bytes), 'R2 ha comprobado y guardado la suma');
    assert.deepEqual(await keys('PRIVATE_BUCKET', `entrada/${uploadId}/`), []);
  });

  test('APK 1.4.84: manda un upload_id que no es el de su subida y aun así entra con su audio', async () => {
    const bytes = opus();
    const { uploadId } = await upload(bytes);
    const { status, body } = await publish(songOf(bytes, 'La del id equivocado', { upload_id: randomUUID() }));
    assert.equal(status, 200, JSON.stringify(body));
    assert.ok((await audioBytes(body.event.added[0].id)).bytes.equals(bytes));
    assert.deepEqual(await keys('PRIVATE_BUCKET', `entrada/${uploadId}/`), []);
  });

  test('por trozos (/api/subir): se unen, se comprueban y se publican', async () => {
    const bytes = opus(900_000);
    const uploadId = randomUUID();
    const chunks = [bytes.subarray(0, 400_000), bytes.subarray(400_000, 800_000), bytes.subarray(800_000)];
    for (const [index, chunk] of chunks.entries()) {
      const response = await fetch(`${local.url}/api/subir`, {
        method: 'POST',
        headers: { 'X-Auth': LOCAL_AUTH, 'Content-Type': 'application/octet-stream', 'X-Nombre-Archivo': 'Por%20trozos.opus', 'X-Subida-Id': uploadId, 'X-Parte': String(index), 'X-Partes': String(chunks.length) },
        body: chunk,
      });
      assert.equal(response.status, 200, await response.clone().text());
    }
    const { status, body } = await publish(songOf(bytes, 'Por trozos', { upload_id: uploadId }));
    assert.equal(status, 200, JSON.stringify(body));
    assert.ok((await audioBytes(songId(bytes))).bytes.equals(bytes));
    assert.deepEqual(await keys('PRIVATE_BUCKET', `entrada/${uploadId}/`), []);
  });

  test('si el audio no llegó, 424 y el catálogo no se toca', async () => {
    const bytes = opus();
    const { version } = await catalog();
    const { status, body } = await publish(songOf(bytes, 'Sin audio', { upload_id: randomUUID() }));
    assert.equal(status, 424);
    assert.equal(body.code, 'audio_missing');
    assert.equal((await catalog()).version, version);
    assert.equal((await audioBytes(songId(bytes))).status, 404);
  });

  test('si llegó estropeado, la suma no cuadra: ni canción ni audio', async () => {
    const good = opus();
    const damaged = Buffer.from(good);
    damaged[150_000] ^= 0xff;
    const { uploadId, r2Key } = await upload(damaged);
    const { status, body } = await publish(songOf(good, 'Estropeada', { upload_id: uploadId, r2_key: r2Key }));
    assert.equal(status, 424, JSON.stringify(body));
    assert.equal(await rowOf(songId(good)), undefined);
    assert.equal(await local.env.PUBLIC_BUCKET.head(`audio/${songId(good)}.opus`), null, 'no queda nada a medias');
  });

  test('se corta la respuesta y el móvil repite: misma canción, sin duplicarla', async () => {
    const bytes = opus();
    const { uploadId, r2Key } = await upload(bytes);
    const song = songOf(bytes, 'Repetida por el corte', { upload_id: uploadId, r2_key: r2Key });
    const first = await publish(song);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const again = await publish(song);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.version, first.body.version);
    assert.equal(again.body.event.already_there, true);
    assert.deepEqual(again.body.songs, [{ id: songId(bytes), title: 'Repetida por el corte', artist: 'Grupo de Prueba', status: 'existing' }]);
    assert.equal((await catalog()).songs.filter((row) => row.sha256 === sha256(bytes)).length, 1);
  });

  test('el envío pareció fallar y el móvil lo mandó dos veces: una sola canción, y no queda ninguna de las dos copias', async () => {
    const bytes = opus();
    const lost = await upload(bytes, 'Doble.opus', { title: 'Mandada dos veces' });
    const { uploadId, r2Key } = await upload(bytes, 'Doble.opus', { title: 'Mandada dos veces' });
    const { status, body } = await publish(songOf(bytes, 'Mandada dos veces', { upload_id: uploadId, r2_key: r2Key }));
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(await keys('PRIVATE_BUCKET', `entrada/${uploadId}/`), []);
    await reconcileOrphanedUploads(local.env, { now: Date.now() + 660_000 });
    assert.deepEqual(await keys('PRIVATE_BUCKET', `entrada/${lost.uploadId}/`), []);
    assert.equal((await catalog()).songs.filter((row) => row.sha256 === sha256(bytes) || row.title === 'Mandada dos veces').length, 1);
  });

  test('otra grabación de una que ya está, mandada dos veces: 409, y el reconciliador no publica ninguna de las dos', async () => {
    const bytes = opus();
    const lost = await upload(bytes, 'La de siempre (directo).opus');
    const { uploadId, r2Key } = await upload(bytes, 'La de siempre (directo).opus');
    const { status, body } = await publish(songOf(bytes, 'La de siempre', { artist: 'Grupo Antiguo', duration_s: 181, upload_id: uploadId, r2_key: r2Key }));
    assert.equal(status, 409, JSON.stringify(body));
    assert.equal(body.code, 'duplicate');
    assert.notEqual(body.same_content, true, 'es otra grabación');
    const { version } = await catalog();
    const summary = await reconcileOrphanedUploads(local.env, { now: Date.now() + 660_000 });
    const about = summary.details.filter((detail) => [lost.uploadId, uploadId].includes(detail.uploadId));
    assert.ok(about.every((detail) => !/^(published|moved)/.test(detail.outcome)), JSON.stringify(about));
    assert.equal(await rowOf(songId(bytes)), undefined);
    assert.equal((await catalog()).version, version);
  });

  test('la de siempre otra vez: 409 con la que ya está, y la suya no se toca', async () => {
    const { uploadId, r2Key } = await upload(SEEDED);
    const { status, body } = await publish(songOf(SEEDED, 'La de siempre', { upload_id: uploadId, r2_key: r2Key }));
    assert.equal(status, 409);
    assert.equal(body.code, 'duplicate');
    assert.deepEqual(body.existing, { id: SEEDED_ROW.id, title: 'La de siempre', artist: 'Grupo Antiguo' });
    assert.ok((await audioBytes(SEEDED_ROW.id)).bytes.equals(SEEDED));
  });

  test('ocho móviles a la vez: entran las ocho y ninguna pisa a otra', async () => {
    const files = Array.from({ length: 8 }, () => opus());
    const before = (await catalog()).version;
    const results = await Promise.all(files.map(async (bytes, index) => {
      const { uploadId, r2Key } = await upload(bytes);
      const song = songOf(bytes, `A la vez ${index + 1}`, { upload_id: uploadId, r2_key: r2Key, artist: `Artista ${index + 1}` });
      for (let attempt = 0; ; attempt += 1) {
        const result = await publish(song);
        if (result.status !== 423 || attempt === 6) return result;
        await sleep(200);
      }
    }));
    assert.deepEqual(results.map(({ status }) => status), Array(8).fill(200), JSON.stringify(results.map(({ body }) => body.error)));
    const now = await catalog();
    assert.equal(now.version, before + 8);
    for (const bytes of files) assert.ok(now.songs.some((song) => song.id === songId(bytes)));
  });

  test('ocultar una canción se la quita a los móviles; vuelve al mostrarla o al subirla otra vez, y suena (ADR-0061)', async () => {
    const edit = async (action) => assert.equal((await api('/api/catalogo/edit', { body: { action, params: { song_id: SEEDED_ROW.id } } })).status, 200);
    await edit('unpublish_song');
    assert.equal(await rowOf(SEEDED_ROW.id), undefined);
    const backup = await (await api('/api/catalogo/snapshot/latest', { method: 'GET' })).json();
    assert.equal(backup.songs.find((song) => song.id === SEEDED_ROW.id)?.public, false, 'sigue en la copia de seguridad');
    await edit('publish_song');
    assert.equal((await rowOf(SEEDED_ROW.id))?.title, 'La de siempre');

    await edit('unpublish_song');
    const { uploadId, r2Key } = await upload(SEEDED);
    const { status, body } = await publish(songOf(SEEDED, 'La de siempre', { artist: 'Grupo Antiguo', upload_id: uploadId, r2_key: r2Key }));
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.songs.map((song) => [song.id, song.status]), [[SEEDED_ROW.id, 'republished']]);
    assert.ok(await rowOf(SEEDED_ROW.id));
    assert.ok((await audioBytes(SEEDED_ROW.id)).bytes.equals(SEEDED));
  });

  test('el 404 no se queda en caché y los rangos funcionan', async () => {
    const missing = await fetch(`${local.url}/audio/S0123456789abcdef.opus`);
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get('cache-control') ?? '', /no-store/);
    const range = await fetch(`${local.url}/audio/${SEEDED_ROW.id}.opus`, { headers: { Range: 'bytes=100-199' } });
    assert.equal(range.status, 206);
    assert.ok(Buffer.from(await range.arrayBuffer()).equals(SEEDED.subarray(100, 200)));
  });
});

describe('reconciliador sobre el motor real', () => {
  const later = (seconds) => Date.now() + seconds * 1000;

  test('la app se cerró entre subir y publicar: a los 10 min la publica él, con su audio', async () => {
    const bytes = opus();
    const { uploadId } = await upload(bytes, 'Me cerraron la app.opus');
    const early = await reconcileOrphanedUploads(local.env, { now: later(300) });
    assert.ok(early.details.some((detail) => detail.uploadId === uploadId && detail.outcome === 'waiting-client'), JSON.stringify(early));
    assert.equal(await rowOf(songId(bytes)), undefined);
    const summary = await reconcileOrphanedUploads(local.env, { now: later(660) });
    assert.ok(summary.details.some((detail) => detail.uploadId === uploadId && detail.outcome === 'published-and-moved'), JSON.stringify(summary));
    assert.ok((await audioBytes(songId(bytes))).bytes.equals(bytes));
    assert.deepEqual(await keys('PRIVATE_BUCKET', `entrada/${uploadId}/`), []);
  });

  test('…y con el título, el artista y el álbum que el móvil mandó al pedir la firma', async () => {
    const bytes = opus();
    await upload(bytes, 'KAROL-G-BbY-WOW.opus', { title: 'BbY WOW', artist: 'KAROL G', album: { id: 'PLprueba_1', name: 'Mañana será bonito' } });
    const summary = await reconcileOrphanedUploads(local.env, { now: later(660) });
    assert.equal(summary.errors, 0, JSON.stringify(summary));
    const { songs, folders } = await catalog();
    const row = songs.find((song) => song.id === songId(bytes));
    assert.deepEqual([row?.title, row?.artist, row?.folder_id], ['BbY WOW', 'KAROL G', 'PLprueba_1']);
    assert.equal(folders.find((folder) => folder.id === 'PLprueba_1')?.name, 'Mañana será bonito');
    assert.ok((await audioBytes(songId(bytes))).bytes.equals(bytes));
  });

  test('«Vaciar historial»: lo que se tira no lo publica el reconciliador, y repetirlo no falla', async () => {
    const bytes = opus();
    const { uploadId } = await upload(bytes, 'Me lo he pensado mejor.opus', { title: 'Me lo he pensado mejor' });
    const other = opus();
    const { uploadId: otherId } = await upload(other, 'Esta sí.opus', { title: 'Esta sí' });
    const discard = () => api(`/api/admin/rescate/descartar?uploadId=${uploadId}`);
    const denied = await fetch(`${local.url}/api/admin/rescate/descartar?uploadId=${uploadId}`, { method: 'POST' });
    assert.equal(denied.status, 401, 'sin contraseña no se tira nada');
    assert.equal((await keys('PRIVATE_BUCKET', `entrada/${uploadId}/`)).length, 2);
    const response = await discard();
    assert.equal(response.status, 200, await response.clone().text());
    assert.ok(response.headers.get('x-reminiscencia-api'), 'la web distingue así la respuesta del Worker de la de otro servidor');
    assert.deepEqual(await keys('PRIVATE_BUCKET', `entrada/${uploadId}/`), []);
    assert.equal((await discard()).status, 404, 'ya no estaba: para la web, hecho');
    await reconcileOrphanedUploads(local.env, { now: later(660) });
    assert.equal(await rowOf(songId(bytes)), undefined);
    assert.equal((await audioBytes(songId(bytes))).status, 404);
    assert.ok(await rowOf(songId(other)), 'las demás siguen su camino');
    assert.deepEqual(await keys('PRIVATE_BUCKET', `entrada/${otherId}/`), []);
  });

  test('una firma cuyo audio no llega nunca: no se publica nada, y al día siguiente no queda ni el manifiesto', async () => {
    const signed = await (await api('/api/upload/presign', { body: { filename: 'Nunca.opus', sizeBytes: 5_000_000, title: 'Nunca llegó' } })).json();
    const prefix = `entrada/${signed.uploadId}/`;
    await reconcileOrphanedUploads(local.env, { now: later(23 * 3600) });
    assert.deepEqual(await keys('PRIVATE_BUCKET', prefix), [`${prefix}manifiesto.json`]);
    const summary = await reconcileOrphanedUploads(local.env, { now: later(25 * 3600) });
    assert.ok(summary.details.some((detail) => detail.uploadId === signed.uploadId && detail.outcome === 'removed-empty'), JSON.stringify(summary));
    assert.deepEqual(await keys('PRIVATE_BUCKET', prefix), []);
    assert.ok(!(await catalog()).songs.some((song) => song.title === 'Nunca llegó'));
  });

  test('una canción que quedó sin audio de antes lo recupera de su subida', async () => {
    const bytes = opus();
    const id = 'Sfeedfacefeedface';
    const current = await catalog();
    await local.seedCatalog({ ...current, version: current.version + 1, songs: [...current.songs, { ...SEEDED_ROW, id, title: 'Se quedó muda', artist: 'Otro Grupo', sha256: sha256(bytes), size_bytes: bytes.length, audio: `audio/${id}.opus`, public: false }] });
    const { uploadId } = await upload(bytes);
    const summary = await reconcileOrphanedUploads(local.env, { now: later(120) });
    assert.ok(summary.details.some((detail) => detail.uploadId === uploadId && detail.outcome === 'moved-to-existing' && detail.songId === id), JSON.stringify(summary));
    assert.ok((await audioBytes(id)).bytes.equals(bytes));
  });

  test('el cron de cada 5 minutos funciona dentro del Worker y deja su resumen', async () => {
    const before = await (await api('/api/admin/salud-subidas', { method: 'GET' })).json();
    await local.cron('*/5 * * * *');
    let health;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      health = await (await api('/api/admin/salud-subidas', { method: 'GET' })).json();
      if (health.last_reconcile?.at !== before.last_reconcile?.at) break;
      await sleep(100);
    }
    assert.equal(health.last_reconcile.ok, true);
    assert.equal(health.last_reconcile.errors, 0, JSON.stringify(health));
  });
});

test('en todo este rato, ninguna canción se vio en el catálogo antes de que sonara', async () => {
  await sleep(100);
  assert.ok(watcher.reads() > 50, `el vigilante solo ha mirado ${watcher.reads()} veces`);
  assert.ok(watcher.seen.size >= 15, `solo ha visto ${watcher.seen.size} canciones`);
  assert.deepEqual(watcher.silent, []);
});
