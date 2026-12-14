import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'library_store.dart' show kLibraryBase;

// Dirección del API (ADR-0029), igual que la web (frontend/web/js/api-config.js). Las peticiones a /api/subir,
// /api/editar y /api/portadas van al Worker de Cloudflare «reminiscencia-api» si [kWorkerApiBase] tiene su dirección,
// y si no (o si el Worker no responde) al respaldo por [kLibraryBase]. Nota histórica (2026-12-14): antes ese
// respaldo iba a otro proveedor retirado; desde entonces [kLibraryBase] apunta también al propio Worker en
// reminiscencia.cometia.es, así que el camino «antiguo» y el «nuevo» caen hoy en el mismo origen. Se conserva
// el fallback en el código para APKs ya instaladas en las que `kWorkerApiBase` quedó vacía.

/// ÚNICO SITIO QUE HAY QUE CAMBIAR si cambia la dirección del Worker: su dirección, sin barra final. Desde ADR-0034
/// es el dominio propio, donde el mismo Worker sirve también la web ([kLibraryBase]). Vacía = todo por
/// [kLibraryBase].
const String kWorkerApiBase = 'https://reminiscencia.cometia.es';

/// Trozo de /api/subir: 4 MB en el respaldo (admite 4,5 MB por petición) y 32 MB en el Worker. Los mismos valores
/// que FALLBACK_CHUNK_BYTES y WORKER_CHUNK_BYTES de la web (lo comprueba test/api_config_test.dart). El nombre
/// `kVercelChunkBytes` se conserva por compatibilidad: antes el respaldo iba a las funciones de Vercel. Hoy va
/// también al Worker vía `kLibraryBase`, pero el límite sigue siendo el mismo porque algunas APK antiguas aún lo usan.
const int kVercelChunkBytes = 4 * 1024 * 1024;
const int kWorkerChunkBytes = 32 * 1024 * 1024;

/// Cabecera que el Worker pone en todas sus respuestas: sin ella, la respuesta no es suya (página de error, etc.).
const String kWorkerHeader = 'x-reminiscencia-api';

/// Tiempo para preguntar a /api/salud antes de subir.
const Duration kWorkerProbeTimeout = Duration(seconds: 4);

/// Tras un fallo del Worker, cuánto tiempo se va directamente al respaldo por [kLibraryBase]
/// (antes Vercel, hoy el propio Worker vía dominio cometia.es) antes de volver a probarlo.
const Duration kRetryWorkerAfter = Duration(minutes: 5);

/// Base válida del Worker (https, o http local; sin barra final ni ruta), o '' si no hay.
String normalizeApiBase(String value) {
  var text = value.trim();
  while (text.endsWith('/')) {
    text = text.substring(0, text.length - 1);
  }
  if (text.isEmpty) return '';
  final uri = Uri.tryParse(text);
  if (uri == null || !uri.hasAuthority || uri.host.isEmpty) return '';
  final local = uri.host == 'localhost' || uri.host == '127.0.0.1';
  if (uri.scheme != 'https' && !(local && uri.scheme == 'http')) return '';
  if (uri.path.isNotEmpty || uri.hasQuery || uri.hasFragment) return '';
  return uri.origin;
}

/// Destino de la subida de un archivo entero. Los trozos del Worker son de 32 MB; el respaldo por
/// [kLibraryBase] (antes Vercel, hoy el mismo Worker vía cometia.es) sigue usando 4 MB porque las APK
/// 1.4.x ≤ 1.4.48 heredaron esa cifra y se mantiene por compatibilidad.
class UploadRoute {
  const UploadRoute({
    required this.endpoint,
    required this.chunkBytes,
    required this.worker,
  });

  final Uri endpoint;
  final int chunkBytes;
  final bool worker;

  /// Ruta de respaldo: va por [kLibraryBase] con trozos de 4 MB. Conserva el nombre `vercel` por compatibilidad
  /// con el código existente; desde 2026-12-14 ese camino llega al propio Worker en cometia.es por un redirect
  /// 301 permanente, así que el respaldo funciona igual pero ya no sale del Worker.
  static final UploadRoute vercel = UploadRoute(
    endpoint: Uri.parse('${kLibraryBase}api/subir'),
    chunkBytes: kVercelChunkBytes,
    worker: false,
  );
}

/// Rutas del API con respaldo por [kLibraryBase] (antes Vercel, hoy también el Worker).
class ApiRoutes {
  ApiRoutes({
    String base = kWorkerApiBase,
    DateTime Function()? clock,
    this.probeTimeout = kWorkerProbeTimeout,
  }) : base = normalizeApiBase(base),
       _clock = clock ?? DateTime.now;

