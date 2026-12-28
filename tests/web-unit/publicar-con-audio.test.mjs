// Regla de ADR-0059: una canción NUNCA aparece en el catálogo sin que su audio esté ya en `audio/<id>.opus`.
//
// Es la regresión del fallo que más veces ha vuelto («no está guardada y no hay conexión» justo después de descargar una
// canción): el Worker escribía el catálogo primero y buscaba el audio después; si no lo encontraba, respondía 200 igual y
// la canción daba 404 hasta el siguiente repaso (hasta 5 minutos). La APK 1.4.84 lo provocaba siempre, porque mandaba un
// `upload_id` que no era el de la subida.
//
// `watchCatalog` mira el bucket en CADA escritura de catalog.json: da igual por dónde se publique (cliente nuevo, cliente
// viejo, reconciliador o edición), si en ese instante falta el audio de una canción pública, la prueba falla.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';

import { addBuzonSongs } from '../../worker/src/catalog-actions.js';
import { handleRequest } from '../../worker/src/index.js';
import { reconcileOrphanedUploads } from '../../worker/src/reconciler.js';
import { fakeR2 } from './r2-falso.mjs';

const AUTH = 'pass_de_prueba_para_X_Auth_que_no_sale_a_logs';
const MIN = 60 * 1000;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const contentId = (bytes) => `S${sha256(bytes).slice(0, 16)}`;
const ago = (ms) => new Date(Date.now() - ms).toISOString();

