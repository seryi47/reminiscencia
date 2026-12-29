import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/app_error.dart';
import 'package:reminiscencia/services.dart';
import 'package:reminiscencia/shared_upload.dart';
import 'package:reminiscencia/ui/youtube_results.dart';
import 'package:reminiscencia/upload_tracker.dart';
import 'package:reminiscencia/youtube_foreground.dart' as fg;
import 'package:reminiscencia/youtube_importer.dart';
import 'package:reminiscencia/youtube_imports_store.dart';
import 'package:reminiscencia/youtube_stream.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fake_worker.dart';
import 'support/fakes.dart';

const _video = YoutubeSearchResult(
  id: 'abcdefghijk',
  url: 'https://www.youtube.com/watch?v=abcdefghijk',
  title: 'Nuestra canción',
  artist: 'La Raíz',
  durationS: 200,
);
const _track = 'yt-abcdefghijk';

const _other = YoutubeSearchResult(
  id: 'zzzzzzzzzzz',
  url: 'https://www.youtube.com/watch?v=zzzzzzzzzzz',
  title: 'Otra canción',
  durationS: 200,
);

/// El conversor, que va mandando el WAV de [seconds] segundos al ritmo que diga la prueba ([send]).
class _Converter {
  _Converter({this.seconds = 200, this.saysSize = true});

  static const int byteRate = 1000;
  final int seconds;
  final bool saysSize;
  bool broken = false;
  final Map<String, StreamController<List<int>>> _downloads = {};
  final Map<String, int> _sent = {};

  late final Uint8List wav = () {
    final data = seconds * byteRate;
    final bytes = Uint8List(44 + data);
    final view = ByteData.sublistView(bytes);
    bytes
      ..setAll(0, ascii.encode('RIFF'))
      ..setAll(8, ascii.encode('WAVEfmt '))
      ..setAll(36, ascii.encode('data'));
    view
      ..setUint32(4, 36 + data, Endian.little)
      ..setUint32(16, 16, Endian.little)
      ..setUint32(28, byteRate, Endian.little)
      ..setUint32(40, data, Endian.little);
    for (var i = 44; i < bytes.length; i++) {
      bytes[i] = i % 251;
    }
    return bytes;
  }();

  late final http.Client client = MockClient.streaming((request, body) async {
    http.StreamedResponse json(Object body, [int status = 200]) => http.StreamedResponse(
      Stream.value(utf8.encode(jsonEncode(body))),
      status,
      headers: {'content-type': 'application/json'},
    );
    String videoOf(Object? url) => Uri.parse('$url').queryParameters['v']!;
    final query = request.url.queryParameters;
    switch (request.url.pathSegments.last) {
      case 'playlist':
        final video = videoOf(query['url']) == _video.id ? _video : _other;
        return json({
          'items': [
            {'url': video.url, 'title': video.title, 'artist': video.artist},
          ],
        });
      case 'convert':
        if (broken) return json({'error': 'no puedo'}, 400);
        final asked = jsonDecode(await body.bytesToString()) as Map;
        return json({'jobId': videoOf(asked['url'])});
      case 'status':
        return json({'status': 'completed'});
      default:
        if (broken) return json({'error': 'no puedo'}, 500);
        final id = query['jobId']!;
        // Si se corta, la app pide solo lo que le falta.
        final range = request.headers['range'];
        final from = _sent[id] = int.parse(RegExp(r'\d+').stringMatch(range ?? '0')!);
        return http.StreamedResponse(
          (_downloads[id] = StreamController<List<int>>()).stream,
          range == null ? 200 : 206,
          contentLength: saysSize ? wav.length - from : null,
          headers: {
            'content-type': 'audio/wav',
            if (range != null) 'content-range': 'bytes $from-${wav.length - 1}/${wav.length}',
          },
        );
    }
  });

  bool isDownloading([YoutubeSearchResult video = _video]) => _downloads.containsKey(video.id);

  /// Manda hasta tener [seconds] segundos de canción en el teléfono.
  void send(int seconds, [YoutubeSearchResult video = _video]) {
    final to = min(44 + seconds * byteRate, wav.length);
    _downloads[video.id]!.add(wav.sublist(_sent[video.id]!, to));
    _sent[video.id] = to;
  }

  void sendRest([YoutubeSearchResult video = _video]) {
    send(seconds, video);
    cut(video);
  }

  /// Se acaba la conexión, haya llegado todo o no.
  void cut([YoutubeSearchResult video = _video]) => unawaited(_downloads.remove(video.id)!.close());
}

class _Direct implements YoutubeStreamResolver {
  _Direct(this.answer);
  final Future<YoutubeStream> Function() answer;

