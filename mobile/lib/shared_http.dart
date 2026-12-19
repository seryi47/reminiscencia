import 'package:http/http.dart' as http;

/// Cliente HTTP único para toda la app.
///
/// Cada `http.Client()` mantiene su propio pool de conexiones TCP; con 13+
/// ficheros creando el suyo, perdíamos reutilización de keep-alive, dobles
/// handshakes TLS y RAM extra. Compartiendo uno solo: menos batería, menos
/// latencia en la segunda llamada al mismo host, menos sockets abiertos.
///
/// Los tests inyectan su propio `http.Client` (MockClient), así que el default
/// `client ?? http.Client()` se sustituye por `client ?? sharedHttpClient`
/// sin tocar ningún test.
final http.Client sharedHttpClient = http.Client();
