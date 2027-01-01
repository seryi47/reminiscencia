import 'dart:async';
import 'dart:io';
import 'dart:math';

/// Lo que hace falta de la cabecera de un WAV: dónde empieza el audio y cuántos bytes son un segundo.
class WavLayout {
  const WavLayout({required this.dataStart, required this.byteRate});

  final int dataStart;
  final int byteRate;

  /// Null si [head] no es el principio de un WAV o si todavía no ha llegado hasta el audio.
  static WavLayout? parse(List<int> head) {
    if (head.length < 12 || _text(head, 0) != 'RIFF' || _text(head, 8) != 'WAVE') {
      return null;
    }
    int? byteRate;
    var offset = 12;
    while (offset + 8 <= head.length) {
      final id = _text(head, offset);
      final size = _uint32(head, offset + 4);
      final body = offset + 8;
      if (id == 'data') {
        return byteRate == null || byteRate <= 0
            ? null
            : WavLayout(dataStart: body, byteRate: byteRate);
      }
      // Los bytes por segundo están en el 8 del trozo «fmt »: frecuencia × canales × bytes por muestra.
      if (id == 'fmt ' && body + 16 <= head.length) {
        byteRate = _uint32(head, body + 8);
      }
      if (size <= 0) return null;
      offset = body + size + (size.isOdd ? 1 : 0); // los trozos van a bytes pares
    }
    return null;
  }

  /// Segundos de canción que caben en [bytes] del fichero.
  double secondsIn(int bytes) => max(0, bytes - dataStart) / byteRate;

  static String _text(List<int> bytes, int at) =>
      String.fromCharCodes(bytes.sublist(at, at + 4));

  static int _uint32(List<int> bytes, int at) =>
      bytes[at] |
      (bytes[at + 1] << 8) |
      (bytes[at + 2] << 16) |
      (bytes[at + 3] << 24);
}

/// ¿Ha llegado bastante para ponerla sin que tenga que pararse a esperar el resto? Pide 10 segundos de canción y que llegue al menos
/// el doble de deprisa de lo que se escucha o, si no, que lo que hay dure con holgura más de lo que falta por bajar. La web pide siempre
/// lo segundo (`enoughToPlay`): allí suena una copia de lo que había al empezar; aquí, el fichero según va creciendo.
bool enoughToPlay({
  required int received,
  required int total,
  required int byteRate,
  required Duration elapsed,
}) {
  if (received <= 0 || byteRate <= 0) return false;
  final ready = received / byteRate;
  final seconds = elapsed.inMilliseconds / 1000;
  final left = (total - received) / received * seconds;
  return ready >= 10 && (ready >= seconds * 2 || ready >= left * 1.5 + 2);
}

/// Una canción que se está bajando a [file] y que ya se puede escuchar («Escuchar» de YouTube, ADR-0021). Quien la baja avisa de
/// lo que va llegando; el reproductor la pide en [serve] y espera a lo que falte.
///
/// just_audio también sabe servir un audio que da Dart, pero lee el fichero entero de golpe y guarda en memoria lo que el
/// reproductor aún no ha pedido: con un WAV de 20 minutos, unos 200 MB. Aquí se lee al ritmo al que se escucha.
class ArrivingAudio {
  ArrivingAudio({
    required this.file,
    required this.total,
    required this.duration,
    this.type = 'audio/wav',
  });

  final File file;

  /// El formato, como se le dice al reproductor.
  final String type;

  /// Lo que ocupará cuando esté entera, y lo que durará.
  final int total;
  final Duration duration;

  Completer<void> _news = Completer<void>();
  bool _whole = false;
  Object? _error;
  Future<HttpServer>? _server;
  final Set<Socket> _listeners = {};

  /// Ha llegado más.
  void arrived() {
    final news = _news;
    _news = Completer<void>();
    news.complete();
  }

  /// Ha llegado entera.
  void finish() {
    _whole = true;
    arrived();
  }

  /// No va a llegar más.
  void fail(Object error) {
    if (_whole) return;
    _error = error;
    arrived();
  }

  /// La dirección desde la que se escucha. Solo existe dentro de este teléfono y hasta [close].
  Future<Uri> serve() async {
    final server = await (_server ??= _listen());
    return Uri.http('${server.address.address}:${server.port}', '/audio');
  }

  /// Ya no la escucha nadie.
  Future<void> close() async {
    fail(const FileSystemException('ya no se escucha'));
    await (await _server)?.close(force: true);
    for (final listener in _listeners.toList()) {
      listener.destroy();
    }
  }

  Future<HttpServer> _listen() async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) => unawaited(_answer(request)));
    return server;
  }

  Future<void> _answer(HttpRequest request) async {
    final response = request.response;
    final range = RegExp(r'^bytes=(\d+)-(\d*)$').firstMatch(
      request.headers.value(HttpHeaders.rangeHeader) ?? '',
    );
    final from = int.parse(range?[1] ?? '0');
    final last = int.tryParse(range?[2] ?? '') ?? total - 1;
    final until = min(last + 1, total);
    Socket? listener;
    try {
      if (from >= until) {
        response.statusCode = HttpStatus.requestedRangeNotSatisfiable;
        response.headers.set(HttpHeaders.contentRangeHeader, 'bytes */$total');
        await response.close();
        return;
      }
      response.headers
        ..set(HttpHeaders.contentTypeHeader, type)
        ..set(HttpHeaders.acceptRangesHeader, 'bytes');
      if (range != null) {
        response.statusCode = HttpStatus.partialContent;
        response.headers.set(
          HttpHeaders.contentRangeHeader,
          'bytes $from-${until - 1}/$total',
        );
      }
      response
        ..contentLength = until - from
        ..persistentConnection = false;
      // Las cabeceras salen ya, aunque el audio tarde (HttpResponse se las guarda hasta tener el primer trozo). Si al saltar a otro
      // punto no le contestan en 8 segundos, ExoPlayer lo vuelve a pedir desde donde estaba ANTES de saltar, y suena otra parte.
      listener = await response.detachSocket();
      _listeners.add(listener);
      await listener.addStream(_read(from, until));
      await listener.close();
    } catch (_) {
      // El reproductor ha dejado de escuchar (salta a otro punto, otra canción) o la descarga ha fallado: la conexión se corta a
      // medias y, si aún la quiere, la vuelve a pedir desde donde se quedó.
    } finally {
      _listeners.remove(listener);
      listener?.destroy();
    }
  }

  /// El audio del fichero desde [from] hasta [until], a medida que llega.
  Stream<List<int>> _read(int from, int until) async* {
    final reader = await file.open();
    try {
      await reader.setPosition(from);
      var at = from;
      while (at < until) {
        // Antes de leer: lo que llegue mientras tanto también cuenta.
        final news = _news.future;
        final ended = _whole || _error != null;
        final bytes = await reader.read(min(until - at, 64 * 1024));
        if (bytes.isNotEmpty) {
          at += bytes.length;
          yield bytes;
        } else if (ended) {
          throw _error ??
              FileSystemException('acaba antes de lo que dice', file.path);
        } else {
          await news;
        }
      }
    } finally {
      await reader.close();
    }
  }
}
