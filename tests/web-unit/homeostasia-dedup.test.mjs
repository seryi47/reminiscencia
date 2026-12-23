// Tests del filtro de dedup de playlists de YouTube contra la biblioteca (ADR-0019 ampliado + ADR-0046).
// Es el espejo del mobile/test/homeostasia_dedup_test.dart.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { filterYoutubePlaylist, youtubeVideoIdFromUrl, youtubePlaylistIdFromUrl } from '../../frontend/web/js/youtube-dedup.js';

const song = ({ id, title, artist = '', durationS = 180, youtubeVideoId }) => ({ id, title, artist, durationS, youtubeVideoId });
const ytItem = ({ title, artist = '', videoId }) => ({ url: videoId ? `https://youtu.be/${videoId}` : `https://youtu.be/${title}`, title, artist });

describe('filterYoutubePlaylist (ADR-0019 + ADR-0046)', () => {
  test('sin biblioteca, todo es nuevo', () => {
    const tracks = [ytItem({ title: 'Averno', artist: 'Rayden' }), ytItem({ title: 'Meteorito', artist: 'Rayden' })];
    const res = filterYoutubePlaylist(tracks, []);
    assert.equal(res.total, 2);
    assert.equal(res.newCount, 2);
    assert.equal(res.alreadyCount, 0);
    assert.deepEqual(res.toDownload, tracks);
    assert.deepEqual(res.skipped, []);
  });

  test('título igual con artista exacto se considera ya en biblioteca (sin duración en YT)', () => {
    const library = [song({ id: 's1', title: 'Meteorito', artist: 'Rayden', durationS: 261 })];
    const tracks = [ytItem({ title: 'Meteorito', artist: 'Rayden' })];
    const res = filterYoutubePlaylist(tracks, library);
    assert.equal(res.alreadyCount, 1);
    assert.equal(res.newCount, 0);
  });

  test('tolerante a «feat»: feat extra en YouTube no impide marcar como ya en biblioteca', () => {
    const library = [song({ id: 's1', title: 'Itaboy!', artist: 'Rayden', durationS: 185 })];
    const tracks = [ytItem({ title: 'Itaboy! (feat. SFDK)', artist: 'Rayden ft SFDK' })];
    const res = filterYoutubePlaylist(tracks, library);
    assert.equal(res.alreadyCount, 1);
  });

  test('tolerante a «Remastered»: cuenta como ya en biblioteca si todo lo demás cuadra', () => {
    const library = [song({ id: 's1', title: 'Clocks', artist: 'Coldplay', durationS: 307 })];
    const tracks = [ytItem({ title: 'Clocks (Remastered 2021)', artist: 'Coldplay' })];
    const res = filterYoutubePlaylist(tracks, library);
    assert.equal(res.alreadyCount, 1);
  });

  test('«(Live)» NO cuenta como que ya la tienes: se marca como nueva', () => {
    const library = [song({ id: 's1', title: 'Clocks', artist: 'Coldplay', durationS: 307 })];
    const tracks = [ytItem({ title: 'Clocks (Live at Wembley)', artist: 'Coldplay' })];
    const res = filterYoutubePlaylist(tracks, library);
    assert.equal(res.alreadyCount, 0);
    assert.equal(res.newCount, 1);
  });

  test('dedup «duro» por videoId YT: mismo id = ya la tienes, aunque metadatos no cuadren', () => {
    const library = [song({ id: 's1', title: 'título raro', artist: 'desconocido', durationS: 180, youtubeVideoId: 'vid_xyz_123' })];
    const tracks = [ytItem({ title: 'otra cosa', artist: 'otro', videoId: 'vid_xyz_123' })];
    const res = filterYoutubePlaylist(tracks, library);
    assert.equal(res.alreadyCount, 1);
    assert.equal(res.newCount, 0);
  });

  test('youtubeVideoIdFromUrl: parsea ?v= y youtu.be, vacío en malformadas', () => {
    assert.equal(youtubeVideoIdFromUrl('https://www.youtube.com/watch?v=abc123'), 'abc123');
    assert.equal(youtubeVideoIdFromUrl('https://youtu.be/xyz-789'), 'xyz-789');
    assert.equal(youtubeVideoIdFromUrl('https://m.youtu.be/mobile-id'), 'mobile-id');
    assert.equal(youtubeVideoIdFromUrl('https://example.com/nope'), '');
    assert.equal(youtubeVideoIdFromUrl(''), '');
  });

  test('youtubeVideoIdFromUrl: NO acepta hosts con sufijo youtu.be (anti-spoof, fix auditoría)', () => {
    // Antes `endsWith('youtu.be')` permitía `evil-youtu.be/aaa` → colisión con videoId del catálogo → falso
    // positivo en el dedup «duro» que marcaba como «ya la tienes» pistas ajenas.
    assert.equal(youtubeVideoIdFromUrl('https://evil-youtu.be/abc123'), '');
    assert.equal(youtubeVideoIdFromUrl('https://youtu.be.ejemplo.com/aaa'), '');
    assert.equal(youtubeVideoIdFromUrl('https://notyoutu.be/xxx'), '');
  });

  test('youtubePlaylistIdFromUrl: extrae el param list=, vacío si falta o no cuadra el formato', () => {
    assert.equal(
      youtubePlaylistIdFromUrl('https://www.youtube.com/playlist?list=PLabc-123_XYZ'),
      'PLabc-123_XYZ',
    );
    assert.equal(
      youtubePlaylistIdFromUrl('https://www.youtube.com/watch?v=abc&list=PL999'),
      'PL999',
    );
    assert.equal(youtubePlaylistIdFromUrl('https://www.youtube.com/watch?v=abc'), '');
    assert.equal(youtubePlaylistIdFromUrl(''), '');
    // Supera el tope de 64 caracteres → vacío.
    assert.equal(
      youtubePlaylistIdFromUrl(`https://www.youtube.com/playlist?list=${'A'.repeat(65)}`),
      '',
    );
    // Caracter inválido («!») → vacío.
    assert.equal(youtubePlaylistIdFromUrl('https://www.youtube.com/playlist?list=PL!nope'), '');
  });

  test('mezcla preserva orden y cuenta correctamente', () => {
    const library = [
      song({ id: 's1', title: 'Pólvora mojada', artist: 'Rayden', durationS: 221 }),
      song({ id: 's2', title: 'Meteorito', artist: 'Rayden', durationS: 261 }),
    ];
    const tracks = [
      ytItem({ title: 'Averno', artist: 'Rayden y Tanxugueiras' }),
      ytItem({ title: 'Meteorito', artist: 'Rayden' }),
      ytItem({ title: 'Haz de luz', artist: 'Rayden' }),
      ytItem({ title: 'Pólvora mojada', artist: 'Rayden' }),
    ];
    const res = filterYoutubePlaylist(tracks, library);
    assert.equal(res.total, 4);
    assert.equal(res.alreadyCount, 2);
    assert.equal(res.newCount, 2);
    assert.deepEqual(res.toDownload.map((t) => t.title), ['Averno', 'Haz de luz']);
    assert.deepEqual(res.skipped.map((t) => t.title), ['Meteorito', 'Pólvora mojada']);
  });
});
