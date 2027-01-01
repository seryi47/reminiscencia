import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/app_error.dart';
import 'package:reminiscencia/youtube_importer.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_youtube.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('el audio lo baja el propio teléfono (ADR-0063)', () {
    late Directory dir;
    late FakeYoutube youtube;
    late List<String> server; // lo que se le ha pedido al servidor
    setUp(() {
      dir = Directory.systemTemp.createTempSync('importar-directo');
      youtube = FakeYoutube();
      server = [];
    });
    tearDown(() => dir.deleteSync(recursive: true));

    /// Un conversor que manda 200 segundos de WAV, a 1.000 bytes por segundo.
    final wav = () {
      final bytes = Uint8List(44 + 200 * 1000);
      bytes
        ..setAll(0, 'RIFF'.codeUnits)
        ..setAll(8, 'WAVEfmt '.codeUnits)
        ..setAll(36, 'data'.codeUnits);
      ByteData.sublistView(bytes)
        ..setUint32(4, bytes.length - 8, Endian.little)
        ..setUint32(16, 16, Endian.little)
        ..setUint32(28, 1000, Endian.little)
        ..setUint32(40, 200 * 1000, Endian.little);
      return bytes;
    }();
    YoutubeImporter importer({bool serverWorks = true, Future<void> Function(Duration)? wait, DateTime Function()? clock}) => YoutubeImporter(
      direct: youtube.direct(),
      tempDir: () async => dir,
      wait: wait ?? (_) async {},
      clock: clock,
      client: MockClient((request) async {
        final what = request.url.pathSegments.last;
        server.add(what);
        if (!serverWorks) return http.Response('{"error":"el servidor no puede"}', 422);
        return switch (what) {
          'convert' => http.Response('{"jobId":"j"}', 200),
          'status' => http.Response('{"status":"completed"}', 200),
          _ => http.Response.bytes(wav, 200),
        };
      }),
    );
    YoutubeTrack track(String id, {String title = 'Mi tema', double? seconds, List<String> others = const []}) => YoutubeTrack(
      url: 'https://www.youtube.com/watch?v=$id',
      title: title,
      expectedDurationS: seconds,
      alternatives: [for (final other in others) 'https://www.youtube.com/watch?v=$other'],
    );

    test('sin pedirle nada al servidor', () async {
      final audios = await importer(serverWorks: false).importTracks([track('abcdefghijk', title: 'Mi: tema. 2')]);
      expect(audios.single.name, 'Mi tema. 2.webm');
      expect(await File(audios.single.path).readAsBytes(), youtube.audio);
      expect(server, isEmpty);
    });

    test('un título que no cabe en el nombre de un fichero no lo impide', () async {
      final title = '曲' * kYoutubeMaxTitleRunes; // 360 bytes, y el límite son 255
      final direct = await importer().importTracks([track('abcdefghijk', title: title)]);
      expect(direct.single.name, '$title.webm');
      youtube.onVideo = (_) => FakeYoutube.bot;
      final converted = await importer().importTracks([track('abcdefghijk', title: title)]);
      expect(converted.single.name, '$title.wav');
    });

    test('si YouTube no le deja, lo baja el servidor', () async {
      youtube.onVideo = (_) => FakeYoutube.bot;
      final audios = await importer().importTracks([track('abcdefghijk')]);
      expect(audios.single.name, 'Mi tema.wav');
      expect(await File(audios.single.path).readAsBytes(), wav);
      expect(server, ['convert', 'status', 'download']);
    });

    test('si se queda a medias, no deja restos: el servidor empieza de cero', () async {
      youtube.onChunk = (n) => n > 3 ? 403 : null;
      final audios = await importer().importTracks([track('abcdefghijk')]);
      expect(await File(audios.single.path).readAsBytes(), wav);
    });

    test('si no puede ninguno de los dos, el motivo es el de YouTube', () async {
      youtube.onVideo = (_) => FakeYoutube.refusal('Este vídeo es privado', status: 'ERROR');
      await expectLater(
        importer(serverWorks: false).importTracks([track('abcdefghijk')]),
        throwsA(isA<AppException>().having((error) => error.message, 'motivo', 'YouTube no deja bajar este vídeo: Este vídeo es privado.')),
      );
      expect(server, ['convert']);
    });

    group('si YouTube no atiende a nadie y el servidor tampoco puede', () {
      late List<int> waits;
      setUp(() => waits = []);
      Future<void> wait(Duration pause) async {
        if (pause > kYoutubeConvertCreateGap) waits.add(pause.inSeconds); // las más cortas son el ritmo al que se le pide al servidor
      }

      test('espera y vuelve a probar: a los pocos segundos se le pasa', () async {
        youtube.onVideo = (_) => waits.length < 2 ? FakeYoutube.bot : null;
        final phases = <String>[];
        final audios = await importer(serverWorks: false, wait: wait).importTracks(
          [track('abcdefghijk')],
          onProgress: (progress) => phases.add(progress.message),
        );
        expect(await File(audios.single.path).readAsBytes(), youtube.audio);
        expect(waits, [10, 20]);
        expect(phases, contains('1 de 1: esperando a que YouTube deje bajar «Mi tema»'));
        expect(server, ['convert'], reason: 'al servidor se le pide una sola vez');
      });

      test('si no se le pasa, lo dice; y durante un rato ya no se espera con las demás', () async {
        var now = DateTime(2027);
        final imports = importer(serverWorks: false, wait: wait, clock: () => now);
        youtube.onVideo = (_) => FakeYoutube.bot;
        Future<void> refused() => expectLater(
          imports.importTracks([track('abcdefghijk')]),
          throwsA(isA<AppException>().having((error) => error.message, 'motivo', 'YouTube no deja bajar canciones ahora mismo. Prueba dentro de unos minutos.')),
        );
        await refused();
        expect(waits, [10, 20, 40]);
        await refused();
        expect(waits, hasLength(3));
        now = now.add(const Duration(minutes: 6));
        await refused();
        expect(waits, hasLength(6));
      });

      test('por el vídeo o por la conexión, no espera', () async {
        final imports = importer(serverWorks: false, wait: wait);
        for (final answer in <Object>[FakeYoutube.refusal('Este vídeo es privado', status: 'ERROR'), 503]) {
          youtube.onVideo = (_) => answer;
          await expectLater(imports.importTracks([track('abcdefghijk')]), throwsA(isA<AppException>()));
        }
        expect(waits, isEmpty);
      });

      test('al cancelar mientras espera, se para', () async {
        final cancellation = YoutubeImportCancellation();
        youtube.onVideo = (_) => FakeYoutube.bot;
        final importing = importer(
          serverWorks: false,
          wait: (_) {
            scheduleMicrotask(cancellation.cancel);
            return Completer<void>().future;
          },
        ).importTracks([track('abcdefghijk')], cancellation: cancellation);
        await expectLater(importing, throwsA(isA<AppException>().having((error) => error.message, 'motivo', contains('detuvo'))));
        expect(dir.listSync(), isEmpty);
      });
    });

    test('si dura mucho menos de lo que debe, prueba con la otra versión', () async {
      final asked = <Object?>[];
      youtube.onVideo = (n) {
        asked.add(youtube.body['videoId']);
        return n == 1 ? {...youtube.video(1), 'streamingData': {'adaptiveFormats': [{...((youtube.video(1)['streamingData']! as Map)['adaptiveFormats'] as List).last as Map<String, Object?>, 'approxDurationMs': '30000'}]}} : null;
      };
      final phases = <String>[];
      final audios = await importer().importTracks(
        [track('abcdefghijk', seconds: 200, others: ['zzzzzzzzzzz'])],
        onProgress: (progress) => phases.add(progress.phase),
      );
      expect(asked, ['abcdefghijk', 'zzzzzzzzzzz']);
      expect(audios, hasLength(1));
      expect(phases, contains('salió corta; probando otra versión'));
      expect(server, isEmpty);
    });

    test('en una lista, la que falla no para a las demás', () async {
      youtube.onVideo = (_) => youtube.body['videoId'] == 'bbbbbbbbbbb' ? FakeYoutube.refusal('No está', status: 'ERROR') : null;
      final audios = await importer(serverWorks: false).importTracks([track('aaaaaaaaaaa', title: 'A'), track('bbbbbbbbbbb', title: 'B'), track('ccccccccccc', title: 'C')]);
      expect([for (final audio in audios) audio.name], ['A.webm', 'C.webm']);
    });

    test('al cancelar no la pide al servidor, y no queda nada', () async {
      final cancellation = YoutubeImportCancellation();
      youtube.rest = Completer<void>();
      final importing = expectLater(
        importer().importTracks([track('abcdefghijk')], cancellation: cancellation),
        throwsA(isA<AppException>().having((error) => error.message, 'motivo', contains('detuvo'))),
      );
      while (!youtube.asked.any((what) => what.startsWith('audio'))) {
        await Future<void>.delayed(const Duration(milliseconds: 5));
      }
      cancellation.cancel();
      youtube.rest!.complete();
      await importing;
      expect(server, isEmpty);
      expect(dir.listSync(), isEmpty);
    });
  });

  test(
    'rechaza antes de hacer red una URL que no es playlist de YouTube',
    () async {
      var calls = 0;
      final importer = YoutubeImporter(
        client: MockClient((_) async {
          calls++;
          return http.Response('{}', 200);
        }),
      );

      await expectLater(
        importer.listPlaylist('https://example.com/playlist?list=PL123'),
        throwsA(isA<AppException>()),
      );
      expect(calls, 0);
    },
  );

  test(
    'lista canciones, elimina duplicados y limita al contrato del proxy',
    () async {
      late Uri requested;
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          requested = request.url;
          return http.Response(
            jsonEncode({
              'playlist': {'id': 'PL_demo', 'title': 'Nuestra playlist'},
              'items': [
                {
                  'url': 'https://www.youtube.com/watch?v=abcdefghijk',
                  'title': 'Primera',
                  'artist': 'Desakato',
                },
                {
                  'url': 'https://www.youtube.com/watch?v=abcdefghijk',
                  'title': 'Duplicada',
                },
                {
                  'url': 'https://www.youtube.com/watch?v=ABCDEFGHIJK',
                  'title': 'Segunda',
                },
              ],
            }),
            200,
            headers: {'content-type': 'application/json'},
          );
        }),
        base: Uri.parse('https://example.test/'),
      );

      final tracks = await importer.listPlaylist(
        'https://www.youtube.com/playlist?list=PL_demo',
      );

      expect(requested.path, '/api/youtube/playlist');
      expect(
        requested.queryParameters['url'],
        contains('youtube.com/playlist'),
      );
      expect(tracks.map((track) => track.title), ['Primera', 'Segunda']);
      expect(tracks.first.artist, 'Desakato');
      expect(tracks.last.artist, '');
      expect(tracks.every((track) => track.playlistId == 'PL_demo'), isTrue);
      expect(
        tracks.every((track) => track.playlistTitle == 'Nuestra playlist'),
        isTrue,
      );
    },
  );

  test('acepta un enlace corto de vídeo de YouTube', () async {
    late Uri requested;
    final importer = YoutubeImporter(
      client: MockClient((request) async {
        requested = request.url;
        return http.Response(
          jsonEncode({
            'playlist': {'id': 'PL_demo', 'title': 'Nuestra playlist'},
            'items': [
              {
                'url': 'https://www.youtube.com/watch?v=abcdefghijk',
                'title': 'Vídeo',
              },
            ],
          }),
          200,
        );
      }),
      base: Uri.parse('https://example.test/'),
    );

    final tracks = await importer.listPlaylist('https://youtu.be/abcdefghijk');

    expect(tracks.single.title, 'Vídeo');
    expect(requested.queryParameters['url'], 'https://youtu.be/abcdefghijk');
  });

  test('traduce el error JSON del proxy', () async {
    final importer = YoutubeImporter(
      client: MockClient(
        (_) async =>
            http.Response(jsonEncode({'error': 'La playlist no existe.'}), 404),
      ),
    );

    await expectLater(
      importer.listPlaylist('https://www.youtube.com/playlist?list=PL_demo'),
      throwsA(
        isA<AppException>().having(
          (error) => error.message,
          'message',
          'La playlist no existe.',
        ),
      ),
    );
  });

  test(
    'convierte, espera, valida el WAV y conserva el orden de la playlist',
    () async {
      final wav = List<int>.filled(64, 0);
      wav.setRange(0, 4, 'RIFF'.codeUnits);
      wav.setRange(8, 12, 'WAVE'.codeUnits);
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          switch (request.url.path) {
            case '/api/youtube/playlist':
              return http.Response(
                jsonEncode({
                  'playlist': {'id': 'PL_demo', 'title': 'Nuestra playlist'},
                  'items': [
                    {
                      'url': 'https://www.youtube.com/watch?v=abcdefghijk',
                      'title': 'Mi tema',
                    },
                  ],
                }),
                200,
              );
            case '/api/convert':
              return http.Response(jsonEncode({'jobId': 'job-1'}), 200);
            case '/api/status':
              return http.Response(jsonEncode({'status': 'completed'}), 200);
            case '/api/download/':
              return http.Response.bytes(wav, 200);
            default:
              fail('Ruta inesperada: ${request.url}');
          }
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('youtube-import-test'),
      );

      final audios = await importer.importPlaylist(
        'https://www.youtube.com/playlist?list=PL_demo',
      );

      expect(audios, hasLength(1));
      expect(audios.single.name, 'Mi tema.wav');
      expect(await File(audios.single.path).readAsBytes(), wav);
      await importer.cleanup(audios);
      expect(await File(audios.single.path).exists(), isFalse);
    },
  );

  test(
    'reintenta saturación, mantiene una traza y muestra posición/progreso de cola',
    () async {
      final wav = List<int>.filled(64, 0);
      wav.setRange(0, 4, 'RIFF'.codeUnits);
      wav.setRange(8, 12, 'WAVE'.codeUnits);
      final traceIds = <String?>[];
      final pollNumbers = <String?>[];
      final phases = <String>[];
      final waits = <Duration>[];
      var createAttempts = 0;
      var statusAttempts = 0;
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          if (request.url.path == '/api/youtube/playlist') {
            return http.Response(
              jsonEncode({
                'playlist': {'id': 'PL_demo', 'title': 'Nuestra playlist'},
                'items': [
                  {
                    'url': 'https://www.youtube.com/watch?v=abcdefghijk',
                    'title': 'Mi tema',
                  },
                ],
              }),
              200,
            );
          }
          if (request.url.path == '/api/convert') {
            createAttempts++;
            traceIds.add(request.headers['x-homeostasia-trace']);
            if (createAttempts == 1) {
              return http.Response(
                jsonEncode({'error': 'Servicio temporalmente saturado'}),
                503,
                headers: {
                  'content-type': 'application/json',
                  'retry-after': '0',
                },
              );
            }
            return http.Response(jsonEncode({'jobId': 'job-1'}), 200);
          }
          if (request.url.path == '/api/status') {
            statusAttempts++;
            traceIds.add(request.headers['x-homeostasia-trace']);
            pollNumbers.add(request.headers['x-homeostasia-poll']);
            if (statusAttempts == 2) {
              return http.Response(
                jsonEncode({'ok': false, 'error': 'Error temporal del proxy.'}),
                503,
                headers: {'content-type': 'application/json'},
              );
            }
            return http.Response(
              jsonEncode(
                statusAttempts == 1
                    ? {
                        'status': 'queued',
                        'queuePosition': 37,
                        'queueLength': 50,
                        'progress': 0,
                      }
                    : {'status': 'completed'},
              ),
              200,
            );
          }
          if (request.url.path == '/api/download/') {
            return http.Response.bytes(wav, 200);
          }
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('youtube-retry-test'),
        wait: (duration) async => waits.add(duration),
      );

      final audios = await importer.importPlaylist(
        'https://www.youtube.com/playlist?list=PL_demo',
        onProgress: (progress) => phases.add(progress.message),
      );

      expect(audios, hasLength(1));
      expect(createAttempts, 2);
      expect(statusAttempts, 3);
      expect(traceIds, hasLength(5));
      expect(traceIds.toSet(), hasLength(1));
      expect(traceIds.first, matches(RegExp(r'^[a-f0-9-]{36}$')));
      expect(pollNumbers, ['1', '2', '3']);
      expect(
        phases.any((message) => message.contains('reintento 2/6')),
        isTrue,
      );
      expect(
        phases.any(
          (message) => message.contains('en cola (posición 37 de 50)'),
        ),
        isTrue,
      );
      expect(
        phases.any((message) => message.contains('reintento 1/5 en 3 s')),
        isTrue,
      );
      expect(phases.last, contains('descargando WAV'));
      expect(
        waits.any(
          (duration) =>
              duration >= const Duration(milliseconds: 1900) &&
              duration <= kYoutubeConvertCreateGap,
        ),
        isTrue,
      );
      await importer.cleanup(audios);
    },
  );

  test(
    'detiene consultas y retoma el mismo trabajo guardado tras crear otro importer',
    () async {
      final wav = List<int>.filled(64, 0);
      wav.setRange(0, 4, 'RIFF'.codeUnits);
      wav.setRange(8, 12, 'WAVE'.codeUnits);
      var createAttempts = 0;
      var statusAttempts = 0;
      final cancellation = YoutubeImportCancellation();
      final statusStarted = Completer<void>();
      final client = MockClient.streaming((request, _) async {
        http.StreamedResponse jsonResponse(Object body, int statusCode) =>
            http.StreamedResponse(
              Stream.value(utf8.encode(jsonEncode(body))),
              statusCode,
              headers: {'content-type': 'application/json'},
            );
        if (request.url.path == '/api/youtube/playlist') {
          return jsonResponse({
            'playlist': {'id': 'PL_demo', 'title': 'Nuestra playlist'},
            'items': [
              {
                'url': 'https://www.youtube.com/watch?v=abcdefghijk',
                'title': 'Mi tema',
              },
            ],
          }, 200);
        }
        if (request.url.path == '/api/convert') {
          createAttempts++;
          return jsonResponse({'jobId': 'job-persisted'}, 200);
        }
        if (request.url.path == '/api/status') {
          statusAttempts++;
          if (statusAttempts == 1) {
            final abortable = request as http.AbortableRequest;
            statusStarted.complete();
            await abortable.abortTrigger;
            throw http.RequestAbortedException(request.url);
          }
          return jsonResponse({'status': 'completed'}, 200);
        }
        if (request.url.path == '/api/download/') {
          return http.StreamedResponse(Stream.value(wav), 200);
        }
        fail('Ruta inesperada: ${request.url}');
      });
      final base = Uri.parse('https://example.test/');
      Future<Directory> tempDir() =>
          Directory.systemTemp.createTemp('youtube-resume-test');
      final firstImporter = YoutubeImporter(
        client: client,
        base: base,
        converterBase: base,
        tempDir: tempDir,
        wait: (_) async {},
      );
      final stoppedImport = firstImporter.importPlaylist(
        'https://www.youtube.com/playlist?list=PL_demo',
        cancellation: cancellation,
      );
      await statusStarted.future;
      cancellation.cancel();
      await expectLater(
        stoppedImport,
        throwsA(
          isA<AppException>().having(
            (error) => error.message,
            'message',
            'Se detuvo el seguimiento de la conversión.',
          ),
        ),
      );

      final resumedImporter = YoutubeImporter(
        client: client,
        base: base,
        converterBase: base,
        tempDir: tempDir,
        wait: (_) async {},
      );
      final audios = await resumedImporter.importPlaylist(
        'https://www.youtube.com/playlist?list=PL_demo',
      );

      expect(createAttempts, 1);
      expect(statusAttempts, 2);
      expect(audios, hasLength(1));
      await resumedImporter.cleanup(audios);
    },
  );

  test(
    'un pendingJob sin savedAt (de versiones anteriores) se descarta: se crea job nuevo',
    () async {
      // Record heredado del formato antiguo (sin `savedAt`): el TTL lo descarta y se crea job nuevo.
      // ADR-0044 ampliado 2026-11-25.
      SharedPreferences.setMockInitialValues({
        'homeostasia.youtube.job.abcdefghijk': jsonEncode({
          'jobId': 'job-expired',
          'traceId': '01234567-89ab-4cde-8abc-0123456789ab',
        }),
      });
      final wav = List<int>.filled(64, 0);
      wav.setRange(0, 4, 'RIFF'.codeUnits);
      wav.setRange(8, 12, 'WAVE'.codeUnits);
      final jobIdsConsultados = <String>[];
      var createAttempts = 0;
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          if (request.url.path == '/api/youtube/playlist') {
            return http.Response(
              jsonEncode({
                'playlist': {'id': 'PL_demo', 'title': 'Nuestra playlist'},
                'items': [
                  {
                    'url': 'https://www.youtube.com/watch?v=abcdefghijk',
                    'title': 'Mi tema',
                  },
                ],
              }),
              200,
            );
          }
          if (request.url.path == '/api/status') {
            jobIdsConsultados.add(request.url.queryParameters['jobId'] ?? '');
            return http.Response(jsonEncode({'status': 'completed'}), 200);
          }
          if (request.url.path == '/api/convert') {
            createAttempts++;
            return http.Response(jsonEncode({'jobId': 'job-new'}), 200);
          }
          if (request.url.path == '/api/download/') {
            return http.Response.bytes(wav, 200);
          }
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('youtube-expired-test'),
        wait: (_) async {},
      );

      final audios = await importer.importPlaylist(
        'https://www.youtube.com/playlist?list=PL_demo',
      );

      expect(
        createAttempts,
        1,
        reason:
            'El record heredado sin `savedAt` se descarta y se crea un job nuevo en vez de reutilizar `job-expired`.',
      );
      expect(jobIdsConsultados, ['job-new']);
      expect(audios, hasLength(1));
      await importer.cleanup(audios);
    },
  );

  test(
    'un 404 en /api/status para un job recién creado se rescata creando uno nuevo',
    () async {
      // yttowav acepta /api/convert pero descarta en backend cuando satura concurrencia por IP. Rescate transparente:
      // un único reintento con job nuevo. ADR-0044 ampliado 2026-11-25.
      SharedPreferences.setMockInitialValues({});
      final wav = List<int>.filled(64, 0);
      wav.setRange(0, 4, 'RIFF'.codeUnits);
      wav.setRange(8, 12, 'WAVE'.codeUnits);
      var statusAttempts = 0;
      var createAttempts = 0;
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          if (request.url.path == '/api/youtube/playlist') {
            return http.Response(
              jsonEncode({
                'playlist': {'id': 'PL_demo', 'title': 'Nuestra playlist'},
                'items': [
                  {
                    'url': 'https://www.youtube.com/watch?v=abcdefghijk',
                    'title': 'Mi tema',
                  },
                ],
              }),
              200,
            );
          }
          if (request.url.path == '/api/status') {
            statusAttempts++;
            return statusAttempts == 1
                ? http.Response(
                    jsonEncode({
                      'error': 'La conversión ya no está disponible.',
                    }),
                    404,
                  )
                : http.Response(jsonEncode({'status': 'completed'}), 200);
          }
          if (request.url.path == '/api/convert') {
            createAttempts++;
            return http.Response(
              jsonEncode({'jobId': 'job-$createAttempts'}),
              200,
            );
          }
          if (request.url.path == '/api/download/') {
            return http.Response.bytes(wav, 200);
          }
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('youtube-rescue-test'),
        wait: (_) async {},
      );

      final audios = await importer.importPlaylist(
        'https://www.youtube.com/playlist?list=PL_demo',
      );

      expect(
        createAttempts,
        2,
        reason:
            'Primer /api/convert crea `job-1`; el 404 lo rescata creando `job-2` en vez de propagar el error.',
      );
      expect(audios, hasLength(1));
      await importer.cleanup(audios);
    },
  );

  test(
    'un 404 persistente tras el rescate SÍ propaga el error (no bucle infinito)',
    () async {
      SharedPreferences.setMockInitialValues({});
      var createAttempts = 0;
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          if (request.url.path == '/api/youtube/playlist') {
            return http.Response(
              jsonEncode({
                'playlist': {'id': 'PL_demo', 'title': 'Nuestra playlist'},
                'items': [
                  {
                    'url': 'https://www.youtube.com/watch?v=abcdefghijk',
                    'title': 'Mi tema',
                  },
                ],
              }),
              200,
            );
          }
          if (request.url.path == '/api/status') {
            return http.Response(
              jsonEncode({'error': 'La conversión ya no está disponible.'}),
              404,
            );
          }
          if (request.url.path == '/api/convert') {
            createAttempts++;
            return http.Response(
              jsonEncode({'jobId': 'job-$createAttempts'}),
              200,
            );
          }
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () =>
            Directory.systemTemp.createTemp('youtube-rescue-fail-test'),
        wait: (_) async {},
      );

      await expectLater(
        importer.importPlaylist(
          'https://www.youtube.com/playlist?list=PL_demo',
        ),
        throwsA(
          isA<AppException>().having(
            (error) => error.message,
            'message',
            'La conversión ya no está disponible. Inicia de nuevo para crear otro trabajo.',
          ),
        ),
      );
      expect(
        createAttempts,
        2,
        reason: 'Un único reintento: no debe seguir creando jobs tras el segundo 404.',
      );
    },
  );

  test(
    'en un lote, una pista que el conversor rechaza no tira las demás',
    () async {
      final wav = List<int>.filled(64, 0);
      wav.setRange(0, 4, 'RIFF'.codeUnits);
      wav.setRange(8, 12, 'WAVE'.codeUnits);
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          if (request.url.path == '/api/convert') {
            // La segunda pista la rechaza siempre el conversor (503, reintentable).
            if (request.body.contains('bbbbbbbbbbb')) {
              return http.Response(jsonEncode({'error': 'saturado'}), 503);
            }
            return http.Response(jsonEncode({'jobId': 'job-ok'}), 200);
          }
          if (request.url.path == '/api/status') {
            return http.Response(jsonEncode({'status': 'completed'}), 200);
          }
          if (request.url.path == '/api/download/') {
            return http.Response.bytes(wav, 200);
          }
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('youtube-batch-test'),
        wait: (_) async {},
      );

      final audios = await importer.importTracks(const [
        YoutubeTrack(url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Buena'),
        YoutubeTrack(url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'Rechazada'),
      ]);

      expect(audios, hasLength(1), reason: 'la buena se descarga; la rechazada se omite sin tirar el lote');
      expect(audios.first.track.title, 'Buena');
      await importer.cleanup(audios);
    },
  );

  test(
    'una descarga truncada (menos bytes de los anunciados) se reintenta y acaba bien',
    () async {
      List<int> wav(int n) {
        final b = List<int>.filled(n, 0);
        b.setRange(0, 4, 'RIFF'.codeUnits);
        b.setRange(8, 12, 'WAVE'.codeUnits);
        return b;
      }

      var dl = 0;
      final client = MockClient.streaming((request, _) async {
        http.StreamedResponse js(Object body, int code) =>
            http.StreamedResponse(
              Stream.value(utf8.encode(jsonEncode(body))),
              code,
              headers: {'content-type': 'application/json'},
            );
        final p = request.url.path;
        if (p == '/api/convert') return js({'jobId': 'job-1'}, 200);
        if (p == '/api/status') return js({'status': 'completed'}, 200);
        if (p == '/api/download/') {
          dl++;
          // La 1ª vez llega menos de lo anunciado (truncado); la 2ª, completo.
          final body = dl == 1 ? wav(64) : wav(200);
          return http.StreamedResponse(
            Stream.value(body),
            200,
            contentLength: 200,
            headers: {'content-type': 'audio/wav'},
          );
        }
        fail('Ruta inesperada: ${request.url}');
      });
      final importer = YoutubeImporter(
        client: client,
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('yt-trunc-test'),
        wait: (_) async {},
      );

      final audios = await importer.importTracks(const [
        YoutubeTrack(
          url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
          title: 'Una',
        ),
      ]);

      expect(dl, 2, reason: 'la primera descarga truncada se reintenta');
      expect(audios, hasLength(1));
      await importer.cleanup(audios);
    },
  );

  test(
    'un 429 con mensaje de «daily conversion limit» ya no corta la tanda: se reintenta como cualquier 429',
    () async {
      // ADR-0044: yttowav NO tiene un tope diario de verdad; su mensaje «daily conversion limit» era un rechazo
      // temporal y lo tratábamos como un corte definitivo, dejando sin importar lo que faltara. Ahora se reintenta.
      var dailyLimitAvisos = 0;
      var convertCalls = 0;
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          if (request.url.path == '/api/convert') {
            convertCalls++;
            return http.Response(
              jsonEncode({'error': "You've reached the daily conversion limit (40 per day). Please come back tomorrow!"}),
              429,
            );
          }
          fail('No debería llegar a descargar porque la conversión siempre devuelve 429');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('youtube-daily-test'),
        wait: (_) async {},
      );

      final audios = await importer.importTracks(
        const [
          YoutubeTrack(url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Una'),
          YoutubeTrack(url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'Dos'),
        ],
        onDailyLimit: () => dailyLimitAvisos++,
      );

      expect(audios, isEmpty, reason: 'si el conversor sigue devolviendo 429 para todas, no se importa ninguna');
      expect(dailyLimitAvisos, 0, reason: 'ya no se avisa de un tope diario falso');
      expect(convertCalls, greaterThanOrEqualTo(kYoutubeConvertCreateAttempts), reason: 'se reintenta varias veces por pista');
    },
  );

  // WAV válido con un `fmt ` real (byteRate configurable) y un `data` del tamaño pedido, para que _wavDurationS calcule la
  // duración = dataBytes / byteRate. Con byteRate = 100, la duración en segundos = dataBytes / 100.
  List<int> wavOf({required int byteRate, required int dataBytes}) {
    final total = 44 + dataBytes;
    final b = List<int>.filled(total, 0);
    void str(int off, String s) => b.setRange(off, off + s.length, s.codeUnits);
    void le32(int off, int v) {
      b[off] = v & 0xff;
      b[off + 1] = (v >> 8) & 0xff;
      b[off + 2] = (v >> 16) & 0xff;
      b[off + 3] = (v >> 24) & 0xff;
    }
    void le16(int off, int v) {
      b[off] = v & 0xff;
      b[off + 1] = (v >> 8) & 0xff;
    }
    str(0, 'RIFF');
    le32(4, total - 8);
    str(8, 'WAVE');
    str(12, 'fmt ');
    le32(16, 16);
    le16(20, 1); // PCM
    le16(22, 2); // canales
    le32(24, 48000); // sampleRate
    le32(28, byteRate);
    le16(32, 4);
    le16(34, 16);
    str(36, 'data');
    le32(40, dataBytes);
    return b;
  }

  test(
    'una descarga truncada salta al siguiente candidato y entrega la versión íntegra',
    () async {
      final truncated = wavOf(byteRate: 100, dataBytes: 1000); // 10 s
      final full = wavOf(byteRate: 100, dataBytes: 18000); // 180 s
      final downloaded = <String?>[];
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          final p = request.url.path;
          if (p == '/api/convert') {
            final job = request.body.contains('bbbbbbbbbbb') ? 'job-B' : 'job-A';
            return http.Response(jsonEncode({'jobId': job}), 200);
          }
          if (p == '/api/status') {
            return http.Response(jsonEncode({'status': 'completed'}), 200);
          }
          if (p == '/api/download/') {
            final job = request.url.queryParameters['jobId'];
            downloaded.add(job);
            return http.Response.bytes(job == 'job-B' ? full : truncated, 200);
          }
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('yt-fallback-test'),
        wait: (_) async {},
      );

      final audios = await importer.importTracks(const [
        YoutubeTrack(
          url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
          title: 'Una',
          expectedDurationS: 180,
          alternatives: ['https://www.youtube.com/watch?v=bbbbbbbbbbb'],
        ),
      ]);

      expect(downloaded, ['job-A', 'job-B'],
          reason: 'el truncado (A) se descarta y se prueba el alternativo (B)');
      expect(audios, hasLength(1));
      expect(await File(audios.single.path).length(), full.length,
          reason: 'se entrega la versión íntegra, no la truncada');
      await importer.cleanup(audios);
    },
  );

  test(
    'una descarga truncada sin alternativas falla (no entrega un audio inservible)',
    () async {
      final truncated = wavOf(byteRate: 100, dataBytes: 1000); // 10 s de 180 esperados
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          final p = request.url.path;
          if (p == '/api/convert') return http.Response(jsonEncode({'jobId': 'job-A'}), 200);
          if (p == '/api/status') return http.Response(jsonEncode({'status': 'completed'}), 200);
          if (p == '/api/download/') return http.Response.bytes(truncated, 200);
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('yt-trunc-fail-test'),
        wait: (_) async {},
      );

      await expectLater(
        importer.importTracks(const [
          YoutubeTrack(
            url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
            title: 'Una',
            expectedDurationS: 180,
          ),
        ]),
        throwsA(isA<YoutubeTruncatedException>().having(
          (e) => e.message,
          'message',
          allOf(contains('incompleta'), contains('180 s')),
        )),
      );
    },
  );

  test(
    'sin duración esperada, una descarga por debajo de 90 s se rechaza (suelo absoluto)',
    () async {
      final short = wavOf(byteRate: 100, dataBytes: 8000); // 80 s, sin referencia de Spotify
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          final p = request.url.path;
          if (p == '/api/convert') return http.Response(jsonEncode({'jobId': 'job-A'}), 200);
          if (p == '/api/status') return http.Response(jsonEncode({'status': 'completed'}), 200);
          if (p == '/api/download/') return http.Response.bytes(short, 200);
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('yt-floor-test'),
        wait: (_) async {},
      );

      await expectLater(
        importer.importTracks(const [
          YoutubeTrack(url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Una'),
        ]),
        throwsA(isA<YoutubeTruncatedException>().having((e) => e.message, 'message', contains('demasiado corta'))),
      );
    },
  );

  test(
    'una canción genuinamente corta (<90 s según Spotify) sí se acepta',
    () async {
      final short = wavOf(byteRate: 100, dataBytes: 4000); // 40 s, y Spotify dice 40 s
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          final p = request.url.path;
          if (p == '/api/convert') return http.Response(jsonEncode({'jobId': 'job-A'}), 200);
          if (p == '/api/status') return http.Response(jsonEncode({'status': 'completed'}), 200);
          if (p == '/api/download/') return http.Response.bytes(short, 200);
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('yt-shortok-test'),
        wait: (_) async {},
      );

      final audios = await importer.importTracks(const [
        YoutubeTrack(
          url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
          title: 'Interludio',
          expectedDurationS: 40,
        ),
      ]);
      expect(audios, hasLength(1), reason: 'un tema de 40 s confirmado por Spotify no es un truncado');
      await importer.cleanup(audios);
    },
  );

  test(
    'no rechaza una canción íntegra aunque difiera unos segundos de la esperada',
    () async {
      final almost = wavOf(byteRate: 100, dataBytes: 17500); // 175 s de 180 esperados
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          final p = request.url.path;
          if (p == '/api/convert') return http.Response(jsonEncode({'jobId': 'job-A'}), 200);
          if (p == '/api/status') return http.Response(jsonEncode({'status': 'completed'}), 200);
          if (p == '/api/download/') return http.Response.bytes(almost, 200);
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('yt-ok-test'),
        wait: (_) async {},
      );

      final audios = await importer.importTracks(const [
        YoutubeTrack(
          url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
          title: 'Una',
          expectedDurationS: 180,
        ),
      ]);

      expect(audios, hasLength(1), reason: '175 s de 180 está dentro del margen, no es truncado');
      await importer.cleanup(audios);
    },
  );

  test(
    'acepta un jobId prefijado por el pool de upstreams del Worker («0#…», «1#…»)',
    () async {
      // Regresión 2026-12-22: cuando env.CONVERT_UPSTREAMS tiene >1 upstream (ADR-0054 pool con failover),
      // el Worker prefija el jobId como `<índice>#<id-del-upstream>` (`encodeConverterJobId` en
      // `frontend/web/server/youtube-common.js`). La APK rechazaba ese formato con «El conversor no devolvió
      // un trabajo válido» porque su regex de jobId no incluía `#`.
      final wav = List<int>.filled(64, 0);
      wav.setRange(0, 4, 'RIFF'.codeUnits);
      wav.setRange(8, 12, 'WAVE'.codeUnits);
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          final path = request.url.path;
          if (path == '/api/convert') {
            // Simulamos lo que devuelve el Worker con pool >1: jobId prefijado.
            return http.Response(jsonEncode({'jobId': '0#job-worker-1'}), 200);
          }
          if (path == '/api/status') {
            // El polling vuelve a mandar ese mismo jobId; el server lo acepta tal cual.
            expect(
              request.url.queryParameters['jobId'],
              '0#job-worker-1',
              reason: 'la APK debe mandar el jobId prefijado tal cual',
            );
            return http.Response(jsonEncode({'status': 'completed'}), 200);
          }
          if (path == '/api/download/') {
            return http.Response.bytes(wav, 200);
          }
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://example.test/'),
        converterBase: Uri.parse('https://example.test/'),
        tempDir: () => Directory.systemTemp.createTemp('jobid-pool-'),
      );

      final audios = await importer.importTracks(const [
        YoutubeTrack(
          url: 'https://www.youtube.com/watch?v=abcdefghijk',
          title: 'Con pool',
        ),
      ]);
      expect(audios, hasLength(1));
      await importer.cleanup(audios);
    },
  );

  test(
    'tras bot-check en yttowav el fallback llama al Worker en /api/youtube/{convert,status,download} (no /api/youtube/api/…)',
    () async {
      // Regresión 1.4.59 → 1.4.60 (bug reportado por user 2026-12-22, captura «una noche en medellin letra»):
      // el fallback `_opEndpoint` resolvía mal cuando la base es `${kLibraryBase}api/youtube/`. Al hacer
      // `base.resolve('api/convert')` daba `.../api/youtube/api/convert` → el Worker caía a `forwardYoutube`
      // y devolvía 502 «El servicio de YouTube no responde ahora mismo». El test asegura que, tras un
      // bot-check en yttowav, el segundo intento aterriza en las rutas canónicas del Worker.
      final wav = List<int>.filled(64, 0);
      wav.setRange(0, 4, 'RIFF'.codeUnits);
      wav.setRange(8, 12, 'WAVE'.codeUnits);
      final yttowavHits = <String>[];
      final workerHits = <String>[];
      final importer = YoutubeImporter(
        client: MockClient((request) async {
          final host = request.url.host;
          final path = request.url.path;
          if (host == 'yttowav.test' && path == '/api/convert') {
            yttowavHits.add(path);
            return http.Response(
              jsonEncode({
                'error':
                    'Sign in to confirm you’re not a bot. YouTube pide bot-check.',
              }),
              403,
            );
          }
          if (host == 'reminiscencia.test') {
            workerHits.add(path);
            if (path == '/api/youtube/convert') {
              return http.Response(jsonEncode({'jobId': 'job-w1'}), 200);
            }
            if (path == '/api/youtube/status') {
              return http.Response(jsonEncode({'status': 'completed'}), 200);
            }
            if (path == '/api/youtube/download') {
              return http.Response.bytes(wav, 200);
            }
          }
          fail('Ruta inesperada: ${request.url}');
        }),
        base: Uri.parse('https://reminiscencia.test/'),
        converterBase: Uri.parse('https://yttowav.test/'),
        fallbackConverterBase: Uri.parse(
          'https://reminiscencia.test/api/youtube/',
        ),
        tempDir: () => Directory.systemTemp.createTemp('fallback-opendpoint-'),
      );

      final audios = await importer.importTracks(const [
        YoutubeTrack(
          url: 'https://www.youtube.com/watch?v=abcdefghijk',
          title: 'Una Noche En Medellín',
        ),
      ]);

      expect(audios, hasLength(1));
      // yttowav fue probado primero y rechazó con bot-check.
      expect(yttowavHits, isNotEmpty, reason: 'yttowav debe intentarse antes');
      // Y el fallback usó las rutas del Worker correctas (NO `/api/youtube/api/convert`).
      expect(
        workerHits,
        containsAll(const [
          '/api/youtube/convert',
          '/api/youtube/status',
          '/api/youtube/download',
        ]),
      );
      for (final hit in workerHits) {
        expect(
          hit,
          isNot(contains('/api/youtube/api/')),
          reason:
              'el fallback nunca debe duplicar el prefijo api/ sobre /api/youtube/',
        );
      }
      await importer.cleanup(audios);
    },
  );
}
