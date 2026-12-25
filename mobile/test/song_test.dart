import 'package:flutter_test/flutter_test.dart';
import 'package:reminiscencia/song.dart';

void main() {
  test('Song lee el catálogo público de la web', () {
    final song = Song.fromJson({
      'id': 'S5aac103b6eb2ecf4',
      'title': 'Charleston (Fox Trot)',
      'artist': '',
      'year': null,
      'tags': ['jazz'],
      'folder_id': null,
      'duration_s': 242.416,
      'license': 'Dominio público',
      'audio': 'audio/S5aac103b6eb2ecf4.opus',
    });
    expect(song.title, 'Charleston (Fox Trot)');
    expect(song.durationS, closeTo(242.4, 0.1));
    expect(song.tags, ['jazz']);
    expect(song.folderId, isNull);
  });

  test('Song acepta año y carpeta cuando existen', () {
    final song = Song.fromJson({
      'id': 'S1',
      'title': 'Pista',
      'artist': 'Artista',
      'year': 1925,
      'tags': <String>[],
      'folder_id': 'f1',
      'duration_s': 180,
      'license': 'CC0',
      'audio': 'audio/S1.opus',
    });
    expect(song.year, 1925);
    expect(song.folderId, 'f1');
    expect(song.durationS, 180.0);
  });

  test('Song acepta duration_s=null sin romper el parse (uploads huérfanos)', () {
    final song = Song.fromJson({
      'id': 'S6fe2da0d1fe73160',
      'title': 'upload',
      'artist': '',
      'tags': <String>[],
      'folder_id': null,
      'duration_s': null,
      'license': '',
      'audio': 'audio/S6fe2da0d1fe73160.opus',
    });
    expect(song.durationS, 0.0);
    expect(song.title, 'upload');
  });

  test('Song lee sha256 cuando el catálogo lo expone (1.4.84)', () {
    // ADR-0052: el Worker guarda sha256 en cada canción subida por buzón y lo publica. La APK
    // lo necesita para `UploadTracker._matchByContent` (bug fantasma «Publicándose…»).
    final song = Song.fromJson({
      'id': 'S6d3bb30638007b4c',
      'title': 'Acho PR',
      'artist': 'Bad Bunny',
      'tags': <String>[],
      'folder_id': null,
      'duration_s': 359.6,
      'license': '',
      'audio': 'audio/S6d3bb30638007b4c.opus',
      'sha256': '361a0cd3e76e5566321190063609f058567ecf7fc41d8662297fda50bb9e3256',
    });
    expect(
      song.sha256,
      '361a0cd3e76e5566321190063609f058567ecf7fc41d8662297fda50bb9e3256',
    );
  });

  test('Song.sha256 es cadena vacía si el catálogo no lo trae o es inválido', () {
    final sin = Song.fromJson({
      'id': 'S1',
      'title': 'Vieja de Internet Archive',
      'artist': '',
      'tags': <String>[],
      'folder_id': null,
      'duration_s': 100,
      'license': '',
      'audio': 'audio/S1.opus',
    });
    expect(sin.sha256, '');

    final malo = Song.fromJson({
      'id': 'S2',
      'title': 'x',
      'artist': '',
      'tags': <String>[],
      'folder_id': null,
      'duration_s': 100,
      'license': '',
      'audio': 'audio/S2.opus',
      'sha256': 'no-es-hex',
    });
    expect(malo.sha256, '');
  });

  test('Folder lee el árbol de carpetas', () {
    final folder = Folder.fromJson({
      'id': 'f2',
      'name': 'Jazz',
      'parent_id': 'f1',
    });
    expect(folder.parentId, 'f1');
  });
}
