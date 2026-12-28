import 'dart:async';

/// La red como la ve el reproductor. Igual que connectivity_plus en Android (`ConnectivityBroadcastReceiver.onListen`), a quien
/// se pone a escuchar le dice en el acto cómo está, aunque no haya cambiado nada; después, cada cambio.
class FakeNetwork {
  final StreamController<bool> _changes = StreamController<bool>.broadcast();

  bool _online = true;
  bool get online => _online;

  /// Vuelve o se va la red, y se avisa a quien escuche.
  set online(bool value) {
    _online = value;
    _changes.add(value);
  }

  /// Las veces que alguien se ha puesto a escuchar.
  int watches = 0;

  Future<bool> isOnline() async => _online;

  Stream<bool> changes() => Stream<bool>.multi((listener) {
    watches += 1;
    listener.add(_online);
    final sub = _changes.stream.listen(listener.add);
    listener.onCancel = sub.cancel;
  });
}
