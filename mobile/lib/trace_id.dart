import 'dart:developer' as developer;
import 'dart:math';

/// Observabilidad con trace-id (sección 11 del user, 2026-12-22). Cada acción del user (iniciar
/// descarga YT, subir canción, editar catálogo, reproducir, reconocer) crea un `traceId` de
/// 16 hex y lo propaga como `X-Trace-Id` en TODAS las peticiones HTTP de esa operación. El Worker
/// lo lee del request y lo mete en `[trace=…]` al principio de cada `console.log` del request. La
/// respuesta también trae `X-Trace-Id`, así que el cliente puede leerlo y mostrarlo al user junto
/// a un error para que el soporte lo correlacione con los logs del Worker.
///
/// `_random` es `Random.secure()`: la entropía del traceId no es sensible pero conviene que sea
/// imprevisible para evitar colisiones casuales.

const _hex = '0123456789abcdef';
final Random _random = Random.secure();

/// 16 caracteres hex (64 bits). Mismo formato que `worker/src/trace.js`.
String newTraceId() {
  final buf = StringBuffer();
  for (var i = 0; i < 8; i++) {
    final byte = _random.nextInt(256);
    buf.write(_hex[byte >> 4]);
    buf.write(_hex[byte & 0x0f]);
  }
  return buf.toString();
}

/// Cabecera a añadir a una petición HTTP. Pasar con spread:
/// ```
/// headers: {...traceHeader(traceId), 'Content-Type': 'application/json'}
/// ```
Map<String, String> traceHeader(String traceId) => {'X-Trace-Id': traceId};

/// Log con prefijo `[trace=xxxx]`. `level` sigue la convención `dart:developer`:
///   500 = info, 700 = warn, 900 = error, 1000 = fatal.
void traceLog(String traceId, String message, {int level = 500, Object? error, StackTrace? stackTrace}) {
  developer.log(
    '[trace=$traceId] $message',
    name: 'reminiscencia',
    level: level,
    error: error,
    stackTrace: stackTrace,
  );
}

/// Nombre canónico del header, para evitar variantes de capitalización.
const String kTraceHeader = 'X-Trace-Id';
