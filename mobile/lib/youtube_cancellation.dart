import 'dart:async';

import 'app_error.dart';

/// Con esto se detiene a medias lo que se está bajando de YouTube.
class YoutubeImportCancellation {
  final Completer<void> _cancelled = Completer<void>();

  bool get isCancelled => _cancelled.isCompleted;

  Future<void> get whenCancelled => _cancelled.future;

  void cancel() {
    if (!isCancelled) _cancelled.complete();
  }

  void throwIfCancelled() {
    if (isCancelled) {
      throw const AppException('Se detuvo el seguimiento de la conversión.');
    }
  }
}
