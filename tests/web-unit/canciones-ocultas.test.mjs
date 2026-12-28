// Una canción oculta (`public: false`) no le llega a nadie (ADR-0061). Hasta el 2026-12-28 el Worker la servía con las demás y
// ni la web ni la APK miran ese campo: una copia repetida que se había ocultado seguía a la vista.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { handleRequest } from '../../worker/src/index.js';
import { fakeR2 } from './r2-falso.mjs';

const AUTH = 'pass_de_prueba_para_X_Auth_que_no_sale_a_logs';
const VISIBLE = { id: 'S00000000000000a1', title: 'A la vista', artist: 'Grupo', audio: 'audio/S00000000000000a1.opus', public: true };
/** De antes de que existiera el campo: sin `public` también es pública. */
const OLD = { id: 'S00000000000000a2', title: 'De las antiguas', artist: 'Grupo', audio: 'audio/S00000000000000a2.opus' };
const HIDDEN = { id: 'S00000000000000a3', title: 'Copia repetida', artist: 'Grupo', audio: 'audio/S00000000000000a3.opus', public: false };

function setup(songs = [VISIBLE, HIDDEN, OLD]) {
  const bucket = fakeR2();
  bucket.seed('catalog/catalog.json', JSON.stringify({ version: 7, folders: [], songs, updated_at: '2026-12-28T10:00:00.000Z' }));
  bucket.seed('catalog/VERSION.txt', '7');
  for (const song of songs) bucket.seed(`audio/${song.id}.opus`, new Uint8Array(2000));
  const env = { AUTH_PASSWORD: AUTH, PRIVATE_BUCKET: fakeR2(), PUBLIC_BUCKET: bucket, ALLOW_LOCALHOST: '1' };
  const send = (path, init) => handleRequest(new Request(`https://reminiscencia-api.prueba.workers.dev${path}`, init), env);
  return {
    bucket,
    get: (path, headers) => send(path, { headers }),
    edit: (action, song) => send('/api/catalogo/edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth': AUTH, 'X-Actor': 'prueba' },
      body: JSON.stringify({ action, params: { song_id: song.id } }),
    }),
    stored: () => JSON.parse(bucket.text('catalog/catalog.json')).songs.map((song) => song.id),
  };
}

const ids = async (response) => (await response.json()).songs.map((song) => song.id);

describe('una canción oculta no le llega a nadie (ADR-0061)', () => {
  for (const path of ['/api/catalogo/latest', '/api/catalogo/public.json', '/api/catalogo/wait?if_version=6&timeout=0']) {
    test(`${path}: sin ella, y con las que no llevan el campo`, async () => {
      const response = await setup().get(path);
      assert.equal(response.status, 200);
      assert.deepEqual(await ids(response), [VISIBLE.id, OLD.id]);
    });
  }

  test('al que espera cambios se le va en cuanto se oculta, y vuelve al mostrarla', async () => {
    const t = setup([VISIBLE, OLD]);
    const hiding = t.get('/api/catalogo/wait?if_version=7&timeout=5');
    assert.equal((await t.edit('unpublish_song', OLD)).status, 200);
    assert.deepEqual(await ids(await hiding), [VISIBLE.id]);
    assert.equal((await t.edit('publish_song', OLD)).status, 200);
    assert.deepEqual(await ids(await t.get('/api/catalogo/latest')), [VISIBLE.id, OLD.id]);
  });

  test('sigue en el catálogo guardado y en las copias de seguridad: ocultar se puede deshacer', async () => {
    const t = setup();
    await t.edit('unpublish_song', OLD);
    assert.deepEqual(t.stored(), [VISIBLE.id, HIDDEN.id, OLD.id]);
    assert.deepEqual(await ids(await t.get('/api/catalogo/snapshot/latest')), [VISIBLE.id, HIDDEN.id, OLD.id]);
  });

  test('el buscador del servidor no la encuentra', async () => {
    const found = await (await setup().get('/api/search?q=grupo')).json();
    assert.deepEqual(found.songs.map((song) => song.id).sort(), [VISIBLE.id, OLD.id]);
  });

  test('no cuenta como «ya la tienes» al volver a importar su playlist', async () => {
    const inPlaylist = (song, video) => ({ ...song, folder_id: 'PLprueba', youtube_video_id: video });
    const t = setup([inPlaylist(VISIBLE, 'videoVisib1'), inPlaylist(HIDDEN, 'videoOculto')]);
    const info = await (await t.get('/api/catalogo/playlist-info?id=PLprueba')).json();
    assert.deepEqual(info.known_video_ids, ['videoVisib1']);
  });

  test('la auditoría avisa de dos fichas a la vista con el mismo audio, no de una copia ya oculta', async () => {
    const same = (song) => ({ ...song, sha256: 'a'.repeat(64) });
    const repeated = async (songs) => {
      const report = await (await setup(songs).get('/api/catalogo/auditoria', { 'X-Auth': AUTH })).json();
      return report.songs.filter((song) => song.tags.includes('DUPLICADO_SHA256')).map((song) => song.id);
    };
    assert.deepEqual(await repeated([same(VISIBLE), same(HIDDEN)]), []);
    assert.deepEqual(await repeated([same(VISIBLE), same(HIDDEN), same(OLD)]), [VISIBLE.id, OLD.id]);
  });

  test('sin cambios sigue contestando 304', async () => {
    const response = await setup().get('/api/catalogo/latest', { 'If-None-Match': 'W/"v7"' });
    assert.equal(response.status, 304);
  });
});
