import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/youtube_audio_source.dart';

void main() {
  final uri = Uri.parse(
    'https://x.googlevideo.com/videoplayback?mime=audio%2Fwebm&id=1',
  );

  final audio = List.generate(1000, (i) => i % 251);

  /// YouTube con [audio]: contesta al rango pedido y apunta en [asked] cada petición. A la petición número [failAt], 403.
  MockClient youtube(List<http.BaseRequest> asked, {int? failAt}) =>
      MockClient.streaming((request, _) async {
        asked.add(request);
        if (asked.length == failAt) {
          return http.StreamedResponse(const Stream.empty(), 403);
        }
        final range = RegExp(r'bytes=(\d+)-(\d+)').firstMatch(request.headers['Range']!)!;
        final from = int.parse(range.group(1)!);
        final to = min(int.parse(range.group(2)!) + 1, audio.length);
        return http.StreamedResponse(
          Stream.value(audio.sublist(from, to)),
          206,
          contentLength: to - from,
          headers: {'content-range': 'bytes $from-${to - 1}/${audio.length}'},
        );
      });

  Future<List<int>> read(Stream<List<int>> stream) async => [
    await for (final bytes in stream) ...bytes,
  ];

  test('el reproductor recibe el audio entero, aunque a YouTube se le pida a trozos', () async {
    final asked = <http.BaseRequest>[];
    final source = YoutubeAudioSource(
      uri: uri,
      headers: {'User-Agent': 'ua'},
      client: youtube(asked),
      chunkBytes: 300,
    );
    final response = await source.request();
    expect(response.sourceLength, 1000);
    expect(response.contentLength, 1000, reason: 'con la longitud del primer trozo, para el reproductor acabaría ahí');
    expect(response.offset, 0);
    expect(response.contentType, 'audio/webm');
    expect(await read(response.stream), audio);
    expect(asked.map((r) => r.headers['Range']), ['bytes=0-299', 'bytes=300-599', 'bytes=600-899', 'bytes=900-999']);
    expect(asked.map((r) => r.headers['User-Agent']), everyElement('ua'));
  });

  test('desde un punto, llega hasta el final o hasta donde se pida', () async {
    final asked = <http.BaseRequest>[];
    final source = YoutubeAudioSource(uri: uri, client: youtube(asked), chunkBytes: 300);
    final rest = await source.request(650);
    expect((rest.offset, rest.contentLength, rest.sourceLength), (650, 350, 1000));
    expect(await read(rest.stream), audio.sublist(650));
    asked.clear();
    final part = await source.request(100, 500);
    expect((part.offset, part.contentLength, part.sourceLength), (100, 400, 1000));
    expect(await read(part.stream), audio.sublist(100, 500));
    expect(asked.map((r) => r.headers['Range']), ['bytes=100-399', 'bytes=400-499']);
  });

  test('si se deja de escuchar, no se baja el resto', () async {
    final asked = <http.BaseRequest>[];
    final source = YoutubeAudioSource(uri: uri, client: youtube(asked), chunkBytes: 300);
    final response = await source.request();
    expect(await response.stream.first, audio.sublist(0, 300));
    await pumpEventQueue();
    expect(asked, hasLength(1));
  });

  test('un trozo rechazado a la mitad es un error, no el final de la canción', () async {
    final source = YoutubeAudioSource(uri: uri, client: youtube([], failAt: 3), chunkBytes: 300);
    final response = await source.request();
    final got = <int>[];
    await expectLater(
      () async {
        await for (final bytes in response.stream) {
          got.addAll(bytes);
        }
      }(),
      throwsA(isA<http.ClientException>()),
    );
    expect(got, audio.sublist(0, 600));
  });

  test('un rechazo de YouTube lanza un error en vez de colgarse', () async {
    final client = MockClient.streaming(
      (_, _) async => http.StreamedResponse(const Stream.empty(), 403),
    );
    final source = YoutubeAudioSource(uri: uri, client: client);
    await expectLater(source.request(), throwsA(isA<http.ClientException>()));
  });
}
