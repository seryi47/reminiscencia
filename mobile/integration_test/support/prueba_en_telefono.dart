import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:reminiscencia/error_log.dart';

/// Errores sin dueño que llegan con su prueba ya acabada: tienen que ser ninguno (`tearDownAll`).
final List<Object> strayErrors = [];

/// Una prueba en su propia zona, con todo creado dentro. Un error suelto la hace fallar, pero al final: si se cortara a
/// medias, seguiría corriendo por detrás y estropearía la siguiente. Los avisos de descarga cortada que deja just_audio
/// ([isCutStream]) no cuentan: que la canción siga sonando es justo lo que se prueba.
void phoneTest(
  String name,
  Future<void> Function() body, {
  Duration timeout = const Duration(minutes: 2),
}) => test(name, () {
  final done = Completer<void>();
  final loose = <(Object, StackTrace)>[];
  runZonedGuarded(
    () => body().then((_) {
      if (loose.isEmpty) {
        done.complete();
      } else {
        done.completeError(loose.first.$1, loose.first.$2);
      }
    }, onError: done.completeError),
    (error, stack) {
      if (isCutStream(error)) {
        debugPrint('PRUEBA · descarga cortada (aviso suelto de just_audio)');
      } else if (done.isCompleted) {
        strayErrors.add(error);
      } else {
        loose.add((error, stack));
      }
    },
  );
  return done.future;
}, timeout: Timeout(timeout));

/// Espera a que se cumpla [ok] y dice cuánto ha tardado. Si no llega, falla contando cómo está todo ([state]).
Future<Duration> waitUntil(
  String what,
  bool Function() ok, {
  required String Function() state,
  Duration within = const Duration(seconds: 10),
}) async {
  final watch = Stopwatch()..start();
  while (!ok()) {
    if (watch.elapsed > within) fail('no ha pasado en $within: $what · ${state()}');
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
  debugPrint('PRUEBA · $what: ${watch.elapsedMilliseconds} ms');
  return watch.elapsed;
}
