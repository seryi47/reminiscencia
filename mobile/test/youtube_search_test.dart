import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/app_error.dart';
import 'package:reminiscencia/ui/youtube_results.dart';
import 'package:reminiscencia/youtube_foreground.dart' as fg;
import 'package:reminiscencia/youtube_importer.dart';

import 'support/fakes.dart';

// 2026-12-20: stub del WakeLock y del Foreground Service para que los tests no llamen al plugin
// nativo (MissingPluginException).
void _installWakelockStub() {
  wakelockToggle = (_) async {};
  fg.startYoutubeForegroundTask = () async {};
  fg.stopYoutubeForegroundTask = () async {};
}

const _searchJson = {
  'items': [
    {
      'id': 'dQw4w9WgXcQ',
      'title': 'Tema de YouTube uno',
      'artist': 'Artista Uno',
      'durationS': 213,
    },
    {'id': 'aaaaaaaaaaa', 'title': 'Tema de YouTube dos', 'durationS': 95},
  ],
};

/// Encuentra los dos de arriba, pero no consigue descargar ninguno; con [failsAfter], no lo dice hasta entonces.
YoutubeImporter _importer(List<Uri> calls, {Future<void>? failsAfter}) => YoutubeImporter(
  client: MockClient((request) async {
    calls.add(request.url);
    if (request.url.path == '/api/youtube/search') {
      return http.Response(
        jsonEncode(_searchJson),
        200,
        headers: {'content-type': 'application/json'},
      );
    }
    await failsAfter;
    return http.Response('{"error":"no disponible"}', 500);
  }),
);

void main() {
  group('búsqueda de YouTube (datos)', () {
    test('limpia el texto y exige entre 3 y 100 letras', () {
      expect(youtubeSearchQuery('  bad   bunny '), 'bad bunny');
      expect(youtubeSearchQuery('ab'), isNull);
      expect(youtubeSearchQuery('x' * 101), isNull);
    });

    test('formatea duraciones', () {
      expect(formatYoutubeDuration(225), '3:45');
      expect(formatYoutubeDuration(3723), '1:02:03');
      expect(formatYoutubeDuration(0), '0:00');
    });

    test('descarta resultados mal formados o repetidos', () {
      final found = parseYoutubeSearch({
        'items': [
          {'id': 'dQw4w9WgXcQ', 'title': ' A ', 'artist': 'B', 'durationS': 10},
          {'id': 'dQw4w9WgXcQ', 'title': 'repetido'},
          {'id': 'corto', 'title': 'x'},
          {'id': 'aaaaaaaaaaa', 'title': ''},
        ],
      });
      expect(found, hasLength(1));
      expect(found.single.title, 'A');
      expect(found.single.url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
      expect(() => parseYoutubeSearch({}), throwsA(isA<AppException>()));
    });

    test('search usa el proxy y explica los errores', () async {
      final calls = <Uri>[];
      final found = await _importer(calls).search('bad bunny');
      expect(found, hasLength(2));
      expect(calls.single.queryParameters['q'], 'bad bunny');
      await expectLater(
        _importer(calls).search('ab'),
        throwsA(isA<AppException>()),
      );
    });
  });

  group('buscador', () {
    setUp(_installWakelockStub);

    testWidgets('sin coincidencias busca solo en YouTube', (
      tester,
    ) async {
      setWindow(tester, const Size(400, 900));
      final calls = <Uri>[];
      final t = buildTestServices(
        songs: [fakeSong('S1'), fakeSong('S2')],
        youtube: _importer(calls),
      );
      await pumpApp(tester, t.services);
      await tester.tap(find.text('Buscar'));
      await settle(tester);
      await tester.enterText(
        find.byKey(const Key('search-field')),
        'cancion inexistente zzqx',
      );
      await tester.pump(const Duration(milliseconds: 800));
      await settle(tester);
      await tester.pump(const Duration(seconds: 2));
      expect(find.text('Tema de YouTube uno'), findsOneWidget);
      expect(find.text('Artista Uno · 3:33'), findsOneWidget);

      await tester.ensureVisible(
        find.byKey(const Key('youtube-listen-dQw4w9WgXcQ')),
      );
      await tester.tap(find.byKey(const Key('youtube-listen-dQw4w9WgXcQ')));
      await settle(tester);
      // Escuchar la descarga; el proxy simulado falla y se puede reintentar. Que suene lo prueba youtube_listen_test.dart.
      await settle(tester);
      expect(
        find.descendant(
          of: find.byKey(const Key('youtube-download-dQw4w9WgXcQ')),
          matching: find.text('Reintentar'),
        ),
        findsOneWidget,
      );
    });

    testWidgets(
      'Escuchar no abre el reproductor de YouTube: dice que se está preparando y que sonará sola',
      (tester) async {
        setWindow(tester, const Size(400, 900));
        final failed = Completer<void>();
        final t = buildTestServices(
          youtube: _importer([], failsAfter: failed.future),
        );
        await pumpApp(tester, t.services);
        await tester.tap(find.text('Buscar'));
        await settle(tester);
        await tester.enterText(
          find.byKey(const Key('search-field')),
          'cancion inexistente zzqx',
        );
        await tester.pump(const Duration(milliseconds: 800));
        await settle(tester);
        await tester.pump(const Duration(seconds: 2));

        await tester.ensureVisible(
          find.byKey(const Key('youtube-listen-dQw4w9WgXcQ')),
        );
        await tester.tap(find.byKey(const Key('youtube-listen-dQw4w9WgXcQ')));
        await settle(tester);
        expect(find.byKey(const Key('youtube-embed')), findsNothing);
        expect(t.playback.log, isEmpty);
        final button = find.byKey(const Key('youtube-listen-dQw4w9WgXcQ'));
        final status = find.byKey(const Key('youtube-status-dQw4w9WgXcQ'));
        expect(find.descendant(of: button, matching: find.text('Preparando…')), findsOneWidget);
        expect(tester.widget<Text>(status).data, endsWith('Sonará sola en cuanto esté lista.'));

        // Si al final no se puede, lo dice y deja volver a intentarlo.
        failed.complete();
        await settle(tester);
        expect(find.descendant(of: button, matching: find.text('Escuchar')), findsOneWidget);
        expect(tester.widget<Text>(status).data, 'no disponible');
        expect(t.playback.log, isEmpty);
      },
    );

    testWidgets('con coincidencias en la biblioteca solo ofrece el botón', (
      tester,
    ) async {
      setWindow(tester, const Size(400, 900));
      final calls = <Uri>[];
      final t = buildTestServices(
        songs: [fakeSong('S0000000000000001')],
        youtube: _importer(calls),
      );
      await pumpApp(tester, t.services);
      await tester.tap(find.text('Buscar'));
      await settle(tester);
      await tester.enterText(find.byKey(const Key('search-field')), 'Canción');
      await tester.pump(const Duration(milliseconds: 800));
      await settle(tester);
      expect(find.byKey(const Key('youtube-search-button')), findsOneWidget);
      expect(calls.where((u) => u.path == '/api/youtube/search'), isEmpty);
      await tester.ensureVisible(
        find.byKey(const Key('youtube-search-button')),
      );
      await tester.tap(find.byKey(const Key('youtube-search-button')));
      await settle(tester);
      expect(find.text('Tema de YouTube uno'), findsOneWidget);
    });
  });
}
