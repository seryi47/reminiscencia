import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/api_config.dart';
import 'package:reminiscencia/auth_store.dart';
import 'package:reminiscencia/local_audio.dart';

/// AuthStore en memoria.
class MemoryAuth implements AuthStore {
  MemoryAuth([this.value = 'clave-de-prueba']);

  String value;

  @override
  Future<String> read() async => value;

  @override
  Future<void> write(String value) async => this.value = value.trim();

  @override
  Future<void> clear() async => value = '';

  @override
  Future<Map<String, String>> withAuth([Map<String, String>? headers]) async =>
      {...?headers, 'X-Actor': 'apk', if (value.isNotEmpty) 'X-Auth': value};
}

/// Conversor falso: el audio que escribe depende del título, así cada canción tiene su propia suma.
class TitleConverter implements AudioConverter {
  final List<String> titles = [];

  @override
  Future<ConvertedAudio> convert({
    required String inputPath,
    required String outputPath,
    required String title,
  }) async {
    titles.add(title);
    final bytes = utf8.encode('opus de $title');
    await File(outputPath).writeAsBytes(bytes);
    return ConvertedAudio(
      durationS: 7,
      channels: 2,
      bitrate: kBitrateStereo,
      bytes: bytes.length,
    );
  }

  @override
  Future<void> cancel() async {}
}

/// El Worker tal como lo ve la APK al subir y publicar (ADR-0059), con un almacén de verdad en memoria: solo publica lo que
/// encuentra donde se le dice y con la suma que se le dice. Así una petición con el id de subida equivocado falla aquí en vez
/// de darse por buena (el de verdad lo busca además por su contenido; aquí, solo si no se le dice ningún sitio).
class FakeWorker {
  FakeWorker({this.password = 'clave-de-prueba'});

  /// La que tiene que llegar en X-Auth para firmar y para publicar.
  final String password;

  /// Contenido del bucket privado, por clave (`entrada/<id>/<nombre>`). Lo publicado se quita.
  final Map<String, List<int>> inbox = {};

  /// Lo que la app dijo de cada subida directa al pedir la firma, por id (`title`, `artist`, `album`).
  final Map<String, Map<String, Object?>> details = {};

  /// Canciones del catálogo, por id, y su audio en el bucket público.
  final Map<String, Map<String, Object?>> songs = {};
  final Map<String, List<int>> audio = {};

  /// Peticiones recibidas («POST /api/buzon/publish»…) y cuerpos de las de publicar.
  final List<String> log = [];
  final List<Map<String, Object?>> published = [];

  /// Si no es null, `/api/buzon/publish` contesta esto (o lanza el error) en vez de publicar.
  FutureOr<http.Response?> Function(int attempt)? onPublish;

  /// False: la subida directa no está configurada (503) y se envía por trozos.
  bool presigned = true;

  /// True: no hay forma de llegar al servidor.
  bool unreachable = false;

  /// True: la próxima publicación se hace, pero su respuesta se pierde por el camino.
  bool loseReply = false;

  int _uploads = 0;
  int _publishes = 0;

  late final http.Client client = MockClient(_reply);

  int count(String request) => log.where((entry) => entry == request).length;

  /// Veces que se ha enviado un audio, por el camino que sea.
  int get sends =>
      log.where((e) => e.startsWith('PUT ')).length + count('POST /api/subir');

  Map<String, Object?> get lastPublished =>
      ((published.last['songs']! as List).single as Map).cast<String, Object?>();

  static http.Response json(int status, Map<String, Object?> body, [Map<String, String>? headers]) =>
      http.Response.bytes(
        utf8.encode(jsonEncode(body)),
        status,
        headers: {'content-type': 'application/json; charset=utf-8', ...?headers},
      );

  /// `source` de lo que ha puesto en el catálogo el servidor por su cuenta (ver [reconcile]).
  static const _bySelf = 'reconciler-orphan';

  /// Lo que hace el servidor a los 10 minutos con lo que nadie ha publicado (worker/src/reconciler.js): lo publica con los
  /// datos que llegaron con la firma o, si no los hay, con el nombre del fichero.
  void reconcile() {
    for (final MapEntry(key: path, value: bytes) in {...inbox}.entries) {
      final [_, uploadId, name] = path.split('/');
      final sha = '${sha256.convert(bytes)}';
      final id = 'S${sha.substring(0, 16)}';
      final known = details[uploadId];
      audio[id] ??= bytes;
      songs[id] ??= {
        'id': id,
        'title': known?['title'] ?? name,
        'artist': known?['artist'] ?? '',
        'sha256': sha,
        'source': _bySelf,
      };
      inbox.remove(path);
    }
  }

