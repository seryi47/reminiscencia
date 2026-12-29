import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:reminiscencia/fuzzy_search.dart';
import 'package:reminiscencia/song.dart';
import 'package:reminiscencia/ui/collection_page.dart';
import 'package:reminiscencia/ui/song_row.dart';

import 'support/fakes.dart';

Song _song(String id, String title, String artist, {String? folderId}) => Song(
  id: id,
  title: title,
  artist: artist,
  year: null,
  tags: const [],
  folderId: folderId,
  durationS: 100,
  license: '',
  audio: 'audio/$id.opus',
);

void main() {
  test('distancia de edición con letras intercambiadas', () {
    expect(editDistance('keo', 'keo'), 0);
    expect(editDistance('kid', 'kidd'), 1);
    expect(editDistance('keo', 'koe'), 1);
  });

  test('«kid keo» encuentra «Kidd Keo» y las erratas se perdonan', () {
    expect(searchScore(['SUPERSTARS Kidd Keo'], 'kid keo') > 0, isTrue);
    expect(searchScore(['Charleston Orquesta'], 'charlston') > 0, isTrue);
    expect(searchScore(['Charleston Orquesta'], 'xyz'), 0);
    expect(searchScore(['Kidd Keo'], 'kxo'), 0);
    expect(searchScore(['Kidd Keo'], 'kid pepe'), 0);
  });

  test('filterSongsByText conserva el orden y filtra por artista', () {
    final songs = [
      _song('a', 'SUPERSTARS', 'Kidd Keo'),
      _song('b', 'Olvídate', 'Kidd Keo'),
      _song('c', 'Charleston', 'Orquesta'),
    ];
    expect(filterSongsByText(songs, 'kid keo').map((s) => s.id), ['a', 'b']);
    expect(filterSongsByText(songs, 'olvidate').map((s) => s.id), ['b']);
    expect(filterSongsByText(songs, '  '), songs);
    expect(filterSongsByText(songs, 'zzzzzz'), isEmpty);
  });

  test(
    'una sincronización con canción nueva no corta un stream de YouTube',
    () async {
      final t = buildTestServices(
        songs: [_song('S0000000000000001', 'Uno', 'A')],
      );
      await t.services.library.load();
      await t.playback.playStream(
        id: 'abc',
        title: 'Tema',
        artist: 'Canal',
        uri: Uri.parse('https://example.com/a.m4a'),
      );
      t.playback.log.clear();
      t.source.songs = [
        _song('S0000000000000001', 'Uno', 'A'),
        _song('S0000000000000002', 'Dos', 'A'),
      ];
      await t.services.library.refresh();
      expect(t.playback.log.where((e) => e.startsWith('load')), isEmpty);
      expect(t.playback.nowPlaying.value.songId, 'yt-abc');
      expect(t.playback.nowPlaying.value.playing, isTrue);
    },
  );

  group('filtro de colección', () {
    testWidgets('aparece con 6 canciones o más y filtra', (tester) async {
      setWindow(tester, const Size(400, 900));
      final songs = [
        for (var i = 0; i < 7; i++)
          _song(
            'S000000000000000$i',
            i == 3 ? 'Charleston' : 'Tema $i',
            'Kidd Keo',
          ),
      ];
      final t = buildTestServices(songs: songs);
      await pumpApp(tester, t.services);
      await tester.tap(find.text('Tu biblioteca'));
      await settle(tester);
      await tester.tap(find.text('Todas las canciones'));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('collection-filter')), findsOneWidget);
      await tester.enterText(
        find.byKey(const Key('collection-filter')),
        'charlston',
      );
      await settle(tester);
      Finder inPage(String text) => find.descendant(
        of: find.byType(CollectionPage),
        matching: find.text(text),
      );
      expect(inPage('Charleston'), findsOneWidget);
      expect(inPage('Tema 0'), findsNothing);
      await tester.enterText(
        find.byKey(const Key('collection-filter')),
        'zzzzzz',
      );
      await settle(tester);
      expect(find.textContaining('Ninguna canción coincide'), findsOneWidget);
    });

    testWidgets('con pocas canciones no hay filtro', (tester) async {
      setWindow(tester, const Size(400, 900));
      final t = buildTestServices(songs: [fakeSong('S0000000000000001')]);
      await pumpApp(tester, t.services);
      await tester.tap(find.text('Tu biblioteca'));
      await settle(tester);
      await tester.tap(find.text('Todas las canciones'));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('collection-filter')), findsNothing);
    });
  });

  group('una canción encontrada buscando sigue con las demás', () {
    const folder = Folder(id: 'F0000000000000001', name: 'Disco', parentId: null);
    // Seis del disco y tres sueltas. «BbY WOW» es la última: detrás no hay ninguna, como con cualquier canción recién añadida.
    final songs = [
      for (var i = 0; i < 6; i++)
        _song('S000000000000000$i', 'Pista $i', 'Grupo', folderId: folder.id),
      _song('S0000000000000006', 'Suelta', 'Otro'),
      _song('S0000000000000007', 'Suelta también', 'Otro'),
      _song('S0000000000000008', 'BbY WOW', 'KAROL G'),
    ];
    List<String> ids(Iterable<Song> items) => [for (final song in items) song.id];

    late TestServices t;
    Future<void> open(WidgetTester tester, String section) async {
      setWindow(tester, const Size(400, 1100));
      t = buildTestServices(songs: songs, folders: const [folder]);
      await pumpApp(tester, t.services);
      await tester.tap(find.text(section));
      await settle(tester);
    }

    Future<void> tapSong(WidgetTester tester, String title) async {
      await tester.tap(find.widgetWithText(SongRow, title));
      await settle(tester);
    }

    testWidgets('desde Buscar, con toda la biblioteca, como en «Todas las canciones»', (tester) async {
      await open(tester, 'Buscar');
      await tester.enterText(find.byKey(const Key('search-field')), 'bby wow');
      await settle(tester);
      await tapSong(tester, 'BbY WOW');
      expect(t.playback.nowPlaying.value.songId, songs.last.id);
      expect(t.playback.queueOrder, ids([songs.last, ...songs.take(8)]));

      // Y «Todas las canciones» se ve como la lista que suena: su botón la pausa.
      await tester.tap(find.text('Tu biblioteca'));
      await settle(tester);
      await tester.tap(find.text('Todas las canciones'));
      await tester.pumpAndSettle();
      expect(find.bySemanticsLabel('Pausar «Todas las canciones»'), findsOneWidget);
    });

    testWidgets('con «Buscar en esta colección», con el resto de esa colección; sin texto, en su orden', (tester) async {
      await open(tester, 'Tu biblioteca');
      await tester.tap(find.widgetWithText(ChoiceChip, 'Álbumes'));
      await settle(tester);
      await tester.tap(find.text('Disco'));
      await tester.pumpAndSettle();
      final filter = find.byKey(const Key('collection-filter'));
      await tester.enterText(filter, 'pista 5');
      await settle(tester);
      expect(find.widgetWithText(SongRow, 'Pista 0'), findsNothing);
      await tapSong(tester, 'Pista 5');
      expect(t.playback.nowPlaying.value.songId, songs[5].id);
      expect(t.playback.queueOrder, ids([songs[5], ...songs.take(5)]), reason: 'no se sale del disco');

      await tester.enterText(filter, '');
      await settle(tester);
      await tapSong(tester, 'Pista 3');
      expect(t.playback.nowPlaying.value.songId, songs[3].id);
      expect(t.playback.queueOrder, ids(songs.take(6)));
      expect(t.playback.log.last, 'play:3');
    });
  });
}
