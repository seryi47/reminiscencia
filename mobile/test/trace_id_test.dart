// Tests del módulo de observabilidad (lib/trace_id.dart, sección 11 del user).
import 'package:flutter_test/flutter_test.dart';
import 'package:reminiscencia/trace_id.dart';

void main() {
  group('newTraceId', () {
    test('devuelve 16 caracteres hex en minúscula', () {
      for (var i = 0; i < 20; i++) {
        final id = newTraceId();
        expect(id, matches(RegExp(r'^[0-9a-f]{16}$')));
      }
    });

    test('cada llamada genera un id distinto', () {
      final ids = <String>{};
      for (var i = 0; i < 100; i++) {
        ids.add(newTraceId());
      }
      expect(ids.length, 100, reason: 'ningún par repetido en 100 iteraciones');
    });
  });

  group('traceHeader', () {
    test('devuelve mapa con exactamente X-Trace-Id', () {
      final headers = traceHeader('deadbeefcafebabe');
      expect(headers, {'X-Trace-Id': 'deadbeefcafebabe'});
    });

    test('se puede spread con otros headers', () {
      final merged = {
        ...traceHeader('1234567890abcdef'),
        'Content-Type': 'application/json',
      };
      expect(merged['X-Trace-Id'], '1234567890abcdef');
      expect(merged['Content-Type'], 'application/json');
    });
  });

  test('kTraceHeader es el nombre canónico', () {
    expect(kTraceHeader, 'X-Trace-Id');
  });

  test('traceLog no lanza con cualquier combinación de parámetros', () {
    // dart:developer.log no produce output en tests; la prueba es que no explote.
    traceLog('abcdef1234567890', 'mensaje normal');
    traceLog('abcdef1234567890', 'con error', level: 900, error: Exception('fallo'));
    traceLog('abcdef1234567890', 'con stack', level: 1000, stackTrace: StackTrace.current);
  });
}