  Future<http.Response> _reply(http.Request request) async {
    log.add('${request.method} ${request.url.path}');
    if (unreachable) throw const SocketException('Failed host lookup');
    const locked = {'/api/upload/presign', '/api/upload/complete', '/api/buzon/publish'};
    if (locked.contains(request.url.path) && request.headers['X-Auth'] != password) {
      return json(401, {'ok': false, 'error': 'Falta o no coincide X-Auth.'});
    }
    switch (request.url.path) {
      case '/api/salud':
        return json(200, {'ok': true}, {kWorkerHeader: '1'});
      case '/api/upload/presign':
        if (!presigned) return json(503, {'ok': false, 'error': 'sin configurar'});
        final body = (jsonDecode(request.body) as Map).cast<String, Object?>();
        // El id de la carpeta lo pone el Worker: no es ninguno que conozca la app. Y el nombre, limpio: no sirve de título.
        final uploadId = 'almacen-${++_uploads}';
        final name = '${body['filename']}'
            .trim()
            .replaceAll(RegExp('[^A-Za-z0-9._-]+'), '-')
            .replaceAll(RegExp(r'^-+|-+$'), '');
        final key = 'entrada/$uploadId/$name';
        if ('${body['title'] ?? ''}'.isNotEmpty) {
          details[uploadId] = {
            for (final field in ['title', 'artist', 'album']) field: ?body[field],
          };
        }
        return json(200, {
          'ok': true,
          'mode': 'simple',
          'uploadUrl': 'https://almacen.test/$key',
          'r2Key': key,
        });
      case '/api/upload/complete':
        final key = (jsonDecode(request.body) as Map)['r2Key'];
        return inbox.containsKey(key)
            ? json(200, {'ok': true})
            : json(404, {'ok': false, 'error': 'no está'});
      case '/api/subir':
        final id = request.headers['X-Subida-Id']!;
        final name = Uri.decodeComponent(request.headers['X-Nombre-Archivo']!);
        inbox['entrada/$id/$name'] = request.bodyBytes;
        return json(200, {'ok': true, 'ruta': 'r', 'nombre': name});
      case '/api/buzon/publish':
        _publishes += 1;
        published.add((jsonDecode(request.body) as Map).cast<String, Object?>());
        final forced = await onPublish?.call(_publishes);
        if (forced != null) return forced;
        final reply = _publish();
        if (loseReply) {
          loseReply = false;
          throw const SocketException('Connection reset by peer');
        }
        return reply;
    }
    if (request.method == 'PUT') {
      inbox[request.url.path.substring(1)] = request.bodyBytes;
      return http.Response('', 200);
    }
    return http.Response('', 404);
  }

  http.Response _publish() {
    final song = lastPublished;
    final sha = song['sha256']! as String;
    final id = 'S${sha.substring(0, 16)}';
    final present = songs[id];
    if (present == null) {
      final key = song['r2_key'];
      final uploadId = song['upload_id'];
      final anywhere = key == null && uploadId == null;
      final found = inbox.entries
          .where((e) => anywhere || e.key == key || e.key.startsWith('entrada/$uploadId/'))
          .where((e) => '${sha256.convert(e.value)}' == sha)
          .firstOrNull;
      if (found == null) {
        return json(424, {
          'ok': false,
          'code': 'audio_missing',
          'error': 'No encuentro el audio de «${song['title']}».',
        });
      }
      audio[id] = found.value;
      inbox.remove(found.key);
    }
    // La que puso el servidor por su cuenta se queda con los datos de la app; una repetición no cambia nada.
    final status = present == null ? 'added' : (present['source'] == _bySelf ? 'enriched' : 'existing');
    if (status != 'existing') {
      songs[id] = {'id': id, 'title': song['title'], 'artist': song['artist'] ?? '', 'sha256': sha};
    }
    return json(200, {
      'ok': true,
      'version': songs.length,
      'event': {'kind': 'buzon', status: [songs[id]]},
      'songs': [
        {'id': id, 'title': songs[id]!['title'], 'artist': songs[id]!['artist'], 'status': status},
      ],
    });
  }
}
