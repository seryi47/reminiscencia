/// Foreground Service para descargas de YouTube (2026-12-20).
///
/// Por qué existe: el solo WakeLock (wakelock_plus) basta en Android «limpio», pero no en One UI
/// (Samsung) ni en MIUI (Xiaomi), que con la pantalla apagada pueden matar el proceso tras unos
/// minutos aunque tenga un wake lock. Un Foreground Service con notificación persistente y
/// `foregroundServiceType=dataSync` es inmune a Doze mientras esté vivo, así que lo arrancamos
/// desde `youtube_results.dart` en cuanto empieza la PRIMERA descarga activa y lo paramos cuando
/// termina la última (mismo contador que el WakeLock, uno encima del otro).
///
/// El `TaskHandler` es un stub vacío: no hacemos nada en el isolate del servicio. El servicio
/// existe únicamente para que Android deje el proceso vivo; la descarga de verdad sigue corriendo
/// en el isolate principal de Flutter.
library;

import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';
import 'package:flutter_foreground_task/flutter_foreground_task.dart';

/// Puntos de override para que los tests no llamen al plugin nativo (no hay implementación en el
/// binding de pruebas → `MissingPluginException`). Idéntico patrón que `wakelockToggle` en
/// `ui/youtube_results.dart`.
typedef YoutubeForegroundStart = Future<void> Function();
typedef YoutubeForegroundStop = Future<void> Function();

YoutubeForegroundStart startYoutubeForegroundTask = _defaultStart;
YoutubeForegroundStop stopYoutubeForegroundTask = _defaultStop;

/// Punto de entrada del isolate del servicio. **No** se puede encapsular: Android llama a esta
/// función por nombre desde el proceso del Foreground Service. Por eso va con `@pragma('vm:entry-point')`
/// y es de top-level.
@pragma('vm:entry-point')
void reminiscenciaYoutubeTaskCallback() {
  FlutterForegroundTask.setTaskHandler(_YoutubeDownloadsTaskHandler());
}

/// Handler vacío: Android solo necesita que el servicio esté vivo para que el proceso resista Doze.
/// El trabajo real (polling al Worker, descarga del WAV, subida) sigue en el isolate principal.
class _YoutubeDownloadsTaskHandler extends TaskHandler {
  @override
  Future<void> onStart(DateTime timestamp, TaskStarter starter) async {}

  @override
  void onRepeatEvent(DateTime timestamp) {}

  @override
  Future<void> onDestroy(DateTime timestamp, bool isTimeout) async {}
}

/// Inicializa el canal de comunicación y la configuración del Foreground Service. Idempotente:
/// se puede llamar varias veces sin efectos raros. Se llama una vez al arranque desde `main.dart`.
void initYoutubeForegroundTask() {
  if (!_isAndroid) return;
  FlutterForegroundTask.initCommunicationPort();
  FlutterForegroundTask.init(
    androidNotificationOptions: AndroidNotificationOptions(
      channelId: 'reminiscencia_youtube_downloads',
      channelName: 'Descargas de YouTube',
      channelDescription:
          'Mantiene las descargas de YouTube activas con la pantalla apagada.',
      channelImportance: NotificationChannelImportance.LOW,
      priority: NotificationPriority.LOW,
      onlyAlertOnce: true,
    ),
    iosNotificationOptions: const IOSNotificationOptions(
      showNotification: false,
      playSound: false,
    ),
    foregroundTaskOptions: ForegroundTaskOptions(
      // No necesitamos un reloj periódico: el trabajo lo lleva el isolate principal.
      eventAction: ForegroundTaskEventAction.nothing(),
      autoRunOnBoot: false,
      allowWakeLock: true,
      allowWifiLock: false,
    ),
  );
}

Future<void> _defaultStart() async {
  if (!_isAndroid) return;
  // Si ya está corriendo (otra descarga en curso), reiniciar actualiza la notificación; si no, arranca.
  if (await FlutterForegroundTask.isRunningService) {
    await FlutterForegroundTask.restartService();
    return;
  }
  await FlutterForegroundTask.startService(
    serviceId: 4201,
    serviceTypes: const [ForegroundServiceTypes.dataSync],
    notificationTitle: 'Reminiscencia',
    notificationText: 'Descargando canciones',
    callback: reminiscenciaYoutubeTaskCallback,
  );
}

Future<void> _defaultStop() async {
  if (!_isAndroid) return;
  if (!await FlutterForegroundTask.isRunningService) return;
  await FlutterForegroundTask.stopService();
}

/// `Platform.isAndroid` lanza en web; comprobamos primero `kIsWeb` para no romper si algún día la
/// app se compila a web (hoy no se hace, pero los tests importan este fichero).
bool get _isAndroid {
  if (kIsWeb) return false;
  return Platform.isAndroid;
}
