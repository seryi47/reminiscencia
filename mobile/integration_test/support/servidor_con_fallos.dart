import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

/// Cómo falla el servidor con una canción.
enum Fault {
  /// No la tiene: 404.
  missing,

  /// La biblioteca falla: 503.
  unavailable,

  /// Acepta la conexión y no contesta nunca.
  hang,

  /// Empieza a mandarla y corta la conexión a la mitad.
  cut,

  /// Empieza a mandarla y a la mitad deja de mandar datos, sin cerrar la conexión (cobertura mala, cambio de red).
  stall,

  /// Solo tiene el primer cuarto; a lo demás contesta 503, menos al trozo final, que se pide al preparar. Con los otros fallos la
  /// canción no llega a sonar o tiene otra dirección: con este suena un cuarto y se queda sin datos sonando.
  quarter,
}

/// Lo último de una canción que Android pide al prepararla, para saber cuánto dura (`DefaultOggSeeker`, media3 1.4.1).
const int _lastPage = 65307;

/// Biblioteca de mentira dentro del propio teléfono: sirve audio con rangos, como el Worker, y falla cuando la prueba quiere.
/// Escucha en 127.0.0.1, el único destino sin cifrar que admite la app (`network_security_config.xml`).
class FaultyServer {
  FaultyServer._(this._server) : base = Uri.parse('http://127.0.0.1:${_server.port}/') {
    _server.listen((request) => unawaited(_serve(request)));
  }

  static Future<FaultyServer> start() async =>
      FaultyServer._(await HttpServer.bind(InternetAddress.loopbackIPv4, 0));

  final HttpServer _server;

  /// Su dirección. Sigue siendo la misma después de [close]: entonces rechaza las conexiones, como sin red.
  final Uri base;

  /// Audio de cada canción, por id.
  final Map<String, Uint8List> files = {};

  /// Canciones que fallan, y cómo.
  final Map<String, Fault> faults = {};

  /// Lo que tarda en contestar a cada petición.
  Duration delay = Duration.zero;

  /// Peticiones atendidas: «MÉTODO id código». Con 0, no se contestó.
  final List<String> log = [];

  final List<Socket> _stalled = [];

  Future<void> close() async {
    for (final socket in _stalled) {
      socket.destroy();
    }
    await _server.close(force: true);
  }

  Future<void> _serve(HttpRequest request) async {
    final id = request.uri.pathSegments.last.replaceAll('.opus', '');
    final response = request.response;
    void note(int status) => log.add('${request.method} $id $status');
    try {
      if (delay > Duration.zero) await Future<void>.delayed(delay);
      final body = files[id];
      final fault = faults[id];
      if (fault == Fault.hang) {
        note(0);
        return;
      }
      if (fault == Fault.unavailable) {
        note(503);
        response.statusCode = 503;
        await response.close();
        return;
      }
      if (body == null || fault == Fault.missing) {
        note(404);
        response.statusCode = 404;
        await response.close();
        return;
      }
      response.headers
        ..set(HttpHeaders.contentTypeHeader, 'audio/ogg')
        ..set(HttpHeaders.acceptRangesHeader, 'bytes');
      var from = 0;
      var to = body.length;
      final range = RegExp(r'bytes=(\d+)-(\d*)')
          .firstMatch(request.headers.value(HttpHeaders.rangeHeader) ?? '');
      if (range != null) {
        from = int.parse(range.group(1)!);
        final end = range.group(2)!;
        if (end.isNotEmpty) to = int.parse(end) + 1;
        if (to > body.length) to = body.length;
      }
      final quarter = body.length ~/ 4;
      if (fault == Fault.quarter && from >= quarter && from < body.length - _lastPage) {
        note(503);
        response.statusCode = 503;
        await response.close();
        return;
      }
      if (range != null) {
        response
          ..statusCode = 206
          ..headers.set(
            HttpHeaders.contentRangeHeader,
            'bytes $from-${to - 1}/${body.length}',
          );
      }
      note(response.statusCode);
      response.contentLength = to - from;
      if (request.method == 'HEAD') {
        await response.close();
        return;
      }
      final end = switch (fault) {
        Fault.cut || Fault.stall => from + (to - from) ~/ 2,
        Fault.quarter when from < quarter => quarter,
        _ => to,
      };
      if (end < to) {
        final socket = await response.detachSocket();
        socket.add(Uint8List.sublistView(body, from, end));
        await socket.flush();
        if (fault == Fault.stall) {
          _stalled.add(socket);
        } else {
          socket.destroy();
        }
        return;
      }
      response.add(Uint8List.sublistView(body, from, to));
      await response.close();
    } catch (_) {
      // El reproductor corta cuando ya no necesita más.
    }
  }
}
