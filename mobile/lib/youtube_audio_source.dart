// ignore_for_file: experimental_member_use

import 'package:http/http.dart' as http;
import 'package:just_audio/just_audio.dart';

import 'shared_http.dart';

/// Audio de YouTube servido por Dart en vez de por el reproductor del sistema.
/// Para algunos vídeos YouTube rechaza con 403 las peticiones sin rango o con rangos de más de ~1 MB, que es lo
/// que pide el reproductor nativo y se ve como «Source error». Aquí el audio se descarga en trozos pequeños, uno detrás de otro, y
/// se entrega al reproductor en local como uno solo. Hasta la 1.4.86 recibía solo el primer trozo, y para él la canción acababa ahí.
class YoutubeAudioSource extends StreamAudioSource {
  YoutubeAudioSource({
    required this.uri,
    this.headers,
    http.Client? client,
    this.chunkBytes = 512 * 1024,
    super.tag,
  }) : _client = client ?? sharedHttpClient;

  final Uri uri;
  final Map<String, String>? headers;
  final int chunkBytes;
  final http.Client _client;

  String get _contentType => uri.queryParameters['mime'] ?? 'audio/mp4';

  @override
  Future<StreamAudioResponse> request([int? start, int? end]) async {
    final from = start ?? 0;
    final first = await _chunk(from, end);
    final total = _totalLength(first.headers['content-range']);
    if (first.statusCode != 206 || total == null) {
      return StreamAudioResponse(
        sourceLength: total ?? first.contentLength,
        contentLength: first.contentLength,
        offset: first.statusCode == 206 ? from : 0,
        stream: first.stream,
        contentType: _contentType,
      );
    }
    final until = end == null || end > total ? total : end;
    return StreamAudioResponse(
      sourceLength: total,
      contentLength: until - from,
      offset: from,
      stream: _joined(first, from, until),
      contentType: _contentType,
    );
  }

  /// De [from] a [until] seguido, a partir de [first]. Cada trozo se pide al acabar el anterior: si el reproductor deja de escuchar,
  /// no se baja el resto. Si uno falla, falla el conjunto, y el reproductor vuelve a pedir desde donde se quedó.
  Stream<List<int>> _joined(
    http.StreamedResponse first,
    int from,
    int until,
  ) async* {
    var at = from;
    var chunk = first;
    while (true) {
      final before = at;
      await for (final bytes in chunk.stream) {
        at += bytes.length;
        yield bytes;
      }
      if (at >= until) return;
      if (at == before) {
        throw http.ClientException('YouTube ha dejado de mandar el audio', uri);
      }
      chunk = await _chunk(at, until);
      if (chunk.statusCode != 206) {
        throw http.ClientException('YouTube no ha seguido desde $at', uri);
      }
    }
  }

  /// Pide como mucho [chunkBytes] desde [from]. Lanza ClientException si YouTube lo rechaza.
  Future<http.StreamedResponse> _chunk(int from, int? end) async {
    final to = end == null || end - from > chunkBytes ? from + chunkBytes : end;
    final request = http.Request('GET', uri)
      ..headers.addAll({...?headers, 'Range': 'bytes=$from-${to - 1}'});
    final response = await _client.send(request);
    if (response.statusCode == 200 || response.statusCode == 206) {
      return response;
    }
    await response.stream.drain<void>();
    throw http.ClientException(
      'YouTube respondió ${response.statusCode} al rango ${request.headers['Range']}',
      uri,
    );
  }

  static int? _totalLength(String? contentRange) {
    final match = RegExp(r'/(\d+)$').firstMatch(contentRange ?? '');
    return match == null ? null : int.tryParse(match.group(1)!);
  }
}