/** Bytes deterministas: cada semilla, un «fichero» distinto. */
function audio(seed, size = 20_000) {
  const out = new Uint8Array(size);
  let x = (seed * 2654435761) >>> 0;
  for (let i = 0; i < size; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/** Apunta cada escritura del catálogo que deja pública una canción sin su audio. */
function watchCatalog(publicBucket) {
  const violations = [];
  publicBucket.hooks.beforePut = async (key, bucket) => {
    if (key !== 'catalog/VERSION.txt') return;
    const catalog = JSON.parse(bucket.text('catalog/catalog.json'));
    for (const song of catalog.songs) {
      if (song.public !== false && !bucket.has(`audio/${song.id}.opus`)) violations.push(`v${catalog.version}: ${song.title}`);
    }
  };
  return violations;
}

function setup({ songs = [], folders = [], env = {}, failOn = null } = {}) {
  const publicBucket = fakeR2({ failOn });
  const privateBucket = fakeR2();
  publicBucket.seed('catalog/catalog.json', JSON.stringify({ version: 7, folders, songs, updated_at: ago(60 * MIN) }));
  for (const song of songs) if (song.withAudio !== false) publicBucket.seed(`audio/${song.id}.opus`, audio(999));
  const violations = watchCatalog(publicBucket);
  const fullEnv = { AUTH_PASSWORD: AUTH, PRIVATE_BUCKET: privateBucket, PUBLIC_BUCKET: publicBucket, ALLOW_LOCALHOST: '1', ...env };
  const post = async (path, body) => {
    const response = await handleRequest(new Request(`https://reminiscencia-api.prueba.workers.dev${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH, 'X-Actor': 'prueba' },
      body: JSON.stringify(body),
    }), fullEnv);
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const catalog = () => JSON.parse(publicBucket.text('catalog/catalog.json'));
  return { publicBucket, privateBucket, env: fullEnv, violations, catalog, post, publish: (song, extra = {}) => post('/api/buzon/publish', { songs: [].concat(song), ...extra }) };
}

/** Sube un fichero como el PUT firmado: un único objeto con su nombre. Devuelve los datos que manda el cliente. */
async function upload(privateBucket, bytes, { uploadId, name = 'cancion.opus', at = ago(1000) }) {
  const key = `entrada/${uploadId}/${name}`;
  await privateBucket.put(key, bytes, { uploaded: at });
  return { sha256: sha256(bytes), size_bytes: bytes.length, codec: 'opus', public: true, r2_key: key, upload_id: uploadId };
}

const entradas = (bucket) => [...bucket.objects.keys()].filter((key) => key.startsWith('entrada/'));

describe('publicar: el audio va antes que la canción (ADR-0059)', () => {
  test('cliente al día: responde 200 con el audio ya puesto, id sacado del contenido y sin restos en el privado', async () => {
    const t = setup();
    const bytes = audio(1);
    const song = await upload(t.privateBucket, bytes, { uploadId: 'subida-1' });
    const { status, data } = await t.publish({ title: 'BbY WOW', artist: 'KAROL G', duration_s: 180, ...song }, { if_match: 7 });
    assert.equal(status, 200, JSON.stringify(data));
    const id = contentId(bytes);
    assert.equal(data.songs[0].id, id, 'S + 16 primeros hex del sha256 (DATABASE.md)');
    assert.equal(data.songs[0].status, 'added');
    assert.equal(data.event.added[0].id, id, 'los clientes de antes leen event.added[0].id');
    assert.deepEqual([...t.publicBucket.objects.get(`audio/${id}.opus`).bytes], [...bytes]);
    assert.equal(t.catalog().songs.find((s) => s.id === id).audio, `audio/${id}.opus`);
    assert.deepEqual(entradas(t.privateBucket), []);
    assert.deepEqual(t.violations, []);
  });

  test('APK ≤1.4.84: con un upload_id que no es el de la subida, encuentra el audio por su contenido', async () => {
    const t = setup();
    // Otras subidas a medias, alguna del mismo tamaño exacto: no se puede confundir con ellas.
    await upload(t.privateBucket, audio(50), { uploadId: 'otra-1' });
    await upload(t.privateBucket, audio(51, 31_000), { uploadId: 'otra-2' });
    const bytes = audio(2);
    const { r2_key: _key, ...song } = await upload(t.privateBucket, bytes, { uploadId: 'id-del-servidor' });
    const { status, data } = await t.publish({ title: 'Acho PR', artist: 'Bad Bunny', ...song, upload_id: '01a2-id-propio-de-la-app' });
    assert.equal(status, 200, JSON.stringify(data));
    const id = data.event.added[0].id;
    assert.deepEqual([...t.publicBucket.objects.get(`audio/${id}.opus`).bytes], [...bytes], 'el audio está cuando responde 200');
    assert.deepEqual(t.violations, []);
    assert.deepEqual(entradas(t.privateBucket).map((key) => key.split('/')[1]).sort(), ['otra-1', 'otra-2'], 'las demás subidas no se tocan');
  });

  test('sin audio en ninguna parte: 424 y el catálogo se queda como estaba', async () => {
    const t = setup();
    const bytes = audio(3);
    const { status, data } = await t.publish({ title: 'Fantasma', artist: 'X', sha256: sha256(bytes), size_bytes: bytes.length, upload_id: 'no-existe' });
    assert.equal(status, 424);
    assert.equal(data.code, 'audio_missing');
    assert.equal(t.catalog().version, 7);
    assert.equal(t.catalog().songs.length, 0);
  });

  test('el fichero subido no es el que dice el cliente: no se publica ni se asocia', async () => {
    const t = setup();
    const song = await upload(t.privateBucket, audio(4), { uploadId: 'cambiada' });
    const other = audio(5);
    const { status } = await t.publish({ title: 'Cambiada', artist: 'X', ...song, sha256: sha256(other) });
    assert.equal(status, 424);
    assert.equal(t.catalog().songs.length, 0);
    assert.deepEqual([...t.publicBucket.objects.keys()].filter((key) => key.startsWith('audio/')), []);
    assert.equal(entradas(t.privateBucket).length, 1, 'el fichero se conserva para investigarlo');
  });

  test('sin sha256 no se puede comprobar el audio: 400 claro', async () => {
    const t = setup();
    const { sha256: _sha, ...song } = await upload(t.privateBucket, audio(6), { uploadId: 'sin-suma' });
    const { status, data } = await t.publish({ title: 'Sin suma', artist: 'X', ...song });
    assert.equal(status, 400);
    assert.match(data.error, /sha256/);
    assert.equal(t.catalog().songs.length, 0);
  });

  test('subida por trozos (/api/subir): une los trozos en orden, también con más de 10', async () => {
    const t = setup();
    const bytes = audio(7, 24_000);
    for (let i = 0; i < 12; i += 1) await t.privateBucket.put(`entrada/por-trozos/${i}.part`, bytes.slice(i * 2000, (i + 1) * 2000));
    await t.privateBucket.put('entrada/por-trozos/manifiesto.json', JSON.stringify({ nombre: 'x.opus', partes: 12 }));
    const { status, data } = await t.publish({ title: 'Por trozos', artist: 'X', sha256: sha256(bytes), size_bytes: bytes.length, upload_id: 'por-trozos' });
    assert.equal(status, 200, JSON.stringify(data));
    assert.deepEqual([...t.publicBucket.objects.get(`audio/${data.songs[0].id}.opus`).bytes], [...bytes]);
    assert.deepEqual(entradas(t.privateBucket), []);
    assert.deepEqual(t.violations, []);
  });

  test('subida por trozos a la que le falta uno: no se publica', async () => {
    const t = setup();
    const bytes = audio(8, 6000);
    await t.privateBucket.put('entrada/a-medias/0.part', bytes.slice(0, 2000));
    await t.privateBucket.put('entrada/a-medias/2.part', bytes.slice(4000));
    const { status } = await t.publish({ title: 'A medias', artist: 'X', sha256: sha256(bytes), size_bytes: bytes.length, upload_id: 'a-medias' });
    assert.equal(status, 424);
    assert.equal(t.catalog().songs.length, 0);
  });

  test('la red corta la respuesta y el móvil repite: 200 con el mismo id, sin fila ni versión de más', async () => {
    const t = setup();
    const song = { title: 'Repetida', artist: 'X', ...await upload(t.privateBucket, audio(9), { uploadId: 'rep' }) };
    const first = await t.publish(song, { if_match: 7 });
    const second = await t.publish(song);
    assert.deepEqual([first.status, second.status], [200, 200], JSON.stringify(second.data));
    assert.equal(second.data.songs[0].id, first.data.songs[0].id);
    assert.equal(second.data.songs[0].status, 'existing');
    assert.equal(second.data.event.added[0].id, first.data.songs[0].id, 'la APK 1.4.84 saca de aquí el id');
    assert.equal(second.data.version, first.data.version);
    assert.equal(t.catalog().songs.length, 1);
  });

  test('dos envíos simultáneos de la misma canción: una sola fila y los dos acaban bien', async () => {
    const t = setup();
    const song = { title: 'A la vez', artist: 'X', ...await upload(t.privateBucket, audio(10), { uploadId: 'dos' }) };
    const results = await Promise.all([t.publish(song), t.publish(song)]);
    assert.deepEqual(results.map((r) => r.status), [200, 200], JSON.stringify(results.map((r) => r.data)));
    assert.equal(results[0].data.songs[0].id, results[1].data.songs[0].id);
    assert.equal(t.catalog().songs.length, 1);
    assert.deepEqual(t.violations, []);
  });

  test('la misma canción ya publicada hace tiempo: 409 con cuál es; si le faltaba el audio, queda reparada', async () => {
    const bytes = audio(11);
    const old = { id: 'S00000000000000aa', title: 'La de antes', artist: 'X', sha256: sha256(bytes), added_at: ago(48 * 60 * MIN), audio: 'audio/S00000000000000aa.opus', withAudio: false };
    const t = setup({ songs: [old] });
    const { status, data } = await t.publish({ title: 'Otra vez', artist: 'X', ...await upload(t.privateBucket, bytes, { uploadId: 'dup' }) });
    assert.equal(status, 409);
    assert.equal(data.code, 'duplicate');
    assert.deepEqual(data.existing, { id: old.id, title: old.title, artist: old.artist });
    assert.deepEqual([...t.publicBucket.objects.get(`audio/${old.id}.opus`).bytes], [...bytes], 'el 404 de esa canción se arregla');
    assert.equal(t.catalog().version, 7);
    assert.deepEqual(entradas(t.privateBucket), [], 'el fichero repetido no se queda ocupando sitio');
  });

  test('una canción de las antiguas (sin sha256 guardado) se reconoce por su id', async () => {
    const bytes = audio(12);
    const old = { id: contentId(bytes), title: 'De las antiguas', artist: 'Y', audio: `audio/${contentId(bytes)}.opus` };
    const t = setup({ songs: [old] });
    const { status, data } = await t.publish({ title: 'Con otro nombre', artist: 'Z', ...await upload(t.privateBucket, bytes, { uploadId: 'vieja' }) });
    assert.equal(status, 409);
    assert.equal(data.existing.id, old.id);
    assert.equal(t.catalog().songs.length, 1);
  });

  test('repetida de una canción cuyo audio se recomprimió después: no se le cambia el audio', async () => {
    const bytes = audio(21);
    const old = { id: contentId(bytes), title: 'Pasada a 48k', artist: 'Y', audio: `audio/${contentId(bytes)}.opus` };
    const t = setup({ songs: [old] });
    const before = [...t.publicBucket.objects.get(`audio/${old.id}.opus`).bytes];
    const { status } = await t.publish({ title: 'Pasada a 48k', artist: 'Y', ...await upload(t.privateBucket, bytes, { uploadId: 'orig48' }) });
    assert.equal(status, 409);
    assert.deepEqual([...t.publicBucket.objects.get(`audio/${old.id}.opus`).bytes], before);
    assert.deepEqual(entradas(t.privateBucket), []);
  });

  test('volver a una versión con canciones que hoy no tienen audio: vuelven ocultas, no rotas', async () => {
    const t = setup();
    const row = (n, extra) => ({ id: `S00000000000000f${n}`, title: `De antes ${n}`, artist: 'X', ...extra });
    t.publicBucket.seed('snapshots/by-version/v3.json', JSON.stringify({ version: 3, folders: [], songs: [row(1), row(2)], updated_at: ago(MIN) }));
    t.publicBucket.seed('audio/S00000000000000f1.opus', audio(60));
    const { status, data } = await t.post('/api/catalogo/rollback', { to_version: 3 });
    assert.equal(status, 200, JSON.stringify(data));
    assert.deepEqual(t.catalog().songs.map((song) => [song.id, song.public !== false]), [['S00000000000000f1', true], ['S00000000000000f2', false]]);
    assert.deepEqual(data.event.hidden_without_audio, ['S00000000000000f2']);
    const served = await (await handleRequest(new Request('https://reminiscencia-api.prueba.workers.dev/api/catalogo/latest'), t.env)).json();
    assert.deepEqual(served.songs.map((song) => song.id), ['S00000000000000f1'], 'a los móviles solo les llega la que suena');
    assert.deepEqual(t.violations, []);
  });

  test('id del contenido ocupado por una canción recortada después: la nueva entra con otro id y no pisa su audio', async () => {
    const bytes = audio(13);
    const trimmed = { id: contentId(bytes), title: 'Recortada', artist: 'Y', sha256: sha256(audio(14)), audio: `audio/${contentId(bytes)}.opus?v=1`, added_at: ago(48 * 60 * MIN) };
    const t = setup({ songs: [trimmed] });
    const before = [...t.publicBucket.objects.get(`audio/${trimmed.id}.opus`).bytes];
    const { status, data } = await t.publish({ title: 'La original entera', artist: 'Z', ...await upload(t.privateBucket, bytes, { uploadId: 'orig' }) });
    assert.equal(status, 200, JSON.stringify(data));
    assert.notEqual(data.songs[0].id, trimmed.id);
    assert.match(data.songs[0].id, /^S[0-9a-f]{16}$/);
    assert.deepEqual([...t.publicBucket.objects.get(`audio/${trimmed.id}.opus`).bytes], before);
    assert.deepEqual(t.violations, []);
  });

  test('vuelve a publicarse una canción retirada: si su audio ya no estaba, se queda con el que llega', async () => {
    const hidden = { id: 'S00000000000000bb', title: 'Retirada', artist: 'Y', duration_s: 180, sha256: sha256(audio(15)), public: false, audio: 'audio/S00000000000000bb.opus', withAudio: false };
    const t = setup({ songs: [hidden] });
    const bytes = audio(16);
    const { status, data } = await t.publish({ title: 'Retirada', artist: 'Y', duration_s: 181, ...await upload(t.privateBucket, bytes, { uploadId: 'vuelve' }) });
    assert.equal(status, 200, JSON.stringify(data));
    assert.deepEqual([data.songs[0].id, data.songs[0].status], [hidden.id, 'republished']);
    const row = t.catalog().songs[0];
    assert.equal(row.public, true);
    assert.equal(row.sha256, sha256(bytes), 'los datos de la fila son los del audio que suena');
    assert.equal(row.size_bytes, bytes.length);
    assert.equal(row.duration_s, 181);
    assert.deepEqual([...t.publicBucket.objects.get(`audio/${hidden.id}.opus`).bytes], [...bytes]);
    assert.deepEqual(t.violations, []);
  });

  test('el almacén falla al copiar: 503 para que el cliente repita, y el catálogo no cambia', async () => {
    let broken = true;
    const t = setup({ failOn: (op, key) => broken && op === 'put' && key.startsWith('audio/') });
    const song = { title: 'Con tropiezo', artist: 'X', ...await upload(t.privateBucket, audio(17), { uploadId: 'trop' }) };
    const first = await t.publish(song);
    assert.equal(first.status, 503, JSON.stringify(first.data));
    assert.equal(t.catalog().songs.length, 0);
    broken = false;
    const second = await t.publish(song);
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.deepEqual(t.violations, []);
  });

  test('otro está escribiendo el catálogo: espera un momento en vez de fallar; si no acaba, 423', async () => {
    const t = setup();
    const lock = (ms) => t.publicBucket.seed('catalog/LOCK.json', JSON.stringify({ by: 'otro', until_ts: Date.now() + ms, token: 'suyo' }));
    lock(700);
    const quick = await t.publish({ title: 'Con cola', artist: 'X', ...await upload(t.privateBucket, audio(18), { uploadId: 'cola' }) });
    assert.equal(quick.status, 200, JSON.stringify(quick.data));
    lock(60_000);
    const t0 = Date.now();
    const busy = await t.publish({ title: 'Con mucha cola', artist: 'X', ...await upload(t.privateBucket, audio(19), { uploadId: 'cola2' }) });
    assert.equal(busy.status, 423);
    assert.ok(Number(busy.headers.get('Retry-After')) >= 1);
    assert.ok(Date.now() - t0 < 9000, 'responde antes de los 15 s que espera la APK');
    assert.deepEqual(t.violations, []);
  });

  test('if_match atrasado: 412 antes de copiar nada', async () => {
    const t = setup();
    const { status, data } = await t.publish({ title: 'Atrasada', artist: 'X', ...await upload(t.privateBucket, audio(20), { uploadId: 'atr' }) }, { if_match: 3 });
    assert.equal(status, 412);
    assert.equal(data.current_version, 7);
    assert.equal(entradas(t.privateBucket).length, 1);
  });

  test('volver a mostrar una canción cuyo audio no está: se rechaza y sigue oculta', async () => {
    const songs = [
      { id: 'S00000000000000c1', title: 'Sin audio', artist: 'X', public: false, withAudio: false },
      { id: 'S00000000000000c2', title: 'Con audio', artist: 'X', public: false },
    ];
    const t = setup({ songs });
    const edit = (id) => t.post('/api/catalogo/edit', { action: 'publish_song', params: { song_id: id } });
    const bad = await edit('S00000000000000c1');
    assert.equal(bad.status, 424);
    assert.equal(bad.data.code, 'audio_missing');
    assert.equal(t.catalog().version, 7);
    assert.equal((await edit('S00000000000000c2')).status, 200);
    assert.deepEqual(t.violations, []);
  });
});

describe('una copia repetida que se ocultó no vuelve al subirla otra vez (ADR-0061)', () => {
  const FILE = audio(61);
  const KEPT = { id: 'S00000000000000d1', title: 'Fall', artist: 'Eminem', duration_s: 262, sha256: sha256(audio(60)), audio: 'audio/S00000000000000d1.opus' };
  const COPY = { id: 'S00000000000000d2', title: 'Fall (Official Music Video)', artist: 'EminemMusic', duration_s: 311, sha256: sha256(FILE), audio: 'audio/S00000000000000d2.opus' };
  const HIDDEN_COPY = { ...COPY, public: false, duplicate_of: KEPT.id };
  const edit = (t, action, params) => t.post('/api/catalogo/edit', { action, params });
  const row = (t, id) => t.catalog().songs.find((song) => song.id === id);
  const shown = (t) => t.catalog().songs.filter((song) => song.public !== false).map((song) => song.id);

  test('al ocultarla se apunta de cuál es copia; subir el mismo fichero contesta 409 con la buena', async () => {
    const t = setup({ songs: [KEPT, COPY] });
    const hidden = await edit(t, 'unpublish_song', { song_id: COPY.id, duplicate_of: KEPT.id });
    assert.equal(hidden.status, 200, JSON.stringify(hidden.data));
    assert.equal(hidden.data.event.duplicate_of, KEPT.id);
    assert.equal(row(t, COPY.id).duplicate_of, KEPT.id);
    const { status, data } = await t.publish({ title: COPY.title, artist: COPY.artist, duration_s: 311, ...await upload(t.privateBucket, FILE, { uploadId: 'otra-vez' }) });
    assert.equal(status, 409, JSON.stringify(data));
    assert.deepEqual([data.code, data.existing], ['duplicate', { id: KEPT.id, title: 'Fall', artist: 'Eminem' }]);
    assert.deepEqual(shown(t), [KEPT.id]);
    assert.deepEqual(entradas(t.privateBucket), [], 'ese audio ya está en la biblioteca: la subida no se queda ocupando sitio');
  });

  test('otro fichero con el nombre de la copia: 409 con la buena', async () => {
    const t = setup({ songs: [KEPT, HIDDEN_COPY] });
    const { status, data } = await t.publish({ title: COPY.title, artist: COPY.artist, duration_s: 311, ...await upload(t.privateBucket, audio(62), { uploadId: 'otro-fichero' }) });
    assert.equal(status, 409, JSON.stringify(data));
    assert.equal(data.existing.id, KEPT.id);
    assert.deepEqual(shown(t), [KEPT.id]);
  });

  test('la misma grabación con otro nombre, reconocida por la huella: 409 con la buena', async () => {
    const incoming = { title: 'Pista 3', artist: 'Nadie', sha256: sha256(audio(63)), fingerprint: { hashes: [1], offsets: [0] } };
    const lookup = async () => ({ matched: true, songId: COPY.id, votes: 900, confidence: 0.95 });
    await assert.rejects(
      addBuzonSongs({ version: 7, folders: [], songs: [KEPT, HIDDEN_COPY] }, [incoming], { db: {}, lookup }),
      (error) => error.status === 409 && error.extra.existing.id === KEPT.id,
    );
  });

  test('dos fichas con el mismo audio, una oculta y sin apuntar: manda la que está a la vista, vaya antes o después', async () => {
    const twin = { ...COPY, id: 'S00000000000000d3', title: 'Con su mismo audio', artist: 'Otra', public: false };
    for (const songs of [[COPY, twin], [twin, COPY]]) {
      const t = setup({ songs });
      const { status, data } = await t.publish({ title: twin.title, artist: twin.artist, ...await upload(t.privateBucket, FILE, { uploadId: 'mismo' }) });
      assert.equal(status, 409, JSON.stringify(data));
      assert.equal(data.existing.id, COPY.id);
      assert.deepEqual(shown(t), [COPY.id]);
    }
  });

  test('si la buena ya no está a la vista, la copia vuelve y deja de ser copia', async () => {
    const t = setup({ songs: [{ ...KEPT, public: false }, HIDDEN_COPY] });
    const { status, data } = await t.publish({ title: COPY.title, artist: COPY.artist, ...await upload(t.privateBucket, FILE, { uploadId: 'vuelve' }) });
    assert.equal(status, 200, JSON.stringify(data));
    assert.deepEqual([data.songs[0].id, data.songs[0].status], [COPY.id, 'republished']);
    assert.deepEqual([shown(t), row(t, COPY.id).duplicate_of], [[COPY.id], undefined]);
  });

  test('al borrar la buena se van sus copias ocultas: si se importa otra vez, entra como nueva y con el audio que llega', async () => {
    const other = { ...HIDDEN_COPY, id: 'S00000000000000d6', sha256: sha256(audio(66)), duplicate_of: 'S00000000000000d7' };
    const t = setup({ songs: [KEPT, HIDDEN_COPY, other] });
    const deleted = await edit(t, 'delete_song', { song_id: KEPT.id });
    assert.deepEqual([deleted.status, deleted.data.event.copies], [200, [COPY.id]]);
    assert.deepEqual(t.catalog().songs.map((song) => song.id), [other.id], 'las copias de otras no se tocan');
    const fresh = audio(65);
    const { status, data } = await t.publish({ title: 'Fall', artist: 'Eminem', duration_s: 262, ...await upload(t.privateBucket, fresh, { uploadId: 'de-nuevo' }) });
    assert.equal(status, 200, JSON.stringify(data));
    assert.deepEqual([data.songs[0].id, data.songs[0].status, data.songs[0].title], [contentId(fresh), 'added', 'Fall']);
  });

  test('solo se oculta como copia de otra canción que esté a la vista', async () => {
    const t = setup({ songs: [KEPT, COPY, { ...KEPT, id: 'S00000000000000d4', public: false }] });
    for (const [kept, expected] of [[COPY.id, 400], ['S00000000000000d4', 400], ['S00000000000000ff', 404]]) {
      const { status } = await edit(t, 'unpublish_song', { song_id: COPY.id, duplicate_of: kept });
      assert.equal(status, expected, kept);
    }
    assert.equal(t.catalog().version, 7);
    assert.notEqual(row(t, COPY.id).public, false);
  });

  test('mostrarla otra vez olvida de cuál era copia; y si la buena pasa a ser copia de otra, la siguen las suyas', async () => {
    const best = { ...KEPT, id: 'S00000000000000d5', sha256: sha256(audio(64)) };
    const t = setup({ songs: [KEPT, HIDDEN_COPY, best] });
    await edit(t, 'unpublish_song', { song_id: KEPT.id, duplicate_of: best.id });
    assert.deepEqual([row(t, KEPT.id).duplicate_of, row(t, COPY.id).duplicate_of], [best.id, best.id]);
    await edit(t, 'publish_song', { song_id: COPY.id });
    assert.deepEqual([row(t, COPY.id).public, 'duplicate_of' in row(t, COPY.id)], [true, false]);
  });
});

describe('reconciliador: misma regla y sin estorbar al cliente (ADR-0059)', () => {
  test('publica lo que el cliente no llegó a publicar, con el audio puesto antes', async () => {
    const t = setup();
    const bytes = audio(30);
    await upload(t.privateBucket, bytes, { uploadId: 'olvidada', name: 'Yung Beef - Metallica.opus', at: ago(20 * MIN) });
    const summary = await reconcileOrphanedUploads(t.env);
    assert.equal(summary.published, 1, JSON.stringify(summary));
    assert.equal(t.catalog().songs[0].id, contentId(bytes));
    assert.deepEqual(t.violations, []);
    assert.deepEqual(entradas(t.privateBucket), []);
  });

  test('la duración sale del propio fichero: una canción sin ella no se puede comparar con las repetidas', async () => {
    const t = setup();
    const bytes = new Uint8Array(await readFile(new URL('../fixtures/tono-prueba.opus', import.meta.url)));
    await upload(t.privateBucket, bytes, { uploadId: 'de-verdad', name: 'Tono.opus', at: ago(20 * MIN) });
    await reconcileOrphanedUploads(t.env);
    assert.equal(t.catalog().songs[0].duration_s, 10.01);
  });

  test('deja 10 minutos al cliente: así la canción entra con su título de verdad', async () => {
    const t = setup();
    await upload(t.privateBucket, audio(31), { uploadId: 'reciente', name: 'BbY-WOW-KAROL-G.opus', at: ago(3 * MIN) });
    const summary = await reconcileOrphanedUploads(t.env);
    assert.equal(summary.published, 0);
    assert.equal(t.catalog().songs.length, 0);
    assert.equal(entradas(t.privateBucket).length, 1);
  });

  test('si se adelantó al cliente, los datos buenos del cliente sustituyen a los del nombre del fichero', async () => {
    const t = setup({ folders: [{ id: 'F0000000000000001', name: 'Álbum', parent_id: null }] });
    const bytes = audio(32);
    const song = await upload(t.privateBucket, bytes, { uploadId: 'adelantada', name: 'BbY-WOW-KAROL-G.opus', at: ago(20 * MIN) });
    await reconcileOrphanedUploads(t.env);
    const { status, data } = await t.publish({ title: 'BbY WOW', artist: 'KAROL G', duration_s: 200, gain_db: -3, folder_id: 'F0000000000000001', source: 'apk-buzon', ...song });
    assert.equal(status, 200, JSON.stringify(data));
    const rows = t.catalog().songs;
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].id, rows[0].title, rows[0].artist, rows[0].duration_s, rows[0].folder_id, rows[0].source],
      [contentId(bytes), 'BbY WOW', 'KAROL G', 200, 'F0000000000000001', 'apk-buzon']);
    assert.equal(data.songs[0].id, contentId(bytes));
    assert.deepEqual(t.violations, []);
  });

  test('una repetida rechazada (409) no vuelve a entrar con el nombre del fichero', async () => {
    const existing = { id: 'S00000000000000d1', title: 'Titanium', artist: 'David Guetta', duration_s: 245, sha256: sha256(audio(33)), added_at: ago(48 * 60 * MIN) };
    const t = setup({ songs: [existing] });
    // Misma canción, otra grabación del fichero (otro sha256): el cliente recibe 409 por título y artista.
    const { status, data } = await t.publish({ title: 'Titanium', artist: 'David Guetta', duration_s: 245, ...await upload(t.privateBucket, audio(34), { uploadId: 'repe', name: 'Titanium-David-Guetta.opus', at: ago(20 * MIN) }) });
    assert.equal(status, 409);
    assert.equal(data.existing.id, existing.id);
    const summary = await reconcileOrphanedUploads(t.env);
    assert.equal(summary.published, 0, JSON.stringify(summary));
    assert.equal(t.catalog().songs.length, 1);
    assert.ok(t.privateBucket.has('entrada/repe/Titanium-David-Guetta.opus'), 'no se borra nada que no esté publicado');
  });

  test('enviada dos veces (directa, que pareció fallar, y por trozos) y rechazada por repetida: tampoco entra por la otra copia', async () => {
    const existing = { id: 'S00000000000000d2', title: 'Titanium', artist: 'David Guetta', duration_s: 245, sha256: sha256(audio(33)), added_at: ago(48 * 60 * MIN) };
    const t = setup({ songs: [existing] });
    const bytes = audio(36);
    await upload(t.privateBucket, bytes, { uploadId: 'directa', name: 'Titanium.opus', at: ago(20 * MIN) });
    await t.privateBucket.put('entrada/por-trozos/0.part', bytes, { uploaded: ago(19 * MIN) });
    await t.privateBucket.put('entrada/por-trozos/manifiesto.json', JSON.stringify({ nombre: 'Titanium.opus', partes: 1 }), { uploaded: ago(19 * MIN) });
    // Otra canción que pesa exactamente lo mismo: no es una copia.
    await upload(t.privateBucket, audio(37), { uploadId: 'otra', name: 'Otra.opus', at: ago(20 * MIN) });
    const { status } = await t.publish({ title: 'Titanium', artist: 'David Guetta', duration_s: 245, sha256: sha256(bytes), size_bytes: bytes.length, upload_id: 'por-trozos' });
    assert.equal(status, 409);
    await reconcileOrphanedUploads(t.env);
    assert.deepEqual(t.catalog().songs.map((song) => song.title), ['Titanium', 'Otra']);
  });

  test('unos trozos sin manifiesto son una subida a medias: no se publica una canción cortada', async () => {
    const t = setup();
    await t.privateBucket.put('entrada/cortada/0.part', audio(35), { uploaded: ago(60 * MIN) });
    const summary = await reconcileOrphanedUploads(t.env);
    assert.equal(summary.published, 0, JSON.stringify(summary));
    assert.equal(t.catalog().songs.length, 0);
  });

  test('las subidas que no se pueden resolver no taponan a las que sí', async () => {
    const t = setup();
    for (let i = 0; i < 12; i += 1) await upload(t.privateBucket, audio(100 + i, 500), { uploadId: `basura-${i}`, at: ago(300 * MIN) });
    for (let i = 0; i < 12; i += 1) {
      await upload(t.privateBucket, audio(200 + i), { uploadId: `rechazada-${i}`, at: ago(200 * MIN) });
      await t.privateBucket.put(`entrada/rechazada-${i}/duplicada.json`, '{}', { uploaded: ago(200 * MIN) });
    }
    await upload(t.privateBucket, audio(40), { uploadId: 'buena', name: 'La buena.opus', at: ago(20 * MIN) });
    const summary = await reconcileOrphanedUploads(t.env);
    assert.equal(summary.published, 1, JSON.stringify(summary));
    assert.equal(t.catalog().songs[0].title, 'La buena');
  });

  test('una canción que quedó sin audio de antes se repara en cuanto aparece su fichero', async () => {
    const bytes = audio(41);
    const broken = { id: 'S00000000000000e1', title: 'Rota', artist: 'X', sha256: sha256(bytes), size_bytes: bytes.length, withAudio: false };
    const t = setup({ songs: [broken] });
    await upload(t.privateBucket, bytes, { uploadId: 'cura', at: ago(3 * MIN) });
    const summary = await reconcileOrphanedUploads(t.env);
    assert.equal(summary.moved, 1, JSON.stringify(summary));
    assert.deepEqual([...t.publicBucket.objects.get(`audio/${broken.id}.opus`).bytes], [...bytes]);
    assert.deepEqual(entradas(t.privateBucket), []);
  });

  test('la página de salud cuenta lo pendiente aparte de lo rechazado por repetido, y pide contraseña', async () => {
    const t = setup();
    await upload(t.privateBucket, audio(42), { uploadId: 'pendiente', at: ago(3 * MIN) });
    await upload(t.privateBucket, audio(43), { uploadId: 'repetida', at: ago(9 * MIN) });
    await t.privateBucket.put('entrada/repetida/duplicada.json', '{}', { uploaded: ago(9 * MIN) });
    const health = (headers) => handleRequest(new Request('https://reminiscencia-api.prueba.workers.dev/api/admin/salud-subidas', { headers }), t.env);
    assert.equal((await health({})).status, 401);
    const response = await health({ 'X-Auth': AUTH });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.entries_pending, 1);
    assert.equal(body.entries_rejected, 1);
    assert.deepEqual(body.entries.map(({ uploadId, bytes }) => [uploadId, bytes]), [['pendiente', 20_000]]);
    assert.ok(body.oldest_age_sec >= 180 && body.oldest_age_sec < 240, String(body.oldest_age_sec));
    assert.equal(body.last_reconcile, null);
  });
});

describe('lo que la app sabe de la canción viaja con la subida directa (ADR-0059)', () => {
  const R2_CREDS = { R2_ACCOUNT_ID: 'abcdef1234567890abcdef1234567890', R2_ACCESS_KEY_ID: 'AKIAEJEMPLO', R2_SECRET_ACCESS_KEY: 'secretoejemplodeprueba' };

  /** Pide la firma con `details` y, con `bytes`, sube el audio adonde le dicen. Devuelve el manifiesto guardado, o null. */
  async function send(t, details, bytes = null, at = ago(20 * MIN)) {
    const { status, data } = await t.post('/api/upload/presign', { filename: 'KAROL G — «BbY WOW».mp3', sizeBytes: 20_000, ...details });
    assert.equal(status, 200, JSON.stringify(data));
    if (bytes) await t.privateBucket.put(data.r2Key, bytes, { uploaded: at });
    const manifest = t.privateBucket.text(`entrada/${data.uploadId}/manifiesto.json`);
    return { ...data, manifest: manifest && JSON.parse(manifest) };
  }

  test('la app no llega a publicar: la canción entra con su título, su artista y su álbum, no con el nombre del fichero', async () => {
    const t = setup({ env: R2_CREDS });
    const bytes = audio(60);
    const { r2Key } = await send(t, { title: 'BbY WOW (año 2)', artist: 'KAROL G', album: { id: 'PLabc_123', name: 'Mañana será bonito' } }, bytes);
    assert.match(r2Key, /\/KAROL-G-BbY-WOW-\.mp3$/, 'el nombre del objeto no sirve de título');
    const summary = await reconcileOrphanedUploads(t.env);
    assert.equal(summary.published, 1, JSON.stringify(summary));
    const { songs, folders } = t.catalog();
    assert.deepEqual([songs[0].title, songs[0].artist, songs[0].folder_id], ['BbY WOW (año 2)', 'KAROL G', 'PLabc_123']);
    assert.deepEqual(folders.map(({ id, name }) => [id, name]), [['PLabc_123', 'Mañana será bonito']]);
    assert.deepEqual(entradas(t.privateBucket), []);
    assert.deepEqual(t.violations, []);
  });

  test('si la app publica, no queda ni el manifiesto', async () => {
    const t = setup({ env: R2_CREDS });
    const bytes = audio(61);
    const { r2Key, uploadId } = await send(t, { title: 'Una', artist: 'X' }, bytes);
    const { status } = await t.publish({ title: 'Una', artist: 'X', sha256: sha256(bytes), size_bytes: bytes.length, r2_key: r2Key, upload_id: uploadId });
    assert.equal(status, 200);
    assert.deepEqual(entradas(t.privateBucket), []);
  });

  test('sin datos no se guarda nada; los que no valen se arreglan o se dejan fuera, y nunca impiden subir', async () => {
    const t = setup({ env: R2_CREDS });
    for (const details of [{}, { title: '  ' }, { title: 7, artist: ['X'], album: 'PL1' }, { artist: 'X' }]) {
      assert.equal((await send(t, details)).manifest, null, JSON.stringify(details));
    }
    assert.deepEqual((await send(t, { title: ' Dos\nlíneas ', artist: 'a'.repeat(300), album: { id: '../fuera', name: 'Álbum' } })).manifest,
      { nombre: 'Dos líneas', artist: 'a'.repeat(200) });
    t.privateBucket.hooks.beforePut = () => { throw new Error('R2 no responde'); };
    assert.equal((await send(t, { title: 'Una' })).manifest, null);
  });

  test('los 10 minutos que se le dejan a la app cuentan desde que llega el audio, no desde la firma', async () => {
    const t = setup({ env: R2_CREDS });
    const { uploadId, r2Key } = await send(t, { title: 'Con poca cobertura' });
    const manifest = t.privateBucket.objects.get(`entrada/${uploadId}/manifiesto.json`);
    manifest.uploaded = ago(14 * MIN);
    await t.privateBucket.put(r2Key, audio(63), { uploaded: ago(3 * MIN) });
    assert.equal((await reconcileOrphanedUploads(t.env)).waiting, 1);
    assert.equal(t.catalog().songs.length, 0);
    assert.equal((await reconcileOrphanedUploads(t.env, { now: Date.now() + 8 * MIN })).published, 1);
  });

  test('si el audio no llega, el manifiesto se borra al día; antes no', async () => {
    const t = setup({ env: R2_CREDS });
    const { uploadId } = await send(t, { title: 'Nunca llegó' });
    await upload(t.privateBucket, audio(62, 500), { uploadId: 'diminuta', at: ago(48 * 60 * MIN) });
    const at = (hours) => reconcileOrphanedUploads(t.env, { now: Date.now() + hours * 60 * MIN });
    assert.equal((await at(23)).cleaned, 0);
    assert.ok(t.privateBucket.has(`entrada/${uploadId}/manifiesto.json`));
    assert.equal((await at(25)).cleaned, 1);
    assert.deepEqual(entradas(t.privateBucket), ['entrada/diminuta/cancion.opus'], 'un audio sin publicar no se borra nunca');
    assert.equal(t.catalog().songs.length, 0);
  });
});
