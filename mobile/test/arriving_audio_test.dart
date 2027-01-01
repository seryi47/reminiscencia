import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:reminiscencia/arriving_audio.dart';

/// Cabecera de un WAV con [dataBytes] de audio, con otro trozo antes del audio, como los de ffmpeg.
List<int> wavHead({int byteRate = 176400, int dataBytes = 1000}) {
  final head = ByteData(44 + 34);
  void text(int at, String value) => ascii.encode(value).forEachIndexed((i, byte) => head.setUint8(at + i, byte));
  text(0, 'RIFF');
  head.setUint32(4, 70 + dataBytes, Endian.little);
  text(8, 'WAVE');
  text(12, 'fmt ');
  head
    ..setUint32(16, 16, Endian.little)
    ..setUint32(28, byteRate, Endian.little);
  text(36, 'LIST');
  head.setUint32(40, 26, Endian.little);
  text(70, 'data');
  head.setUint32(74, dataBytes, Endian.little);
  return head.buffer.asUint8List();
}

extension<T> on Iterable<T> {
  void forEachIndexed(void Function(int index, T value) action) {
    var index = 0;
    for (final value in this) {
      action(index++, value);
    }
  }
}

void main() {
  setUp(() => HttpOverrides.global = null); // las pruebas de Flutter no dejan usar la red, y esta es la de este ordenador

  group('la cabecera del WAV', () {
    test('dice dónde empieza el audio y cuánto dura', () {
      final layout = WavLayout.parse(wavHead())!;
      expect((layout.dataStart, layout.byteRate), (78, 176400));
      expect(layout.secondsIn(78 + 176400 * 30), 30);
      expect(layout.secondsIn(10), 0);
    });

    test('si no ha llegado entera o no es un WAV, no dice nada', () {
      expect(WavLayout.parse(wavHead().sublist(0, 60)), isNull);
      expect(WavLayout.parse(const [1, 2, 3]), isNull);
      expect(WavLayout.parse(ascii.encode('<html>no hay audio</html>')), isNull);
      expect(WavLayout.parse(wavHead(byteRate: 0)), isNull);
    });
  });

  test('empieza a sonar cuando ya no va a tener que pararse', () {
    const byteRate = 176400;
    const total = 282 * byteRate;
    bool after(int ms, int bytesPerSecond) => enoughToPlay(
      received: (bytesPerSecond * ms / 1000).round().clamp(0, total),
      total: total,
      byteRate: byteRate,
      elapsed: Duration(milliseconds: ms),
    );
    expect(after(400, 3600000), isFalse, reason: 'aún no hay 10 segundos de canción');
    expect(after(500, 3600000), isTrue);
    expect(after(4000, 400000), isFalse);
    expect(after(4500, 400000), isTrue, reason: 'llega al doble de velocidad de lo que se escucha: con 10 segundos basta');
    expect(after(60000, 300000), isFalse, reason: 'llega un poco más deprisa de lo que se escucha: hace falta más margen');
    expect(after(80000, 300000), isTrue);
    expect(after(60000, 100000), isFalse);
    expect(after(0, 400000), isFalse);
    expect(enoughToPlay(received: 1000, total: total, byteRate: 0, elapsed: Duration.zero), isFalse);
  });

  group('lo que oye el reproductor', () {
    late Directory dir;
    late File file;
    final client = HttpClient();
    final audio = List.generate(300000, (i) => i % 251);
    ArrivingAudio arriving({int? total}) => ArrivingAudio(file: file, total: total ?? audio.length, duration: const Duration(seconds: 2));

    setUp(() {
      dir = Directory.systemTemp.createTempSync('audio-que-llega');
      file = File('${dir.path}/1.wav')..writeAsBytesSync(const []);
    });
    tearDown(() => dir.deleteSync(recursive: true));

    Future<HttpClientResponse> ask(Uri uri, [String? range]) async {
      final request = await client.getUrl(uri);
      if (range != null) request.headers.set('Range', range);
      return request.close();
    }

    Future<List<int>> read(Stream<List<int>> stream) async => [await for (final bytes in stream) ...bytes];

    test('la canción entera, aunque se pida cuando acaba de empezar a llegar', () async {
      final song = arriving();
      file.writeAsBytesSync(audio.sublist(0, 1000));
      song.arrived();
      final response = await ask(await song.serve());
      expect(response.statusCode, 200);
      expect(response.contentLength, audio.length, reason: 'con lo que hay ahora, para él la canción acabaría ahí');
      final heard = read(response);
      for (final (from, to) in [(1000, 150000), (150000, 299999), (299999, 300000)]) {
        await Future<void>.delayed(const Duration(milliseconds: 30));
        file.writeAsBytesSync(audio.sublist(from, to), mode: FileMode.append);
        song.arrived();
      }
      song.finish();
      expect(await heard, audio);
      await song.close();
    });

    test('desde el punto al que se salta: contesta enseguida y, si aún no ha llegado, espera', () async {
      final song = arriving();
      file.writeAsBytesSync(audio.sublist(0, 1000));
      // Aún no tiene nada que mandar, pero sin respuesta ExoPlayer se cansa y vuelve a pedir otra parte de la canción.
      final response = await ask(await song.serve(), 'bytes=200000-').timeout(const Duration(seconds: 5));
      expect(response.statusCode, 206);
      expect(response.headers.value('content-range'), 'bytes 200000-299999/300000');
      expect(response.contentLength, 100000);
      var done = false;
      final heard = read(response).whenComplete(() => done = true);
      await Future<void>.delayed(const Duration(milliseconds: 40));
      file.writeAsBytesSync(audio.sublist(1000, 200000), mode: FileMode.append);
      song.arrived();
      await Future<void>.delayed(const Duration(milliseconds: 80));
      expect(done, isFalse);
      file.writeAsBytesSync(audio.sublist(200000), mode: FileMode.append);
      song.finish();
      expect(await heard, audio.sublist(200000));

      final piece = await ask(await song.serve(), 'bytes=10-19');
      expect(piece.statusCode, 206);
      expect(await read(piece), audio.sublist(10, 20));
      final beyond = await ask(await song.serve(), 'bytes=300000-');
      expect((beyond.statusCode, beyond.headers.value('content-range')), (416, 'bytes */300000'));
      await song.close();
    });

    test('si la descarga falla, la conexión se corta: no parece una canción más corta', () async {
      final song = arriving();
      file.writeAsBytesSync(audio.sublist(0, 1000));
      final response = await ask(await song.serve());
      final heard = expectLater(read(response), throwsA(isA<HttpException>()));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      song.fail(const SocketException('sin conexión'));
      await heard;
      await song.close();
    });

    test('si el fichero acaba antes de lo que decía, tampoco', () async {
      final song = arriving(total: 400000);
      file.writeAsBytesSync(audio);
      song.finish();
      await expectLater(read(await ask(await song.serve())), throwsA(isA<HttpException>()));
      await song.close();
    });

    test('se lee al ritmo al que se escucha: no se mete la canción entera en memoria', () async {
      const size = 60 * 1024 * 1024;
      file.writeAsBytesSync(Uint8List(size));
      final song = arriving(total: size)..finish();
      final uri = await song.serve();
      final socket = await Socket.connect(uri.host, uri.port);
      final received = BytesBuilder(copy: false);
      final done = Completer<void>();
      final listening = socket.listen(received.add, onDone: done.complete)..pause();
      socket.write('GET ${uri.path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
      await Future<void>.delayed(const Duration(milliseconds: 800));
      // El final cambia en el disco mientras el reproductor aún no ha pedido más: si le llega el de antes, ya estaba leído.
      final writer = file.openSync(mode: FileMode.writeOnlyAppend)
        ..setPositionSync(size - 1000)
        ..writeFromSync(List.filled(1000, 7));
      writer.closeSync();
      listening.resume();
      await done.future;
      final bytes = received.takeBytes();
      expect(bytes.length, greaterThan(size));
      expect(bytes.sublist(bytes.length - 1000), everyElement(7));
      await song.close();
    });

    test('al cerrarla no queda nada escuchando, y lo que estuviera esperando se corta', () async {
      final song = arriving();
      file.writeAsBytesSync(audio.sublist(0, 1000));
      final uri = await song.serve();
      expect(await song.serve(), uri, reason: 'siempre la misma dirección');
      final heard = expectLater(read(await ask(uri)), throwsA(isA<HttpException>()));
      await song.close();
      await heard;
      await expectLater(ask(uri), throwsA(isA<SocketException>()));
    });

    test('al cerrarla con la canción entera, tampoco sigue nadie leyéndola', () async {
      const size = 60 * 1024 * 1024;
      file.writeAsBytesSync(Uint8List(size));
      final song = arriving(total: size)..finish();
      final uri = await song.serve();
      final socket = await Socket.connect(uri.host, uri.port);
      var received = 0;
      final done = Completer<void>();
      final listening = socket.listen(
        (bytes) => received += bytes.length,
        onError: (Object _) {}, // «conexión cortada»: es lo que se espera
        onDone: done.complete,
      )..pause();
      socket.write('GET ${uri.path} HTTP/1.1\r\nHost: x\r\n\r\n');
      await Future<void>.delayed(const Duration(milliseconds: 300));
      await song.close();
      listening.resume();
      await done.future;
      expect(received, lessThan(size));
      socket.destroy();
    });
  });
}
