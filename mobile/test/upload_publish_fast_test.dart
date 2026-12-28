import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/api_config.dart';
import 'package:reminiscencia/app_error.dart';
import 'package:reminiscencia/auth_store.dart';
import 'package:reminiscencia/worker_catalog_client.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_worker.dart';

/// Publicar contra el Worker (ADR-0052 y ADR-0059): un POST a `/api/buzon/publish` y, al volver sin error, la canción está en
/// la biblioteca y suena. Aquí, la petición en sí: qué se repite, cuánto se espera y qué significa cada respuesta. Lo que
/// hace la cola de subidas con ello está en upload_recovery_test.dart.
final ApiRoutes _fakeRoutes = ApiRoutes(base: 'https://worker.test');

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{
      kAuthPreferenceKey: 'contraseña-worker',
    });
  });

  test('publish síncrono: 200 → nueva versión sin polling', () async {
    final client = MockClient((request) async {
      expect(request.url.path, '/api/buzon/publish');
      final body = jsonDecode(request.body);
      expect(body['if_match'], 7);
      expect((body['songs'] as List).length, 1);
      return http.Response(
        jsonEncode({'ok': true, 'version': 8, 'event': {'kind': 'buzon'}}),
        200,
        headers: {'content-type': 'application/json'},
      );
    });
    final catalog = WorkerCatalogClient(
      auth: SharedPreferencesAuthStore(),
      client: client,
      routes: _fakeRoutes,
    );
    final result = await catalog.buzonPublish(
      songs: [
        {
          'title': 'Nueva',
          'artist': 'Artista',
          'duration_s': 180,
          'audio': 'audio/pending.opus',
          'size_bytes': 1234,
          'sha256': 'abc',
        },
      ],
      ifMatch: 7,
    );
    expect(result.version, 8);
  });

  test('publish 412 → refetch + retry → publicación aceptada', () async {
    var step = 0;
    final client = MockClient((request) async {
      step++;
      if (step == 1) {
        expect(jsonDecode(request.body)['if_match'], 1);
        return http.Response(
          jsonEncode({
            'ok': false,
            'error': 'if_match desactualizado',
            'current_version': 2,
          }),
          412,
          headers: {'content-type': 'application/json'},
        );
      }
      expect(jsonDecode(request.body)['if_match'], 2);
      return http.Response(
        jsonEncode({'ok': true, 'version': 3, 'event': {}}),
        200,
        headers: {'content-type': 'application/json'},
      );
    });
    final catalog = WorkerCatalogClient(
      auth: SharedPreferencesAuthStore(),
      client: client,
      routes: _fakeRoutes,
    );
    final result = await catalog.buzonPublish(
      songs: [{'title': 'Carrera'}],
      ifMatch: 1,
    );
    expect(result.version, 3);
    expect(step, 2);
  });

  group('lo que pasa cuando no sale a la primera (ADR-0059)', () {
    late List<Duration> waits;
    late List<Map<String, Object?>> sent;

    setUp(() {
      waits = [];
      sent = [];
    });

    /// Un cliente al que el Worker contesta por orden [replies]; la última se repite.
    WorkerCatalogClient catalog(List<FutureOr<http.Response> Function()> replies) =>
        WorkerCatalogClient(
          auth: MemoryAuth(),
          client: MockClient((request) async {
            sent.add((jsonDecode(request.body) as Map).cast<String, Object?>());
            final index = sent.length <= replies.length ? sent.length - 1 : replies.length - 1;
            return replies[index]();
          }),
          routes: _fakeRoutes,
          delay: (wait) async => waits.add(wait),
          retryJitter: Duration.zero,
        );

    http.Response published() => FakeWorker.json(200, {
      'ok': true,
      'version': 9,
      'event': {'kind': 'buzon'},
      'songs': [
        {'id': 'S1', 'title': 'Uno', 'artist': '', 'status': 'added'},
        {'id': 'S2', 'title': 'Dos', 'artist': '', 'status': 'republished'},
      ],
    });
    http.Response busy([String? retryAfter]) => FakeWorker.json(
      503,
      {'ok': false, 'error': 'Almacén ocupado.'},
      {'retry-after': ?retryAfter},
    );
    const songs = [
      {'title': 'Uno'},
      {'title': 'Dos'},
    ];

    test('dice dónde ha quedado cada canción, en su orden, y no manda versión', () async {
      final result = await catalog([published]).buzonPublish(songs: songs);
      expect([for (final song in result.songs) (song.id, song.status)], [
        ('S1', 'added'),
        ('S2', 'republished'),
      ]);
      expect(sent.single.keys, ['songs'], reason: 'añadir canciones vale sobre cualquier versión');
    });

    test('red cortada, tiempo agotado o servidor caído: 1, 3 y 9 s, y sale', () async {
      final result = await catalog([
        () => throw const SocketException('Connection reset by peer'),
        () => throw TimeoutException('sin respuesta'),
        busy,
        published,
      ]).buzonPublish(songs: songs);
      expect(result.version, 9);
      expect(waits, const [Duration(seconds: 1), Duration(seconds: 3), Duration(seconds: 9)]);
      expect(sent, hasLength(4));
      expect(sent.toSet().map(jsonEncode).toSet(), hasLength(1), reason: 'siempre la misma petición');
    });

    test('si no hay manera, se rinde a la cuarta y dice que es cosa del servidor', () async {
      await expectLater(
        catalog([busy]).buzonPublish(songs: songs),
        throwsA(isA<WorkerUnavailableException>().having((e) => e.message, 'message', 'Almacén ocupado.')),
      );
      expect(sent, hasLength(4));
    });

    test('al rendirse dice si es que no hay conexión o que el servidor no ha podido con esta', () async {
      for (final (reply, offline) in <(FutureOr<http.Response> Function(), bool)>[
        (() => throw const SocketException('Failed host lookup'), true),
        (() => throw TimeoutException('sin respuesta'), false),
        (busy, false),
      ]) {
        await expectLater(
          catalog([reply]).buzonPublish(songs: songs),
          throwsA(isA<WorkerUnavailableException>().having((e) => e.offline, 'offline', offline)),
        );
        sent.clear();
      }
    });

    test('publicar y editar no se esperan entre sí', () async {
      for (final slow in ['/api/catalogo/edit', '/api/buzon/publish']) {
        final reply = Completer<http.Response>();
        final client = WorkerCatalogClient(
          auth: MemoryAuth(),
          client: MockClient((request) async => request.url.path == slow ? reply.future : published()),
          routes: _fakeRoutes,
        );
        final writes = {
          '/api/catalogo/edit': client.edit(action: 'rename_song', params: const {'id': 'S1'}, ifMatch: 3),
          '/api/buzon/publish': client.buzonPublish(songs: songs),
        };
        final waiting = writes.remove(slow)!;
        await writes.values.single.timeout(const Duration(seconds: 1), onTimeout: () => fail('espera a $slow'));
        reply.complete(published());
        await waiting;
      }
    });

    testWidgets('con poca cobertura, una canción con su huella (300 KB) tiene tiempo de salir', (tester) async {
      final reply = Completer<http.Response>();
      final result = catalog([() => reply.future]).buzonPublish(
        songs: [
          {'title': 'Uno', 'fingerprint': 'x' * (300 * 1024)},
        ],
      );
      await tester.pump(kPublishTimeout + const Duration(seconds: 10));
      reply.complete(published());
      expect((await result).version, 9);
      expect(sent, hasLength(1), reason: 'sin cortarla a medias y mandarla otra vez');
    });

    test('si el servidor pide esperar más, se le hace caso', () async {
      await catalog([() => busy('20'), published]).buzonPublish(songs: songs);
      expect(waits, const [Duration(seconds: 20)]);
    });

    test('un 200 que no es del Worker (la página de un wifi de hotel) no cuenta como publicada', () async {
      final result = await catalog([
        () => http.Response('<html>Inicia sesión</html>', 200),
        published,
      ]).buzonPublish(songs: songs);
      expect(result.version, 9);
      expect(sent, hasLength(2));
    });

    test('falta el audio (424): lo dice a la primera; repetir no sirve', () async {
      await expectLater(
        catalog([
          () => FakeWorker.json(424, {'ok': false, 'code': 'audio_missing', 'error': 'No encuentro el audio de «Uno».'}),
        ]).buzonPublish(songs: songs),
        throwsA(isA<AudioMissingException>().having((e) => e.message, 'message', 'No encuentro el audio de «Uno».')),
      );
      expect(sent, hasLength(1));
    });

    test('ya estaba (409): con su id y si es el mismo fichero; con un Worker antiguo, sin ellos', () async {
      for (final (body, id, same) in [
        ({'existing': {'id': 'S9'}, 'same_content': true}, 'S9', true),
        ({'existing': {'id': 'S9'}}, 'S9', false),
        (<String, Object?>{}, null, false),
      ]) {
        await expectLater(
          catalog([
            () => FakeWorker.json(409, {'ok': false, 'error': 'Ya estaba.', ...body}),
          ]).buzonPublish(songs: songs),
          throwsA(
            isA<BuzonDuplicateException>()
                .having((e) => e.existingId, 'existingId', id)
                .having((e) => e.sameContent, 'sameContent', same),
          ),
        );
      }
    });

    test('una edición no se repite sola tras un corte: no se sabe si llegó a hacerse', () async {
      await expectLater(
        catalog([() => throw const SocketException('Connection reset by peer')]).edit(
          action: 'rename_song',
          params: const {'id': 'S1', 'title': 'Otro'},
          ifMatch: 3,
        ),
        throwsA(isA<SocketException>()),
      );
      expect(sent, hasLength(1));
      await expectLater(
        catalog([busy]).edit(action: 'rename_song', params: const {'id': 'S1'}, ifMatch: 3),
        throwsA(isA<AppException>().having((e) => e, 'no es de «repetir luego»', isNot(isA<WorkerUnavailableException>()))),
      );
      expect(sent, hasLength(2));
      expect(waits, isEmpty);
    });
  });
}
