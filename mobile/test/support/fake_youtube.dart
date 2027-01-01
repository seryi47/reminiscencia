import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/youtube_direct.dart';

/// YouTube visto desde la app (ADR-0063): da un visitante, dice dónde está el audio de un vídeo y lo manda a trozos.
class FakeYoutube {
  FakeYoutube({this.seconds = 200});

  /// Más o menos lo que ocupa un segundo del Opus de YouTube.
  static const int bytesPerSecond = 16000;
  static final Uri published = Uri.parse('https://web.test/youtube-app.json');

  final int seconds;
  late final Uint8List audio = Uint8List.fromList(
    List.generate(seconds * bytesPerSecond, (i) => i % 251),
  );

  /// Lo que se le ha pedido, en orden: «visitante 1», «vídeo abcdefghijk 1» (con qué visitante), «audio 0-524287 1» (de qué dirección).
  final List<String> asked = [];

  /// Las cabeceras y el cuerpo de la última pregunta por un vídeo.
  Map<String, String> headers = const {};
  Map<String, Object?> body = const {};

  /// Lo que contesta al preguntar por un vídeo la vez número `n` (desde 1): un código de error o una respuesta. Con null, lo normal.
  Object? Function(int n)? onVideo;

  /// Lo que pasa al pedir el trozo número `n` (desde 1): un código de error o [cut], que lo manda a medias. Con null, lo normal.
  Object? Function(int n)? onChunk;
  static const Object cut = 'se corta';

  /// Los visitantes a los que solo les da el primer minuto de cada canción.
  bool Function(int visitor) onlyFirstMinute = (_) => false;
  final Map<String, int> _visitorOf = {}; // a cuál le dio cada dirección

  /// Si no es null, del audio solo sale hasta [sent] mientras no se complete.
  Completer<void>? rest;
  int sent = 0;

  /// La identidad que publica la web.
  Object? identity;

  int _visitors = 0;
  int _videos = 0;
  int _chunks = 0;

  late final http.Client client = MockClient.streaming((request, sent) async {
    final url = request.url;
    http.StreamedResponse json(Object? body, [int status = 200]) =>
        http.StreamedResponse(
          Stream.value(utf8.encode(jsonEncode(body))),
          status,
          request: request,
        );
    if (url == published) {
      asked.add('identidad de la web');
      return identity == null ? json({}, 404) : json(identity);
    }
    if (url.host == 'www.youtube.com') {
      headers = request.headers;
      body = jsonDecode(await sent.bytesToString()) as Map<String, Object?>;
      if (url.path == '/youtubei/v1/visitor_id') {
        asked.add('visitante ${++_visitors}');
        return json({
          'responseContext': {'visitorData': 'visitante-$_visitors'},
        });
      }
      final visitor = headers['X-Goog-Visitor-Id']?.split('-').last;
      asked.add('vídeo ${body['videoId']} $visitor');
      _videos += 1;
      _visitorOf['$_videos'] = int.parse(visitor!);
      final answer = onVideo?.call(_videos) ?? video(_videos);
      return answer is int ? json({}, answer) : json(answer);
    }
    final range = RegExp(r'^bytes=(\d+)-(\d+)$').firstMatch(request.headers['Range'] ?? '');
    if (range == null) return json({}, 403); // entero, de una vez, no lo da
    final (from, to) = (int.parse(range[1]!), int.parse(range[2]!));
    asked.add('audio $from-$to ${url.queryParameters['direccion']}');
    _chunks += 1;
    final answer = onChunk?.call(_chunks);
    if (answer is int) return json({}, answer);
    if (to >= 60 * bytesPerSecond && onlyFirstMinute(_visitorOf[url.queryParameters['direccion']]!)) return json({}, 403);
    return http.StreamedResponse(
      _send(from, answer == cut ? from + (to - from) ~/ 2 : to + 1),
      206,
      request: request,
      headers: {'content-range': 'bytes $from-$to/${audio.length}'},
    );
  });

  /// Lo que contesta normalmente: la dirección número [address] del audio.
  Map<String, Object?> video(int address, {String type = 'audio/webm; codecs="opus"', int? bytes}) => {
    'playabilityStatus': {'status': 'OK'},
    'streamingData': {
      'adaptiveFormats': [
        {'mimeType': 'video/mp4; codecs="avc1"', 'url': 'https://video.test/', 'contentLength': '9', 'approxDurationMs': '9'},
        {
          'mimeType': type,
          'url': 'https://audio.test/videoplayback?direccion=$address',
          'contentLength': '${bytes ?? audio.length}',
          'approxDurationMs': '${seconds * 1000}',
          'bitrate': 130000,
        },
      ],
    },
  };

  /// Lo que contesta cuando no quiere.
  static Map<String, Object?> refusal(String reason, {String status = 'LOGIN_REQUIRED'}) => {
    'playabilityStatus': {'status': status, 'reason': reason},
  };
  static final Map<String, Object?> bot = refusal('Inicia sesión para confirmar que no eres un bot');

  Stream<List<int>> _send(int from, int until) async* {
    final rest = this.rest;
    if (rest != null && !rest.isCompleted) {
      if (from < sent) yield Uint8List.sublistView(audio, from, sent);
      await rest.future;
      if (from < sent) from = sent;
    }
    for (var at = from; at < until; at += 16384) {
      yield Uint8List.sublistView(audio, at, at + 16384 < until ? at + 16384 : until);
    }
  }

  /// La app, hablando con este YouTube. [waits] apunta las esperas, que no se hacen.
  YoutubeDirect direct({List<Duration>? waits, DateTime Function()? clock}) => YoutubeDirect(
    client: client,
    published: published,
    clock: clock,
    wait: (duration) async => waits?.add(duration),
  );
}