  /// Dirección del Worker ('' si no hay).
  final String base;
  final Duration probeTimeout;
  final DateTime Function() _clock;
  DateTime? _downUntil;

  /// True si ahora mismo se usaría el Worker.
  bool get usesWorker =>
      base.isNotEmpty &&
      (_downUntil == null || !_clock().isBefore(_downUntil!));

  void _markDown() => _downUntil = _clock().add(kRetryWorkerAfter);

  /// Base del audio público por el Worker (ADR-0031): `<base>/` (después va `audio/<id>.opus`), o '' si no hay Worker
  /// o está marcado como caído. Sale de [base] (por defecto [kWorkerApiBase]): la dirección no se repite.
  String get audioBase => usesWorker ? '$base/' : '';

  /// El Worker no ha respondido al pedirle audio (red, tiempo agotado o una respuesta que no es suya): durante
  /// [kRetryWorkerAfter] el audio y el API van directamente al respaldo por [kLibraryBase]. Un 404 suyo NO cuenta
  /// como caída.
  void reportWorkerFailure() {
    if (base.isNotEmpty) _markDown();
  }

  /// [path] ('/api/…') por el camino de respaldo. Conserva el nombre `vercelUri` por compatibilidad con el código
  /// existente; hoy apunta a [kLibraryBase] (= reminiscencia.cometia.es, el propio Worker).
  Uri vercelUri(String path) => Uri.parse(
    '$kLibraryBase${path.startsWith('/') ? path.substring(1) : path}',
  );

  /// [path] ('/api/…') en el Worker.
  Uri workerUri(String path) => Uri.parse('$base$path');

  static bool isWorkerResponse(http.Response response) =>
      response.headers.containsKey(kWorkerHeader);

  static Future<http.Response> _request(
    http.Client client,
    String method,
    Uri uri, {
    Map<String, String>? headers,
    Object? body,
    required Duration timeout,
  }) {
    final Future<http.Response> future = method == 'GET'
        ? client.get(uri, headers: headers)
        : client.post(uri, headers: headers, body: body);
    return future.timeout(timeout);
  }

  /// Solo el Worker: lanza si no está configurado, no responde o la respuesta no es suya (y lo marca caído).
  Future<http.Response> workerOnly(
    http.Client client,
    String method,
    String path, {
    Map<String, String>? headers,
    Object? body,
    Duration timeout = const Duration(seconds: 20),
  }) async {
    if (!usesWorker) throw StateError('Sin Worker.');
    try {
      final response = await _request(
        client,
        method,
        workerUri(path),
        headers: headers,
        body: body,
        timeout: timeout,
      );
      if (!isWorkerResponse(response)) {
        throw StateError('La respuesta no es del Worker.');
      }
      return response;
    } catch (_) {
      _markDown();
      rethrow;
    }
  }

  /// Envía por el Worker y, si no responde (red, tiempo agotado o una respuesta que no es suya), repite por el
  /// camino de respaldo ([kLibraryBase]); y durante [kRetryWorkerAfter] va directamente al respaldo. Un error del
  /// propio Worker (con su cabecera) se respeta.
  Future<http.Response> send(
    http.Client client,
    String method,
    String path, {
    Map<String, String>? headers,
    Object? body,
    Duration timeout = const Duration(seconds: 60),
  }) async {
    if (usesWorker) {
      try {
        return await workerOnly(
          client,
          method,
          path,
          headers: headers,
          body: body,
          timeout: timeout,
        );
      } catch (_) {
        // Se repite en Vercel.
      }
    }
    return _request(
      client,
      method,
      vercelUri(path),
      headers: headers,
      body: body,
      timeout: timeout,
    );
  }

  /// Dónde subir el próximo archivo: el Worker si responde a /api/salud, si no el respaldo ([UploadRoute.vercel]).
  Future<UploadRoute> uploadRoute(http.Client client) async {
    if (!usesWorker) return UploadRoute.vercel;
    try {
      final response = await workerOnly(
        client,
        'GET',
        '/api/salud',
        timeout: probeTimeout,
      );
      final json = jsonDecode(utf8.decode(response.bodyBytes));
      if (response.statusCode == 200 && json is Map && json['ok'] == true) {
        return UploadRoute(
          endpoint: workerUri('/api/subir'),
          chunkBytes: kWorkerChunkBytes,
          worker: true,
        );
      }
      _markDown();
    } catch (_) {
      // Worker caído o lento: Vercel.
    }
    return UploadRoute.vercel;
  }
}

/// Rutas comunes de la app (con [kWorkerApiBase]). No es final solo para las pruebas: test/flutter_test_config.dart la
/// cambia por unas sin Worker, para que ninguna prueba hable con el Worker real.
ApiRoutes apiRoutes = ApiRoutes();
