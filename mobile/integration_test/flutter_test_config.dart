import 'dart:async';

import '../test/flutter_test_config.dart' as unit;

/// Las pruebas del teléfono llevan la misma barrera que las del ordenador: sin rutas al Worker y sin salida hacia
/// producción. Lo que Android baja por su cuenta (el reproductor, sin pasar por Dart) no pasa por ella: ahí la garantía es que
/// cada prueba usa una biblioteca cuyas direcciones son de 127.0.0.1.
Future<void> testExecutable(FutureOr<void> Function() testMain) =>
    unit.testExecutable(testMain);