  @override
  Future<YoutubeStream> resolve(String videoId) => answer();
}

Future<YoutubeStream> _blocked() async => throw const AppException('YouTube no lo deja.');
Future<YoutubeStream> _allowed() async => YoutubeStream(uri: Uri.parse('https://googlevideo.test/audio'));

Future<void> _until(String what, bool Function() ready) async {
  for (var i = 0; i < 1500 && !ready(); i++) {
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
  expect(ready(), isTrue, reason: what);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory dir;
  late _Converter converter;
  late YoutubeImportsStore store;
  late YoutubeDownloads downloads;
  late AppServices services;
  late FakePlaybackPort playback;
  final songs = [fakeSong('S1'), fakeSong('S2'), fakeSong('S3')];

  /// Las carpetas con lo que se está bajando o lo que aún no se ha borrado.
  List<String> temporaries() => [
    for (final entity in dir.listSync())
      if (entity is Directory && entity.path.contains('youtube-import-')) entity.path,
  ];

  Future<void> open({Future<YoutubeStream> Function() direct = _blocked, _Converter? from}) async {
    converter = from ?? _Converter();
    final t = buildTestServices(
      songs: songs,
      streamResolver: _Direct(direct),
      youtube: YoutubeImporter(client: converter.client, tempDir: () async => dir, wait: (_) async {}),
      uploader: SharedUploader(
        client: FakeWorker().client,
        converter: TitleConverter(),
        hasConnection: () async => true,
        workDir: () async => Directory('${dir.path}/tmp'),
        retryDelay: Duration.zero,
        authStore: MemoryAuth(),
      ),
      uploadsStore: UploadsStore(root: () async => Directory('${dir.path}/subidas')),
    );
    services = t.services;
    playback = t.playback;
    await services.library.ensureLoaded();
  }

  setUp(() async {
    HttpOverrides.global = null; // el reproductor pide el audio a este mismo ordenador
    SharedPreferences.setMockInitialValues({}); // ahí se apunta la conversión en marcha
    wakelockToggle = (_) async {};
    fg.startYoutubeForegroundTask = () async {};
    fg.stopYoutubeForegroundTask = () async {};
    dir = await Directory.systemTemp.createTemp('yt-escuchar');
    store = YoutubeImportsStore(root: () async => dir);
    downloads = YoutubeDownloads(store: store);
    await open();
  });

  tearDown(() async {
    await playback.stop();
    await _until('no queda nada bajado', () => temporaries().isEmpty);
    services.library.dispose();
    await store.write(const []); // escribe en orden: así ya han acabado las que nadie espera
    await dir.delete(recursive: true);
  });

  /// Lo que recibe el reproductor de la dirección que le han dado.
  Future<List<int>> heard() async {
    final client = HttpClient();
    final response = await (await client.getUrl(playback.streamed!)).close();
    final bytes = [await for (final part in response) ...part];
    client.close();
    return bytes;
  }

  test('si YouTube no lo deja, suena lo que se está bajando en cuanto hay bastante, y después la biblioteca', () async {
    final listening = downloads.listen(services, _video);
    expect(downloads.isPreparing(services, _video.id), isTrue);
    await _until('empieza a bajar', converter.isDownloading);
    converter.send(5);
    await Future<void>.delayed(const Duration(milliseconds: 60));
    expect(playback.log, isEmpty, reason: 'con 5 segundos tendría que pararse enseguida');
    expect(downloads.isPreparing(services, _video.id), isTrue);

    converter.send(30);
    await listening;
    expect(playback.log, ['arriving:abcdefghijk']);
    expect(playback.queueOrder, [_track, 'S1', 'S2', 'S3']);
    expect(playback.streamed!.host, '127.0.0.1');
    expect(playback.streamedDuration, const Duration(seconds: 200), reason: 'la de la canción entera, no la de lo que ha llegado');
    expect(downloads.isPreparing(services, _video.id), isFalse);

    // El reproductor la recibe entera aunque la haya pedido a medias, y no se borra mientras la tenga puesta.
    final all = heard();
    converter.sendRest();
    expect(await all, converter.wav);
    await _until('se sube', () => downloads.of(_video.id).state == YoutubeDownloadState.queued);
    await Future<void>.delayed(const Duration(milliseconds: 60));
    expect(playback.log, ['arriving:abcdefghijk'], reason: 'ya está sonando: no se vuelve a poner');
    expect(temporaries(), hasLength(1));
    expect((await heard()).length, converter.wav.length, reason: 'se puede volver al principio');

    await playback.playAt(songs, 1);
    await _until('al poner otra cosa se borra', () => temporaries().isEmpty);
    await expectLater(heard(), throwsA(isA<SocketException>()));
  });

  test('si la conexión se corta mientras suena, el reproductor recibe el resto cuando vuelve', () async {
    final listening = downloads.listen(services, _video);
    await _until('empieza a bajar', converter.isDownloading);
    converter.send(50);
    await listening;
    final all = heard();
    converter.cut();
    await _until('pide lo que falta', converter.isDownloading);
    converter.sendRest();
    expect(await all, converter.wav);
    await _until('se sube', () => downloads.of(_video.id).state == YoutubeDownloadState.queued);
  });

  test('si la descarga falla mientras suena, el reproductor se entera: no se queda esperando', () async {
    final listening = downloads.listen(services, _video);
    await _until('empieza a bajar', converter.isDownloading);
    converter.send(50);
    await listening;
    final cut = expectLater(heard(), throwsA(isA<HttpException>()));
    converter
      ..broken = true
      ..cut();
    await cut;
    await _until('lo dice', () => downloads.of(_video.id).state == YoutubeDownloadState.error);
  });

  test('si mientras tanto se pone otra cosa, no la interrumpe', () async {
    final listening = downloads.listen(services, _video);
    await _until('empieza a bajar', converter.isDownloading);
    await playback.playAt(songs, 2);
    expect(downloads.isPreparing(services, _video.id), isFalse);
    converter.sendRest();
    await listening;
    await _until('se sube igual', () => downloads.of(_video.id).state == YoutubeDownloadState.queued);
    expect(playback.log, ['play:2']);
  });

  test('cerrar el reproductor también cuenta; ponerlo en pausa, no', () async {
    var listening = downloads.listen(services, _video);
    await playback.stop();
    expect(downloads.isPreparing(services, _video.id), isFalse);
    listening = downloads.listen(services, _video);
    await playback.togglePlayPause();
    await _until('empieza a bajar', converter.isDownloading);
    converter.sendRest();
    await listening;
    expect(playback.log.last, 'arriving:abcdefghijk');
  });

  test('si se pide otro vídeo, manda el último', () async {
    final first = downloads.listen(services, _video);
    final second = downloads.listen(services, _other);
    await first; // deja de esperarse en el acto
    expect(downloads.isPreparing(services, _video.id), isFalse);
    expect(downloads.isPreparing(services, _other.id), isTrue);
    await _until('empiezan a bajar', () => converter.isDownloading() && converter.isDownloading(_other));
    converter.sendRest();
    await _until('la primera se sube', () => downloads.of(_video.id).state == YoutubeDownloadState.queued);
    expect(playback.log, isEmpty, reason: 'ha llegado antes, pero ya no se quiere escuchar');
    converter.sendRest(_other);
    await second;
    expect(playback.log, ['arriving:zzzzzzzzzzz']);
    await _until('la segunda se sube', () => downloads.of(_other.id).state == YoutubeDownloadState.queued);
  });

  test('si YouTube deja el audio directo, suena ese y la descarga sigue por su lado', () async {
    await open(direct: _allowed);
    await downloads.listen(services, _video);
    expect(playback.log, ['stream:abcdefghijk']);
    expect(playback.streamed, Uri.parse('https://googlevideo.test/audio'));
    await _until('empieza a bajar', converter.isDownloading);
    converter.sendRest();
    await _until('se sube', () => downloads.of(_video.id).state == YoutubeDownloadState.queued);
    expect(playback.log, ['stream:abcdefghijk']);
  });

  test('si la dirección directa no sirve, suena el de la descarga', () async {
    await open(direct: _allowed);
    playback.playError = const AppException('no se puede');
    final listening = downloads.listen(services, _video);
    await _until('prueba la directa', () => playback.log.isNotEmpty);
    playback.playError = null;
    await _until('vuelve a esperar', () => downloads.isPreparing(services, _video.id));
    converter.send(30);
    await listening;
    expect(playback.log, ['stream:abcdefghijk', 'arriving:abcdefghijk']);
    converter.sendRest();
    await _until('se sube', () => downloads.of(_video.id).state == YoutubeDownloadState.queued);
  });

  test('si esa dirección falla cuando ya se ha puesto otra cosa, no la interrumpe', () async {
    await open(direct: _allowed);
    playback.loading = Completer<void>();
    playback.playError = const AppException('no se puede');
    final listening = downloads.listen(services, _video);
    await _until('prueba la directa', () => playback.log.isNotEmpty);
    await _until('empieza a bajar', converter.isDownloading);
    playback.playError = null;
    await playback.playAt(songs, 2);
    playback.playError = const AppException('no se puede');
    playback.loading!.complete();
    playback.loading = null;
    await Future<void>.delayed(Duration.zero);
    playback.playError = null;
    converter.sendRest();
    await listening;
    await _until('se sube igual', () => downloads.of(_video.id).state == YoutubeDownloadState.queued);
    expect(playback.log, ['stream:abcdefghijk', 'play:2']);
  });

  test('si ya se estaba descargando, suena lo que haya llegado', () async {
    unawaited(downloads.start(services, _video));
    await _until('empieza a bajar', converter.isDownloading);
    converter.send(30);
    await _until('avanza', () => downloads.of(_video.id).bytesReceived != null);
    expect(playback.log, isEmpty, reason: '«Descargar» no pone nada');
    await downloads.listen(services, _video);
    expect(playback.log, ['arriving:abcdefghijk']);
    converter.sendRest();
    await _until('se sube', () => downloads.of(_video.id).state == YoutubeDownloadState.queued);
  });

  test('si ya se ha descargado, suena desde la biblioteca; si ya está puesta, sigue', () async {
    unawaited(downloads.start(services, _video));
    await _until('empieza a bajar', converter.isDownloading);
    converter.sendRest();
    await _until('se sube', () => downloads.of(_video.id).state == YoutubeDownloadState.queued);
    await downloads.listen(services, _video);
    final id = services.library.uploads.entries.single.key;
    expect(playback.log, ['play:0']);
    expect(playback.queueOrder.first, id);
    expect(playback.queueOrder.skip(1).toSet(), {'S1', 'S2', 'S3'}, reason: 'y después las demás');
  });

  test('al volver a pulsar en la que está puesta, sigue sonando desde donde iba', () async {
    final listening = downloads.listen(services, _video);
    await _until('empieza a bajar', converter.isDownloading);
    converter.sendRest();
    await listening;
    await downloads.listen(services, _video);
    expect(playback.log, ['arriving:abcdefghijk'], reason: 'está sonando');
    await playback.togglePlayPause();
    await downloads.listen(services, _video);
    expect(playback.nowPlaying.value.playing, isTrue);
    expect(playback.nowPlaying.value.songId, _track);
    await _until('se sube', () => downloads.of(_video.id).state == YoutubeDownloadState.queued);
  });

  test('sin saber cuánto ocupa no se puede poner a medias: suena al terminar, desde la biblioteca', () async {
    await open(from: _Converter(saysSize: false));
    final listening = downloads.listen(services, _video);
    await _until('empieza a bajar', converter.isDownloading);
    converter.sendRest();
    await listening;
    expect(playback.log, ['play:0']);
    expect(playback.queueOrder.first, services.library.uploads.entries.single.key);
  });

  test('si no se puede descargar, deja de prepararse y dice por qué', () async {
    converter.broken = true;
    await downloads.listen(services, _video);
    expect(downloads.of(_video.id).state, YoutubeDownloadState.error);
    expect(downloads.of(_video.id).message, contains('no puedo'));
    expect(downloads.isPreparing(services, _video.id), isFalse);
    expect(playback.log, isEmpty);
  });

  test('un trozo de canción no se pone: es la misma regla con la que no se sube', () async {
    await open(from: _Converter(seconds: 60));
    final listening = downloads.listen(services, _video);
    await _until('empieza a bajar', converter.isDownloading);
    converter.sendRest();
    await listening;
    expect(playback.log, isEmpty);
    expect(downloads.of(_video.id).state, YoutubeDownloadState.error);
  });

  test('si el reproductor no puede con ella, se dice', () async {
    playback.playError = const AppException('no se puede');
    final failed = expectLater(downloads.listen(services, _video), throwsA(isA<AppException>()));
    await _until('empieza a bajar', converter.isDownloading);
    converter.sendRest();
    await failed;
    expect(downloads.isPreparing(services, _video.id), isFalse);
    await _until('se sube igual', () => downloads.of(_video.id).state == YoutubeDownloadState.queued);
  });

  test('al abrir la app se borra lo que dejó a medias la sesión anterior, y nada más', () async {
    final old = Directory('${dir.path}/youtube-import-1700000000000000-5')..createSync();
    File('${old.path}/0-x.wav').writeAsBytesSync([1]);
    final mine = Directory('${dir.path}/youtube-import-${DateTime.now().microsecondsSinceEpoch}-5')..createSync();
    final other = Directory('${dir.path}/otra-cosa')..createSync();
    await downloads.restore(services);
    expect((old.existsSync(), mine.existsSync(), other.existsSync()), (false, true, true));
    mine.deleteSync();
  });
}
