import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/app_error.dart';
import 'package:reminiscencia/youtube_direct.dart';
import 'package:reminiscencia/youtube_importer.dart';

import 'support/fake_youtube.dart';

const String _video = 'abcdefghijk';

/// Otra identidad, como la publicaría la web.
const Map<String, Object?> _other = {
  'number': 7,
  'client': {'clientName': 'OTRO', 'clientVersion': '9.9', 'userAgent': 'otro/9.9'},
  'player': {'params': 'abc'},
};

void main() {
  late Directory dir;
  late FakeYoutube youtube;
  late List<Duration> waits;
  setUp(() {
    dir = Directory.systemTemp.createTempSync('youtube-directo');
    youtube = FakeYoutube();
    waits = [];
  });
  tearDown(() => dir.deleteSync(recursive: true));

  File file(String extension) => File('${dir.path}/cancion.$extension');
  Matcher refused(String reason, {required bool lasting}) =>
      isA<YoutubeRefused>().having((error) => error.message, 'motivo', contains(reason)).having((error) => error.lasting, 'es cosa del vídeo', lasting);

  test('baja el audio entero, a trozos y en orden', () async {
    final received = <int>[];
    final (:audio, file: saved) = await youtube.direct(waits: waits).download(_video, file: file, onBytes: (audio, _, bytes) => received.add(bytes));
    expect(saved.path, endsWith('cancion.webm'));
    expect(saved.readAsBytesSync(), youtube.audio);
    expect(audio.duration, const Duration(seconds: 200));
    expect(youtube.asked.take(4), ['visitante 1', 'vídeo abcdefghijk 1', 'audio 0-524287 1', 'audio 524288-1048575 1']);
    expect(youtube.asked.last, 'audio 3145728-3199999 1');
    expect(received.last, youtube.audio.length);
    expect(received, [...received]..sort());
    expect(waits, isEmpty);
  });

  test('se presenta con su identidad, con el mismo visitante en la cabecera y en el cuerpo, y pide los motivos en español', () async {
    await youtube.direct().download(_video, file: file);
    final client = (youtube.body['context']! as Map)['client'] as Map;
    expect(client, {...kYoutubeIdentity.client, 'hl': 'es', 'gl': 'ES', 'visitorData': 'visitante-1'});
    expect(youtube.headers, containsPair('X-Goog-Visitor-Id', 'visitante-1'));
    expect(youtube.headers, containsPair('X-YouTube-Client-Name', '101'));
    expect(youtube.headers, containsPair('X-YouTube-Client-Version', '1.02'));
    expect(youtube.headers, containsPair('User-Agent', client['userAgent']));
  });

  test('sigue siendo el mismo visitante en las demás canciones', () async {
    final direct = youtube.direct();
    await direct.download(_video, file: file);
    await direct.download('zzzzzzzzzzz', file: file);
    expect(youtube.asked.where((what) => !what.startsWith('audio')), ['visitante 1', 'vídeo abcdefghijk 1', 'vídeo zzzzzzzzzzz 1']);
  });

  group('elige', () {
    Map<String, Object?> format(String name, {String type = 'audio/webm; codecs="opus"', int bitrate = 1, String? track, bool usual = false, bool drc = false, String? bytes = '1000'}) => {
      'mimeType': type,
      'url': 'https://audio.test/$name',
      'contentLength': ?bytes,
      'approxDurationMs': '200000',
      'bitrate': bitrate,
      if (track != null) 'audioTrack': {'displayName': track, 'audioIsDefault': usual},
      if (drc) 'isDrc': true,
    };
    String? best(List<Object?> formats) => YoutubeAudio.best({
      'streamingData': {'adaptiveFormats': formats},
    })?.uri.pathSegments.last;

    test('Opus, y el de más calidad', () {
      expect(
        best([
          format('aac', type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 9),
          format('opus-flojo', bitrate: 2),
          format('opus', bitrate: 3),
          format('video', type: 'video/webm; codecs="vp9"', bitrate: 99),
        ]),
        'opus',
      );
    });

    test('AAC si no hay otra cosa', () {
      final audio = YoutubeAudio.best({
        'streamingData': {
          'adaptiveFormats': [format('aac', type: 'audio/mp4; codecs="mp4a.40.2"')],
        },
      })!;
      expect((audio.type, audio.extension), ('audio/mp4', 'm4a'));
    });

    test('la versión original, aunque YouTube ponga por defecto la doblada', () {
      expect(
        best([
          format('doblada', track: 'Español', usual: true, bitrate: 9),
          format('original', track: 'Inglés (original)', bitrate: 2),
          format('otra', track: 'Francés', bitrate: 9),
        ]),
        'original',
      );
      expect(best([format('otra', track: 'Francés', bitrate: 9), format('la-de-siempre', track: 'Inglés', usual: true)]), 'la-de-siempre');
    });

    test('la que no tiene el volumen igualado', () {
      expect(best([format('igualada', bitrate: 9, drc: true), format('normal', bitrate: 2)]), 'normal');
    });

    test('la misma que ya se estaba bajando, aunque ahora haya otra mejor', () {
      final formats = {
        'streamingData': {
          'adaptiveFormats': [format('nueva', bitrate: 9, bytes: '2000'), format('la-de-antes', bitrate: 2)],
        },
      };
      final before = YoutubeAudio(uri: Uri.parse('https://audio.test/caducada'), type: 'audio/webm', bytes: 1000, duration: Duration.zero);
      expect(YoutubeAudio.best(formats)!.uri.path, '/nueva');
      expect(YoutubeAudio.best(formats, like: before)!.uri.path, '/la-de-antes');
      expect(YoutubeAudio.best(const {'streamingData': {'adaptiveFormats': []}}, like: before), isNull);
    });

    test('ninguna que no se pueda bajar entera', () {
      expect(best([format('directo', bytes: null)]), isNull);
      expect(best([{...format('cifrada'), 'url': null, 'signatureCipher': 's=…'}, 'nada', null]), isNull);
      expect(YoutubeAudio.best(const {}), isNull);
    });
  });

  group('a algunos visitantes YouTube solo les da el primer minuto:', () {
    Iterable<String> visitors() => youtube.asked.where((what) => what.startsWith('visitante'));

    test('cambia hasta dar con uno de los buenos, sigue por donde iba y se lo queda', () async {
      youtube.onlyFirstMinute = (visitor) => visitor < 4;
      final direct = youtube.direct(waits: waits);
      await direct.download(_video, file: file);
      expect(file('webm').readAsBytesSync(), youtube.audio);
      expect(youtube.asked.take(12), [
        'visitante 1', 'vídeo abcdefghijk 1', 'audio 0-524287 1', 'audio 524288-1048575 1',
        'visitante 2', 'vídeo abcdefghijk 2', 'audio 524288-1048575 2',
        'visitante 3', 'vídeo abcdefghijk 3', 'audio 524288-1048575 3',
        'identidad de la web',
        'visitante 4',
      ]);
      expect(waits, isEmpty, reason: 'la canción ya está sonando');

      await direct.download('zzzzzzzzzzz', file: file);
      expect(visitors(), hasLength(4));
    });

    test('varias canciones a la vez lo cambian una sola vez', () async {
      youtube.onlyFirstMinute = (visitor) => visitor == 1;
      final direct = youtube.direct();
      await Future.wait([
        for (final video in ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'])
          direct.download(video, file: (extension) => File('${dir.path}/$video.$extension')),
      ]);
      expect([for (final saved in dir.listSync()) (saved as File).lengthSync()], List.filled(3, youtube.audio.length));
      expect(visitors(), hasLength(2));
    });

    test('si no da con ninguno, lo dice; con la siguiente canción ya no insiste tanto, hasta que dé con uno', () async {
      final direct = youtube.direct();
      Future<void> refuses(int times) async {
        youtube.asked.clear();
        await expectLater(direct.download(_video, file: file), throwsA(refused('ahora mismo', lasting: false)));
        expect(visitors(), hasLength(times));
      }

      youtube.onlyFirstMinute = (_) => true;
      await refuses(10);
      await refuses(4);
      youtube.onlyFirstMinute = (_) => false;
      await direct.download(_video, file: file);
      expect(file('webm').readAsBytesSync(), youtube.audio);
      youtube.onlyFirstMinute = (_) => true;
      await refuses(9); // y el que ya tenía
    });
  });

  group('si YouTube no quiere', () {
    test('y la toma por un bot o ya ha pedido demasiado, se presenta como otro visitante', () async {
      for (final answer in [FakeYoutube.bot, FakeYoutube.refusal('Este contenido no está disponible. Inténtalo más tarde.', status: 'UNPLAYABLE')]) {
        final youtube = FakeYoutube()..onVideo = (n) => n == 1 ? answer : null;
        await youtube.direct(waits: waits).download(_video, file: file);
        expect(youtube.asked.take(4), ['visitante 1', 'vídeo abcdefghijk 1', 'visitante 2', 'vídeo abcdefghijk 2']);
        expect(file('webm').readAsBytesSync(), youtube.audio);
        expect(waits, isEmpty);
      }
    });

    test('dar el audio de una dirección, pide otra', () async {
      youtube.onChunk = (n) => n == 1 ? 403 : null;
      await youtube.direct().download(_video, file: file);
      expect(youtube.asked.take(6), ['visitante 1', 'vídeo abcdefghijk 1', 'audio 0-524287 1', 'visitante 2', 'vídeo abcdefghijk 2', 'audio 0-524287 2']);
      expect(file('webm').readAsBytesSync(), youtube.audio);
    });

    test('ni el principio, la siguiente vez vale otro fichero', () async {
      youtube
        ..onChunk = ((n) => n == 1 ? 403 : null)
        ..onVideo = (n) => youtube.video(n, type: n == 1 ? 'audio/webm; codecs="opus"' : 'audio/mp4; codecs="mp4a.40.2"');
      final (:audio, file: saved) = await youtube.direct().download(_video, file: file);
      expect((audio.type, saved.path), ('audio/mp4', file('m4a').path));
      expect(saved.readAsBytesSync(), youtube.audio);
    });

    test('seguir a mitad de canción (el teléfono ha cambiado de red), sigue por donde iba con otra dirección, las veces que haga falta', () async {
      youtube.onChunk = (n) => const {3, 5, 7}.contains(n) ? 403 : null;
      await youtube.direct().download(_video, file: file);
      expect(file('webm').readAsBytesSync(), youtube.audio);
      expect(youtube.asked.where((what) => what.startsWith('audio')).toList().sublist(2, 4), ['audio 1048576-1572863 1', 'audio 1048576-1572863 2']);
      expect(youtube.asked, contains('vídeo abcdefghijk 4'));
    });

    test('seguir y lo que ofrece ya no es el mismo fichero, no los mezcla', () async {
      youtube
        ..onChunk = ((n) => n == 3 ? 403 : null)
        ..onVideo = (n) => n == 1 ? null : youtube.video(n, bytes: 12345);
      await expectLater(youtube.direct().download(_video, file: file), throwsA(refused('ahora mismo', lasting: false)));
    });

    test('y es por el vídeo, cuenta el motivo y no insiste', () async {
      for (final (answer, reason) in [
        (FakeYoutube.refusal('Este vídeo es privado.', status: 'ERROR'), 'YouTube no deja bajar este vídeo: Este vídeo es privado.'),
        (FakeYoutube.refusal('Inicia sesión para confirmar tu edad'), 'YouTube no deja bajar este vídeo: Inicia sesión para confirmar tu edad.'),
        (FakeYoutube.refusal('', status: 'UNPLAYABLE'), 'YouTube no deja bajar este vídeo.'),
        ({'playabilityStatus': {'status': 'OK'}, 'videoDetails': {'isLive': true}}, 'directo'),
        (youtube.video(1, bytes: YoutubeDirect.maxBytes + 1), 'demasiado largo'),
      ]) {
        youtube
          ..asked.clear()
          ..onVideo = (_) => answer;
        await expectLater(youtube.direct(waits: waits).download(_video, file: file), throwsA(refused(reason, lasting: true)));
        expect(youtube.asked, hasLength(2));
      }
      expect(waits, isEmpty);
      expect(dir.listSync(), isEmpty);
    });

    test('ni con otro visitante ni con otra identidad, lo dice', () async {
      for (final answer in <Object>[FakeYoutube.bot, 429, 400, const {'nada': 1}, const {'playabilityStatus': {'status': 'OK'}}]) {
        youtube
          ..asked.clear()
          ..onVideo = (_) => answer;
        await expectLater(youtube.direct().download(_video, file: file), throwsA(refused('ahora mismo', lasting: false)));
        expect(youtube.asked.where((what) => what.startsWith('vídeo')), hasLength(YoutubeDirect.maxVisitors), reason: '$answer');
        expect(youtube.asked.where((what) => what.startsWith('identidad')), hasLength(1));
      }
    });

    test('deja dicho qué ha contestado, para el registro', () async {
      Future<String> answer() => youtube.direct().download(_video, file: file).then((_) => '', onError: (Object error) => (error as YoutubeRefused).answer);
      youtube.onVideo = (_) => FakeYoutube.bot;
      expect(await answer(), 'Inicia sesión para confirmar que no eres un bot');
      youtube.onVideo = (_) => 429;
      expect(await answer(), 'respondió 429 a /youtubei/v1/player');
      youtube
        ..onVideo = null
        ..onChunk = (_) => 403;
      expect(await answer(), 'respondió 403 a /videoplayback');
    });
  });

  group('si la identidad de la app deja de servir', () {
    Object? onlyOther(int n) => (youtube.body['context']! as Map)['client']['clientName'] == 'OTRO' ? null : FakeYoutube.bot;

    test('usa la que publica la web, y se queda con ella', () async {
      youtube
        ..identity = _other
        ..onVideo = onlyOther;
      final direct = youtube.direct();
      await direct.download(_video, file: file);
      expect(file('webm').readAsBytesSync(), youtube.audio);
      expect(youtube.headers, containsPair('X-YouTube-Client-Name', '7'));
      expect(youtube.headers, containsPair('User-Agent', 'otro/9.9'));
      expect(youtube.body['params'], 'abc');

      youtube.asked.clear();
      await direct.download('zzzzzzzzzzz', file: file);
      expect(youtube.asked.first, 'vídeo zzzzzzzzzzz 4', reason: 'a la primera');
    });

    test('varias canciones a la vez se pasan a la otra', () async {
      youtube
        ..identity = _other
        ..onVideo = onlyOther;
      final direct = youtube.direct();
      await Future.wait([
        for (final video in ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'])
          direct.download(video, file: (extension) => File('${dir.path}/$video.$extension')),
      ]);
      expect([for (final saved in dir.listSync()) (saved as File).lengthSync()], everyElement(youtube.audio.length));
      expect(dir.listSync(), hasLength(3));
    });

    test('y la de la web tampoco, la próxima vez empieza otra vez por la suya', () async {
      youtube
        ..identity = _other
        ..onVideo = (_) => FakeYoutube.bot;
      final direct = youtube.direct();
      await expectLater(direct.download(_video, file: file), throwsA(refused('ahora mismo', lasting: false)));
      youtube.onVideo = null;
      await direct.download(_video, file: file);
      expect(youtube.headers, containsPair('X-YouTube-Client-Name', '101'));
    });

    test('la de la web puede no estar o no entenderse', () async {
      for (final identity in <Object?>[null, 'nada', const {'client': 1}, const {'number': 7, 'client': {'clientName': 'X'}}, {..._other, 'player': 3}]) {
        expect(YoutubeIdentity.parse(identity), isNull);
        youtube
          ..identity = identity
          ..onVideo = (_) => FakeYoutube.bot;
        await expectLater(youtube.direct().download(_video, file: file), throwsA(isA<YoutubeRefused>()));
      }
    });

    test('la que hay publicada ahora la entiende', () {
      final text = File('../frontend/web/youtube-app.json').readAsStringSync();
      expect(YoutubeIdentity.parse(jsonDecode(text)), isNotNull);
    });
  });

  group('si falla la conexión', () {
    test('a mitad de un trozo, pide solo lo que falta', () async {
      youtube.onChunk = (n) => n == 2 || n == 3 ? FakeYoutube.cut : null;
      await youtube.direct(waits: waits).download(_video, file: file);
      expect(file('webm').readAsBytesSync(), youtube.audio);
      expect(waits, const [Duration(seconds: 1), Duration(seconds: 1)], reason: 'algo ha llegado entre medias');
      expect(youtube.asked.where((what) => !what.startsWith('audio')), hasLength(2), reason: 'la dirección sigue valiendo');
    });

    test('un rato con la canción a medias, insiste un minuto; con la dirección caducada, también', () async {
      youtube
        ..onChunk = ((n) => n == 2 ? 403 : null)
        ..onVideo = (n) => n > 1 && n < 8 ? 503 : null;
      await youtube.direct(waits: waits, clock: () => DateTime(2027).add(Duration(minutes: waits.length))).download(_video, file: file);
      expect(file('webm').readAsBytesSync(), youtube.audio);
      expect([for (final wait in waits) wait.inSeconds], [1, 2, 4, 8, 15, 30]);
      expect(youtube.asked.last, 'audio 3145728-3199999 8', reason: 'la que ya no servía no se vuelve a usar');
    });

    test('nada más empezar, lo intenta tres veces y lo dice', () async {
      youtube.onChunk = (n) => n < 3 ? 503 : null;
      await youtube.direct(waits: waits).download(_video, file: file);
      expect(file('webm').readAsBytesSync(), youtube.audio);
      expect([for (final wait in waits) wait.inSeconds], [1, 2]);

      var calls = 0;
      final offline = YoutubeDirect(
        client: MockClient((_) async {
          calls++;
          throw const SocketException('sin red');
        }),
        published: FakeYoutube.published,
        wait: (_) async {},
      );
      await expectLater(
        offline.download(_video, file: file),
        throwsA(isA<AppException>().having((error) => error.message, 'motivo', 'No hay conexión con YouTube.')),
      );
      expect(calls, 3);
      // No se queda con ese fallo para siempre: con conexión vuelve a pedir un visitante.
      await expectLater(offline.download(_video, file: file), throwsA(isA<AppException>()));
      expect(calls, 6);
    });
  });

  test('al cancelar lo deja en el acto', () async {
    final cancellation = YoutubeImportCancellation();
    final asked = Completer<void>();
    final youtube = FakeYoutube();
    final direct = YoutubeDirect(
      published: FakeYoutube.published,
      client: MockClient.streaming((request, body) async {
        if (request.url.host != 'audio.test') {
          return youtube.client.send(http.Request(request.method, request.url)
            ..headers.addAll(request.headers)
            ..bodyBytes = await body.toBytes());
        }
        asked.complete();
        await (request as http.AbortableRequest).abortTrigger;
        throw http.RequestAbortedException(request.url);
      }),
    );
    final download = expectLater(
      direct.download(_video, file: file, cancellation: cancellation),
      throwsA(isA<AppException>().having((error) => error.message, 'motivo', contains('detuvo'))),
    );
    await asked.future;
    cancellation.cancel();
    await download;
  });

  test('al cancelar mientras espera al visitante, también; los demás lo siguen esperando', () async {
    final cancellation = YoutubeImportCancellation();
    final asked = Completer<void>();
    final answer = Completer<void>();
    final direct = YoutubeDirect(
      published: FakeYoutube.published,
      client: MockClient.streaming((request, body) async {
        if (request.url.path.endsWith('visitor_id')) {
          asked.complete();
          await answer.future;
        }
        return youtube.client.send(http.Request(request.method, request.url)
          ..headers.addAll(request.headers)
          ..bodyBytes = await body.toBytes());
      }),
    );
    final cancelled = expectLater(
      direct.download(_video, file: file, cancellation: cancellation),
      throwsA(isA<AppException>().having((error) => error.message, 'motivo', contains('detuvo'))),
    );
    final other = direct.download('zzzzzzzzzzz', file: file);
    await asked.future;
    cancellation.cancel();
    await cancelled;
    answer.complete();
    await other;
    expect(file('webm').readAsBytesSync(), youtube.audio);
    expect(youtube.asked.take(2), ['visitante 1', 'vídeo zzzzzzzzzzz 1']);
  });

  test('una lista larga va a un ritmo tranquilo; las primeras salen enseguida', () async {
    var now = DateTime(2027);
    final direct = YoutubeDirect(
      client: youtube.client,
      published: FakeYoutube.published,
      clock: () => now,
      wait: (duration) async {
        waits.add(duration);
        now = now.add(duration);
      },
    );
    for (var i = 0; i < 9; i++) {
      await direct.download(_video, file: file);
    }
    expect(waits, List.filled(3, const Duration(seconds: 3)));
    waits.clear();
    now = now.add(const Duration(minutes: 1));
    await direct.download(_video, file: file);
    expect(waits, isEmpty);
  });
}
