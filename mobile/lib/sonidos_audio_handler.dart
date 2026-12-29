import 'dart:async';
import 'dart:io';
import 'dart:math' as math;

import 'package:audio_service/audio_service.dart';
import 'package:audio_session/audio_session.dart';
import 'package:flutter/foundation.dart';
import 'package:just_audio/just_audio.dart';

import 'app_error.dart';
import 'covers.dart';
import 'library_store.dart';
import 'network.dart';
import 'opus_file.dart';
import 'playback.dart';
import 'playback_plan.dart';
import 'song.dart';
import 'youtube_audio_source.dart';

/// Configuración del servicio de audio (notificación y servicio en primer plano).
///
/// En una pausa de verdad el servicio sale de primer plano y suelta el bloqueo de CPU
/// (`androidStopForegroundOnPause: true`). Lo que no se publica como pausa es una interrupción pasajera (una
/// llamada): ver [SonidosAudioHandler]. Mantener el primer plano en toda pausa no sirve: audio_service solo lo suelta
/// al pausar o al destruirse el servicio, y mientras la app está abierta el servicio sigue enlazado, así que tras
/// parar quedaría en primer plano y con el bloqueo de CPU sin fin (comprobado en el emulador).
const AudioServiceConfig kAudioServiceConfig = AudioServiceConfig(
  androidNotificationChannelId: 'es.orbitalabs.reminiscencia.audio',
  androidNotificationChannelName: 'Reproducción',
  androidNotificationOngoing: true,
  androidStopForegroundOnPause: true,
  // Sin un `androidNotificationIcon` explícito, audio_service busca `drawable/audio_service_notification`;
  // como no existe en `res/drawable/`, muchos launchers caen a la vista compacta (mini-bloque sin portada en
  // la pantalla de bloqueo). Apuntar al launcher hace que Android muestre el `MediaStyle` grande con portada
  // en la pantalla de bloqueo y en el shade. 2026-12-22.
  androidNotificationIcon: 'mipmap/ic_launcher',
);

/// Tiempo sin sonar (en pausa, al acabar la cola o tras un error sin salida) tras el que se cierra el reproductor,
/// su servicio y su notificación.
const Duration kIdleStopAfter = Duration(minutes: 15);

/// Si una canción que llega por la red se queda esperando datos este tiempo sin avanzar, se reintenta desde
/// el mismo punto; hasta [kStallMaxRetries] veces antes de saltar. Igual que la web (`STALL_TIMEOUT_MS`/
/// `STALL_MAX_RETRIES`, js/player.js). No se aplica a las canciones que suenan desde un fichero del teléfono.
const Duration kStallTimeout = Duration(seconds: 20);
const int kStallMaxRetries = 2;

/// Espera máxima de una búsqueda (siguiente, anterior, saltar a un punto): just_audio no la da por acabada si la
/// canción de destino falla, y la orden no debe quedarse colgada.
const Duration kSeekWait = Duration(seconds: 5);

/// Lo que se espera a una canción atascada en sus últimos segundos antes de pasar a la siguiente (ADR-0060). Android no da
/// por lista una canción a la que le quedan menos de 5 s (10 tras un parón; ver `bufferForPlayback`) hasta tener también el
/// principio de la siguiente, y si esa no llega no da error: se queda cargando sin fin.
const Duration kTailWait = Duration(seconds: 4);

/// Esperas entre reintentos de una canción que no llega aunque hay red: la biblioteca falla o no responde (ADR-0060).
/// Gastadas todas, se pasa a la siguiente.
const List<Duration> kRetryDelays = [
  Duration(seconds: 2),
  Duration(seconds: 4),
  Duration(seconds: 8),
];

/// Canciones seguidas que pueden fallar antes de dejar de probar con las que no están guardadas: con la biblioteca caída
/// no se recorre la cola entera una a una.
const int kMaxFailedInARow = 3;

/// Lo que se insiste con una canción que no llega, desde su primer fallo. Un servidor que acepta la conexión y no contesta gasta
/// [kStallTimeout] en cada intento: sin este tope, darla por perdida costaba varios minutos de «Cargando audio…».
const Duration kGiveUpAfter = Duration(seconds: 45);

/// Si la canción ha avanzado esto desde su último fallo, el siguiente es otro incidente y vuelve a tener todos sus intentos.
const Duration kRecoveredAfter = Duration(seconds: 10);

/// Código con el que just_audio avisa de que una carga se ha cancelado porque llega otra (`ERROR_ABORT` en su parte de
/// Android). No es un fallo de la canción.
const int kLoadAbortedCode = 10000000;

/// Tope de realce de volumen (dB) para los temas flojos (ADR-0046): por encima, el realzador de Android empieza a
/// distorsionar. Los `gain_db` reales de la biblioteca no pasan de ~+8, así que rara vez se toca este límite.
const double kMaxBoostDb = 12;

/// Estado que se publica al servicio de audio. Mientras haya una cola activa nunca se publica `idle`: para
/// audio_service, `idle` significa «parar el servicio» (stopSelf), y un error que se está reintentando o saltando
/// (just_audio queda en `idle` tras cualquier error) cerraría el servicio en primer plano mientras la música sigue.
/// Con la reproducción pedida se publica `buffering`; en pausa, `ready`. Durante una interrupción pasajera
/// ([suspended]), `buffering`: la música espera para seguir.
AudioProcessingState serviceProcessingState(
  ProcessingState state, {
  required bool active,
  required bool playing,
  bool suspended = false,
}) {
  if (suspended && active) return AudioProcessingState.buffering;
  if (state == ProcessingState.idle && active) {
    return playing
        ? AudioProcessingState.buffering
        : AudioProcessingState.ready;
  }
  return AudioProcessingState.values.byName(state.name);
}

/// Si el reproductor está sonando de verdad (o preparándose para sonar enseguida). En pausa, al acabar la cola o
/// parado tras un error, no: es cuando corre el cierre por inactividad.
bool isAudiblyPlaying({
  required bool playing,
  required ProcessingState state,
}) =>
    playing &&
    (state == ProcessingState.ready ||
        state == ProcessingState.buffering ||
        state == ProcessingState.loading);

/// Una canción de la cola y un punto de ella.
class _Spot {
  const _Spot(this.index, this.position);

  final int index;
  final Duration position;
}

/// Reproductor en segundo plano con controles del sistema y el contrato [PlaybackPort] para la interfaz.
///
/// Interrupciones (llamadas, avisos de navegación): las atiende este handler, no just_audio. Una interrupción
/// pasajera (pérdida transitoria del foco de audio) para el sonido pero no se publica como pausa: para el servicio
/// sigue «sonando» (esperando), así no sale de primer plano y, al acabar la llamada, sigue sin tener que volver a
/// entrar en primer plano desde segundo plano, algo que Android 12+ prohíbe (ForegroundServiceStartNotAllowedException,
/// que audio_service se traga: la música seguía sin servicio ni bloqueo de CPU y el sistema mataba la app). Una
/// pérdida definitiva del foco, desenchufar los auriculares o pausar a mano son pausas de verdad.
/// Si la canción está guardada se reproduce desde el fichero local; si no, se transmite
/// y se guarda mientras suena (LockCachingAudioSource), así la siguiente vez funciona sin conexión.
/// Al abrir la app no hay nada cargado: la cola se prepara cuando el usuario toca una canción.
class SonidosAudioHandler extends BaseAudioHandler
    with QueueHandler, SeekHandler
    implements PlaybackPort {
  SonidosAudioHandler(
    this._store, {
    CoverCache? covers,
    AudioPlayer? player,
    bool configureSession = true,
    this.idleStopAfter = kIdleStopAfter,
    this.stallTimeout = kStallTimeout,
    this.tailWait = kTailWait,
    this.seekWait = kSeekWait,
    this.retryDelays = kRetryDelays,
    this.giveUpAfter = kGiveUpAfter,
    Timer Function(Duration delay, void Function() run)? retryTimer,
    Future<bool> Function()? isOnline,
    Stream<bool> Function()? connectivityChanges,
    // ignore: prefer_initializing_formals
  })  : _covers = covers,
        _retryTimer = retryTimer ?? Timer.new,
        _isOnline = isOnline ?? hasAnyConnection,
        _connectivityChanges = connectivityChanges ?? connectionChanges {
    // Normalización de volumen (ADR-0046): el realzador de Android SUBE los temas flojos (setTargetGain en dB, >1.0 real);
    // los fuertes se BAJAN con setVolume. Las interrupciones las atiende el handler (ver la clase), no just_audio.
    _loudness = AndroidLoudnessEnhancer();
    _player = player ??
        AudioPlayer(
          handleInterruptions: false,
          audioPipeline: AudioPipeline(androidAudioEffects: [_loudness]),
          // 2026-12-25: subimos el buffer del ExoPlayer a 180 s (defaults just_audio: 50 s). Canciones largas
          // (>10 min, p. ej. álbumes completos importados) con red fluctuante disparaban rebuffers que, en
          // Opus VBR, a veces resincronizan la posición a un punto cercano y el usuario percibe «salto».
          // 180 s a ~128 kbps = ~3 MB por canción retenidos en RAM; aceptable para una app de música.
          // bufferForPlayback sube a 5 s para arrancar con más margen; después del rebuffer 10 s.
          audioLoadConfiguration: AudioLoadConfiguration(
            androidLoadControl: AndroidLoadControl(
              minBufferDuration: const Duration(seconds: 180),
              maxBufferDuration: const Duration(seconds: 180),
              bufferForPlaybackDuration: const Duration(seconds: 5),
              bufferForPlaybackAfterRebufferDuration: const Duration(seconds: 10),
              backBufferDuration: const Duration(seconds: 30),
            ),
          ),
        );
    unawaited(_loudness.setEnabled(true));
    // Todas las subs se guardan en `_playerSubs` para cancelarlas en dispose() (ADR-0036
    // ampliado 2026-12-20). Antes las 7 subs retenían al handler indefinidamente via el
    // closure, lo cual en tests dejaba timers/handlers vivos entre tests y en producción
    // impedía liberar el handler si alguna vez se cerrara la app sin matar el proceso.
    _playerSubs.add(_player.playbackEventStream.listen(_onPlaybackEvent));
    // just_audio 0.10 da los errores por errorStream (ya no por el onError de playbackEventStream).
    _playerSubs.add(_player.errorStream.listen(_onPlayerError));
    // Duración real del fichero: detecta una canción DESCARGADA truncada (acaba mucho antes de lo que dice el catálogo)
    // para re-descargarla en vez de que suene a medias y auto-avance (ADR-0046).
    _playerSubs.add(_player.durationStream.listen(_onDuration));
    _playerSubs.add(_player.playingStream.listen((_) => _broadcastState()));
    // Aleatorio, repetir y saltos de posición (por ejemplo, al repetir una canción) cambian lo que se ve.
    _playerSubs.add(_player.shuffleModeEnabledStream.listen((_) => _broadcastState()));
    _playerSubs.add(_player.loopModeStream.listen((_) => _broadcastState()));
    _playerSubs.add(_player.positionDiscontinuityStream.listen((_) => _broadcastState()));
    _playerSubs.add(_player.currentIndexStream.listen(_onIndex));
    if (configureSession) unawaited(_configureSession());
  }

  /// Subscripciones a los streams del AudioPlayer (ver constructor). Se cancelan en dispose().
  final List<StreamSubscription<Object?>> _playerSubs = [];

  final LibraryStore _store;

  /// Cierre por inactividad ([kIdleStopAfter]); en pruebas, más corto.
  final Duration idleStopAfter;

  /// Vigilante de parones de la red ([kStallTimeout]); en pruebas, más corto.
  final Duration stallTimeout;

  /// Plazo de una canción atascada en sus últimos segundos ([kTailWait]); en pruebas, más corto.
  final Duration tailWait;

  /// Espera máxima de una búsqueda ([kSeekWait]); en pruebas, más corta.
  final Duration seekWait;

  /// Esperas entre reintentos de una canción que no llega ([kRetryDelays]) y el temporizador que las cuenta; en pruebas, uno
  /// que se dispara a mano.
  final List<Duration> retryDelays;
  final Timer Function(Duration delay, void Function() run) _retryTimer;

  /// Lo que se insiste con una canción que no llega ([kGiveUpAfter]); en pruebas, menos.
  final Duration giveUpAfter;

  /// Portadas guardadas: la notificación usa el fichero local (file://), nunca descarga por su cuenta.
  final CoverCache? _covers;
  late final AudioPlayer _player;

  /// Realzador de volumen de Android (ADR-0046): sube los temas flojos (ganancia positiva en dB). Se crea siempre; solo se
  /// engancha al pipeline cuando el handler crea su propio AudioPlayer (en pruebas se inyecta un reproductor falso).
  late final AndroidLoudnessEnhancer _loudness;
  final ValueNotifier<NowPlaying> _now = ValueNotifier<NowPlaying>(
    NowPlaying.none,
  );
  final ValueNotifier<PlaybackProgress> _progress =
      ValueNotifier<PlaybackProgress>(PlaybackProgress.zero);
  final ValueNotifier<String?> _error = ValueNotifier<String?>(null);

  // Cola cargada. Vacía hasta que el usuario toca una canción y otra vez vacía tras stop().
  List<String> _queueIds = const [];
  List<Song> _queueSongs = const [];
  // La lista que tiene de verdad el reproductor: hasta que se le pasa la nueva, sigue teniendo la de antes.
  List<Song>? _loadedSongs;
  // Fichero de cada canción (null en YouTube) y si su fuente actual es ese fichero (si no, llega por la red).
  List<File?> _queueFiles = const [];
  List<bool> _fromFile = const [];
  // Dirección de audio en uso por canción transmitida y las ya probadas en esta cola (ADR-0031).
  final Map<String, Uri> _streamUris = <String, Uri>{};
  final Map<String, Set<Uri>> _sourcesTried = <String, Set<Uri>>{};
  // Fuente que transmite y guarda cada canción, reutilizada en cada recarga: just_audio registra cada fuente nueva en su
  // servidor local y no la quita nunca, y dos fuentes de la misma canción escribirían a la vez en su mismo fichero
  // temporal. Por lo mismo, las que ya han empezado a descargar se conservan al cambiar de cola.
  final Map<String, _SavingSource> _streamSources = <String, _SavingSource>{};

  /// Canciones de la cola que han fallado al sonar. El reproductor tiene cargada la fuente que falló: para volver a ellas
  /// hay que cargar de nuevo, no basta con buscarlas.
  final Set<String> _failed = <String>{};

  /// De ellas, las que se transmitían. Sus siguientes intentos van directos de la red al reproductor de Android, que tiene
  /// sus propios plazos y reintentos: la descarga que guarda no los tiene, y una conexión muerta la deja esperando sin fin.
  final Set<String> _direct = <String>{};

  /// Canciones cuyo audio no tiene la biblioteca (404): no se vuelven a probar solas en esta cola.
  final Set<String> _missing = <String>{};
  /// La canción de la cola que viene de YouTube (ADR-0021), con cómo pedir su audio cada vez que hay que cargarla. No está en la
  /// biblioteca.
  ({String id, AudioSource Function() source})? _youtube;

  /// Hay una cola cargada y no se ha parado. Solo entonces se protege el servicio de un `idle` pasajero.
  bool _active = false;

  /// Parada por una interrupción pasajera (una llamada); sigue sola al acabar. Para el servicio y la interfaz sigue
  /// sonando.
  bool _suspended = false;

  /// El usuario ha pedido que suene y todavía se está preparando, o esperando para reintentar. Para el servicio y la
  /// interfaz ya cuenta como sonando («Cargando audio…»).
  bool _starting = false;

  /// Número de la última carga de fuentes: un error de una carga anterior ya no se atiende.
  int _loadSeq = 0;

  /// Carga cuyo fallo ya se está atendiendo: just_audio avisa dos veces del mismo (errorStream y el final de la carga).
  int _handledSeq = -1;

  /// Adónde tiene que llegar el reproductor, mientras no esté ahí: esa canción se está cargando, se está saltando a ella, espera
  /// para volver a probarla o la ha cortado un error. Hasta que llega, just_audio da otra cosa (la canción de antes, la primera de
  /// la lista o el punto en el que se pulsó «Reproducir»), y de eso no pueden fiarse ni lo que se ve, ni «Siguiente», ni la
  /// recuperación de un error (ADR-0060). Null: está donde él dice.
  _Spot? _target;

  /// Se está cargando una lista en el reproductor. Esa espera ya tiene su propio plazo ([_load]).
  bool _loading = false;

  /// La última carga que se le pidió al reproductor, mientras no haya terminado, bien o mal.
  Future<Object?>? _unfinished;

  /// La búsqueda en marcha (siguiente, anterior, tocar otra de la lista o mover la barra), hasta que llega.
  _Spot? _seekingTo;

  /// Hay quien está llevando el reproductor a [_target]. Si no, hay que volver a cargar.
  bool get _moving => _loading || _seekingTo != null;

  /// La canción actual y por dónde va: adonde va el reproductor o, si no va a ninguna parte, donde está.
  int? get _index => _target?.index ?? _player.currentIndex;
  Duration get _position => _target?.position ?? _player.position;

  /// El último aviso con la canción sonando, para saber por dónde iba si se corta ([_noteCut]).
  PlaybackEvent? _sounding;

  /// Número de la última orden del usuario (tocar una canción, siguiente, parar…). Una orden que espera turno y ya no es la
  /// última no se hace.
  int _order = 0;

  @override
  int get playOrders => _playOrders;
  int _playOrders = 0;

  /// Se completa cuando el usuario manda otra cosa: lo que se estuviera esperando para la canción anterior se deja.
  Completer<void> _superseded = Completer<void>();

  int? _lastIndex;
  Timer? _idleStop;
  Timer? _stall;
  Duration _stallFrom = Duration.zero;
  Timer? _tail;
  int _stallRetries = 0;

  /// Reintento del fichero local de la canción actual antes de descartarlo (análogo a [_stallRetries], ADR-0046).
  bool _fileRetried = false;

  /// Siguiente reintento de la canción actual ([retryDelays]) y cuántos van.
  Timer? _retry;
  int _retries = 0;

  /// Última canción que falló y en qué punto, para distinguir un fallo que sigue de otro nuevo ([kRecoveredAfter]), y el tiempo
  /// que lleva fallando ([giveUpAfter]).
  String? _failedId;
  Duration _failedAt = Duration.zero;
  final Stopwatch _trouble = Stopwatch();

  /// Canciones que han fallado seguidas, sin que sonara ninguna en medio, y a cuál se saltó por el último fallo.
  final Set<String> _failedRun = <String>{};
  int? _skippedTo;

  /// La última canción que ha tocado el usuario: sin conexión, esa se espera; a las que llega sola la cola, no.
  String? _chosenId;

  /// Canciones cacheadas ya detectadas como truncadas y re-transmitidas (una vez cada una, para no entrar en bucle).
  final Set<String> _truncatedHandled = <String>{};

  /// Canciones cacheadas ya borradas+re-transmitidas por fichero corrupto (una vez cada una; evita el bucle del hallazgo
  /// MEDIO-4 si el borrado no quita el fichero o el re-stream vuelve a cachear algo defectuoso).
  final Set<String> _corruptHandled = <String>{};

  /// Comprobación de conexión y escucha de cambios de conectividad (ADR-0036/0046): cuando una canción transmitida se
  /// para por falta de cobertura, en vez de saltar a la siguiente se ESPERA y se reanuda sola al volver la red.
  final Future<bool> Function() _isOnline;
  final Stream<bool> Function() _connectivityChanges;
  bool _waitingForNetwork = false;
  StreamSubscription<bool>? _connectivitySub;

  /// Coalesce de `playbackEventStream` (ADR-0036 ampliado 2026-12-20): ese stream es el
  /// firehose de just_audio (decenas de eventos por segundo durante la carga de una canción y
  /// al hacer seek). Cada broadcast publica el estado al servicio nativo (binder Android), al
  /// mediaItem y a notificadores — es la fuente dominante de IPC/CPU en reposo musical. La
  /// bandera agrupa las llamadas del mismo tick en una sola microtask. Los demás streams
  /// (playing, shuffle, loop, positionDiscontinuity) publican síncronos para que los tests y
  /// la respuesta a `handleInterruption`/`togglePlayPause` no observen latencia.
  bool _broadcastScheduled = false;

  Future<void> _serial = Future<void>.value();

  @override
  ValueListenable<NowPlaying> get nowPlaying => _now;

  @override
  ValueListenable<PlaybackProgress> get progress => _progress;

  @override
  ValueListenable<String?> get playbackError => _error;

  @override
  Set<String> get queueSongIds => _queueIds.toSet();

  Future<void> _configureSession() async {
    try {
      final session = await AudioSession.instance;
      await session.configure(const AudioSessionConfiguration.music());
      session.interruptionEventStream.listen(handleInterruption);
      session.becomingNoisyEventStream.listen((_) => handleBecomingNoisy());
    } catch (error) {
      _reportError(error);
    }
  }

  /// Si suena para el usuario: sonando de verdad, preparándose para sonar o parada por una interrupción pasajera.
  bool get _playingForUser => _player.playing || _suspended || _starting;

  /// La cola está cargada en el reproductor y se puede buscar en ella. Parado tras un error o cargando, just_audio ignora
  /// las búsquedas; y una carga recién pedida tarda en llegar a Android: hasta entonces buscaría en la lista de antes.
  bool get _seekable =>
      identical(_loadedSongs, _queueSongs) &&
      !_loading &&
      _unfinished == null &&
      _player.processingState != ProcessingState.idle &&
      _player.processingState != ProcessingState.loading;

  /// Interrupción del foco de audio (ver la clase). Pasajera (`pause`): se para sin publicarlo como pausa y sigue
  /// al acabar. Definitiva (`unknown`): pausa de verdad. Atenuar (`duck`): Android baja el volumen solo.
  @visibleForTesting
  void handleInterruption(AudioInterruptionEvent event) {
    if (event.begin) {
      switch (event.type) {
        case AudioInterruptionType.pause:
          if (_player.playing || _starting) {
            // Antes de pausar: la pausa se publica ya como «suspendida», nunca como pausa.
            _suspended = true;
            unawaited(_guardQuiet(_player.pause));
          }
        case AudioInterruptionType.unknown:
          if (_playingForUser) {
            _stopWanting();
            unawaited(_guardQuiet(_player.pause));
            _broadcastState();
          }
        case AudioInterruptionType.duck:
          break;
      }
      return;
    }
    if (event.type == AudioInterruptionType.pause && _suspended) {
      // play() marca playing antes de volver: el servicio nunca ve una pausa entre medias.
      unawaited(_resume());
      _broadcastState();
    }
  }

  /// Auriculares desenchufados: pausa de verdad.
  @visibleForTesting
  void handleBecomingNoisy() {
    if (!_playingForUser) return;
    _stopWanting();
    unawaited(_guardQuiet(_player.pause));
    _broadcastState();
  }

  /// En qué canción está el reproductor. just_audio lo repite en cada aviso de reproducción, y mientras no llega a [_target]
  /// sigue dando el índice de antes: esos no cuentan, o el título volvería un momento atrás.
  void _onIndex(int? index) {
    final target = _target;
    if (target != null && index != target.index) return;
    if (index != null) _showSong(index);
    // Otra canción: los reintentos por parón y por fichero vuelven a estar disponibles, su espera empieza de cero y el aviso
    // de la anterior sobra (menos al saltar por un fallo: ese aviso cuenta por qué se ha saltado).
    if (index != _lastIndex) {
      _stall?.cancel();
      _stall = null;
      _stallRetries = 0;
      _fileRetried = false;
      if (index != _skippedTo) _error.value = null;
    }
    _lastIndex = index;
    _publish();
  }

  /// Las operaciones de cola se ejecutan una detrás de otra, para que dos toques seguidos no se pisen.
  Future<T> _exclusive<T>(Future<T> Function() operation) {
    final run = _serial.then((_) => operation());
    _serial = run.then<void>((_) {}, onError: (Object error) {});
    return run;
  }

  /// El reproductor de debajo, para que las pruebas en el teléfono vean si suena de verdad.
  @visibleForTesting
  AudioPlayer get player => _player;

  /// Espera a que acaben las operaciones de cola en marcha y las que ellas encadenen.
  @visibleForTesting
  Future<void> idle() async {
    Future<void> last;
    do {
      last = _serial;
      await last;
      await Future<void>.delayed(Duration.zero);
    } while (!identical(last, _serial));
  }

  /// El usuario manda otra cosa: la carga, los reintentos, la espera de red y la recuperación de la canción anterior dejan
  /// de contar, y también lo que se dijera de ella. Sin esto, una canción que no llega tenía ocupada la cola de órdenes y tocar
  /// otra no hacía nada (ADR-0060). Devuelve el número de la orden, para no hacerla si cuando le toca ya hay otra más nueva.
  int _takeOver() {
    _loadSeq += 1;
    _stopWaiting();
    // El cierre por inactividad vuelve a contar desde ahora: no puede llegar con la orden a medias.
    _idleStop?.cancel();
    _idleStop = null;
    _error.value = null;
    _retries = 0;
    _failedRun.clear();
    _skippedTo = null;
    _seekingTo = null;
    final previous = _superseded;
    _superseded = Completer<void>();
    previous.complete();
    return _order += 1;
  }

  /// Espera [work], salvo que el usuario mande otra cosa mientras tanto: entonces devuelve null sin esperar más.
  Future<T?> _unlessSuperseded<T>(Future<T> work) =>
      Future.any<T?>([work, _superseded.future.then((_) => null)]);

  /// Deja de esperar, a la red o al siguiente reintento.
  void _stopWaiting() {
    _retry?.cancel();
    _retry = null;
    _waitingForNetwork = false;
    _connectivitySub?.cancel();
    _connectivitySub = null;
  }

  /// Ya no se quiere que suene (pausa de verdad): ni al acabar una llamada, ni al terminar de prepararse, ni al volver la red.
  void _stopWanting() {
    if (_waiting) _error.value = null; // decía que seguiría sola
    _suspended = false;
    _starting = false;
    _stopWaiting();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Cola y fuentes

  /// Prepara [songs] como cola, empezando por [initialIndex] (la canción tocada se prepara primero: sin red, una
  /// primera canción no guardada ya no impide oír la tocada). Un fallo de la canción inicial al prepararse no
  /// rompe la cola: lo atiende el camino de error (otra dirección, o saltar a la siguiente que pueda sonar).
  Future<bool> _loadQueue(List<Song> songs, int initialIndex) async =>
      await _putQueue(songs, initialIndex) &&
      // Cola nueva: se baraja de nuevo (si el aleatorio está activo); las recargas posteriores conservan el orden.
      await _setSources(initialIndex, Duration.zero, freshShuffle: true);

  /// Pone [songs] en pantalla como cola, con la canción [initialIndex] cargando. Falta darle las fuentes al reproductor. Devuelve
  /// false si mientras tanto se ha pedido otra cosa. [youtube]: la que no está en la biblioteca, si hay alguna.
  Future<bool> _putQueue(
    List<Song> songs,
    int initialIndex, {
    ({String id, AudioSource Function() source})? youtube,
  }) async {
    if (songs.isEmpty) {
      throw const AppException('La biblioteca no tiene canciones.');
    }
    final asked = _order;
    final files = <File?>[];
    for (final song in songs) {
      // Las canciones locales (ADR-0013) tienen su fichero en `audio` y nunca se transmiten. La de YouTube nunca se guarda.
      files.add(
        song.id == youtube?.id
            ? null
            : song.local
            ? File(song.audio)
            : await _store.audioFile(song),
      );
    }
    final initial = songs[initialIndex];
    if (initial.local && !await files[initialIndex]!.exists()) {
      throw AppException(
        'Falta el archivo de «${initial.title}». Bórrala de la lista y vuelve a añadirla.',
      );
    }
    await _awaitCover(initial);
    // Desde aquí, todo seguido. Si se ha pedido otra cosa mientras se esperaba, la cola tiene que seguir como estaba: con ella ya
    // cambiada, dos toques seguidos dejaban en pantalla una canción de la lista anterior, o ninguna.
    if (asked != _order) return false;
    final items = songs
        .map(
          (song) => MediaItem(
            id: song.id,
            title: song.title,
            artist: song.artist.isEmpty ? null : song.artist,
            album: song.id == youtube?.id ? 'YouTube' : 'Reminiscencia',
            // De un vídeo puede no saberse hasta que carga.
            duration: song.id == youtube?.id && song.durationS == 0
                ? null
                : Duration(milliseconds: (song.durationS * 1000).round()),
            artUri: _artUriOf(song),
          ),
        )
        .toList();
    _cancelTimers();
    _youtube = youtube;
    _queueSongs = songs;
    _queueIds = [for (final song in songs) song.id];
    _queueFiles = files;
    // Se recalcula en _setSources; se fija aquí con la longitud correcta para no dejar una ventana en la que
    // _fromFile tenga distinta longitud que _queueSongs (evita un RangeError).
    _fromFile = List<bool>.filled(songs.length, false);
    _resetAttempts();
    // Otra cola: deja de esperar red de la canción anterior (si no, al volver la red recargaría la nueva sin querer).
    _stopWaiting();
    _active = true;
    _target = _Spot(initialIndex, Duration.zero);
    queue.add(items);
    mediaItem.add(items[initialIndex]);
    _fillArtwork(initialIndex);
    // También la barra: la lista tarda en llegar al reproductor, y hasta entonces seguía avanzando la de la canción de antes.
    _broadcastState();
    return true;
  }

  /// Espera un poco a la portada de la canción tocada, para que la notificación y la pantalla de bloqueo salgan ya con ella: sin
  /// portada, Android enseña la notificación compacta (2026-12-22). Si tarda más, la pone después [_fillArtwork].
  Future<void> _awaitCover(Song song) async {
    final covers = _covers;
    final cover = song.cover;
    if (covers == null || cover == null || covers.fileFor(cover) != null) return;
    await _unlessSuperseded(
      covers
          .ensure(cover)
          .timeout(const Duration(milliseconds: 300), onTimeout: () => false),
    );
  }

  /// Cola nueva o sin cola: olvida todo lo probado con las canciones de la anterior. Solo se conservan las fuentes que ya
  /// están descargando su canción (ver [_streamSources]); si ya acabaron, la canción suena desde el fichero.
  void _resetAttempts() {
    _streamUris.clear();
    _streamSources.removeWhere((id, source) => !source.downloading);
    _sourcesTried.clear();
    _truncatedHandled.clear();
    _corruptHandled.clear();
    _failed.clear();
    _direct.clear();
    _missing.clear();
    _failedRun.clear();
    _skippedTo = null;
    _failedId = null;
    _retries = 0;
    _fileRetried = false;
  }

  /// Olvida lo probado con una canción: su siguiente intento empieza otra vez por la primera dirección.
  void _forgetAttempts(String id) {
    _sourcesTried.remove(id);
    _streamUris.remove(id);
    _missing.remove(id);
    _fileRetried = false;
  }

  /// Fuente de la canción [index] de la cola: su fichero si ya está en el teléfono (aunque se descargara después de
  /// cargar la cola), o la transmisión que la guarda mientras suena.
  Future<(AudioSource, bool fromFile)> _sourceFor(int index) async {
    final song = _queueSongs[index];
    final youtube = _youtube;
    if (youtube != null && youtube.id == song.id) {
      return (youtube.source(), false);
    }
    final file = _queueFiles[index]!;
    if (song.local || await file.exists()) {
      // Una local sin fichero falla al llegar a ella y se salta.
      return (AudioSource.file(file.path, tag: song.id) as AudioSource, true);
    }
    final uri = _streamUris[song.id] ??= _store.audioUri(song);
    (_sourcesTried[song.id] ??= <Uri>{}).add(uri);
    final saving = _streamSources[song.id];
    // Tras un fallo, directa de la red al reproductor. También si hay una descarga suya parada o de otra versión del audio:
    // una segunda descarga escribiría a la vez en el mismo fichero temporal.
    if (_direct.contains(song.id) ||
        (saving != null && (saving.stalled || saving.uri != uri))) {
      return (AudioSource.uri(uri, tag: song.id) as AudioSource, false);
    }
    if (saving != null) return (saving as AudioSource, false);
    // Transmite y guarda a la vez. Si al pedirla el fichero ya está completo, lo sirve desde el disco sin red.
    final source = _SavingSource(uri, file: file, tag: song.id);
    _streamSources[song.id] = source;
    return (source as AudioSource, false);
  }

  /// (Re)carga todas las fuentes de la cola, comprobando de nuevo qué está guardado, y prepara [index] en
  /// [position]. Es también la forma de recuperarse de un error: tras un error just_audio queda parado y solo una
  /// carga nueva lo vuelve a preparar. Devuelve false si la canción [index] no se pudo preparar (ya se está
  /// atendiendo el error) o si el usuario ha mandado otra cosa mientras tanto.
  ///
  /// La espera siempre acaba: una dirección que acepta la conexión y no contesta cuenta como un fallo a los [stallTimeout].
  /// [again]: es la segunda vez que se pide, porque la primera la cortó el propio reproductor.
  Future<bool> _setSources(
    int index,
    Duration position, {
    bool freshShuffle = false,
    bool again = false,
  }) async {
    final asked = _order;
    // Antes el bucle hacía `await` SECUENCIAL de `_sourceFor(i)` sobre 500 canciones (cada una hacía un `stat()` de
    // disco) → 200-500 ms antes de sonar al abrir un álbum. Con `Future.wait` se lanzan en paralelo (el disk I/O es
    // concurrent-friendly) y baja a ~50-100 ms (ADR-0049).
    final pairs = await Future.wait(
      List.generate(_queueSongs.length, (i) => _sourceFor(i)),
    );
    if (asked != _order) return false;
    final sources = <AudioSource>[for (final (s, _) in pairs) s];
    final fromFile = <bool>[for (final (_, f) in pairs) f];
    _fromFile = fromFile;
    _stallRetries = 0;
    // Conservar el orden aleatorio entre recargas (reintento, parón, reconexión): si no, just_audio lo RE-BARAJA en
    // cada setAudioSources y las canciones ya escuchadas vuelven a salir enseguida (ADR-0046). Solo se baraja de nuevo
    // al empezar una cola nueva (freshShuffle, desde _loadQueue) o cuando el usuario activa el aleatorio (setShuffle).
    ShuffleOrder? order;
    if (!freshShuffle && _player.shuffleModeEnabled) {
      final current = _player.shuffleIndices;
      if (current.length == sources.length) {
        order = _StableShuffleOrder(List<int>.of(current));
      }
    }
    final seq = ++_loadSeq;
    Object failure;
    try {
      if (!await _load(sources, index: index, position: position, order: order)) {
        return false;
      }
      _failed.remove(_queueSongs[index].id);
      return true;
    } on PlayerInterruptedException catch (error) {
      debugPrint('reproductor: carga interrumpida: $error');
      // Si la ha sustituido otra, no es un fallo. Si no, la ha cortado el propio just_audio, que se desactiva al recibir el error
      // de la canción de antes: hay que volver a pedirla, o se quedaría «cargando» sin que nadie cargara nada.
      if (asked != _order || seq != _loadSeq) return false;
      if (!again) {
        return _setSources(
          index,
          position,
          freshShuffle: freshShuffle,
          again: true,
        );
      }
      failure = error;
    } on PlayerException catch (error) {
      // La canción inicial no se pudo preparar: se atiende como cualquier error (errorStream también lo avisa; el
      // número de carga evita atenderlo dos veces).
      failure = error;
    } on TimeoutException {
      _abandonDownload(index);
      failure = const AppException('la red no responde');
    }
    debugPrint('reproductor: no se pudo preparar «${_titleAt(index)}»: $failure');
    unawaited(_exclusive(() => _recover(index, seq, failure, from: position)));
    return false;
  }

  /// Le pasa [sources] al reproductor y espera a que la canción [index] quede lista, como mucho [stallTimeout] (si no,
  /// TimeoutException). Devuelve false si mientras tanto el usuario ha mandado otra cosa.
  ///
  /// Si la carga anterior sigue sin terminar, antes suelta el reproductor. just_audio no empieza otra carga hasta que acaba
  /// la primera de cada reproductor nativo, y la de un servidor que acepta la conexión y no contesta no acaba nunca: sin
  /// esto, ninguna canción volvía a sonar hasta cerrar la app (ADR-0060; visto en Android, el reproductor simulado lo
  /// escondía).
  Future<bool> _load(
    List<AudioSource> sources, {
    int index = 0,
    Duration position = Duration.zero,
    ShuffleOrder? order,
  }) async {
    final asked = _order;
    final spot = _target = _Spot(index, position);
    _loadedSongs = _queueSongs;
    _loading = true;
    _seekingTo = null;
    var ready = false;
    try {
      if (_unfinished != null) {
        // Al soltarlo deja de sonar, pero se sigue queriendo que suene: ni la interfaz ni el servicio deben ver una pausa.
        if (_player.playing) _starting = true;
        await _guardQuiet(() => _player.stop().timeout(seekWait));
        if (asked != _order) return false;
      }
      final load = _player.setAudioSources(
        sources,
        initialIndex: index,
        initialPosition: position,
        shuffleOrder: order,
      );
      _unfinished = load;
      void finished() {
        if (!identical(_unfinished, load)) return;
        _unfinished = null;
        // Ya no la esperaba nadie, y puede que el reproductor no dé más avisos: hay que mirar si ha llegado ([_settle]).
        if (!_loading) _broadcastState();
      }

      unawaited(
        load.then((_) => finished(), onError: (Object _) => finished()),
      );
      ready =
          await _unlessSuperseded(
            load.then((_) => true),
          ).timeout(stallTimeout) ??
          false;
    } finally {
      _loading = false;
    }
    if (ready) _arrive(spot);
    return ready;
  }

  /// El reproductor ya está en [spot]: vuelve a mandar lo que diga él. Hay que publicarlo aquí, porque puede que no dé más avisos.
  void _arrive(_Spot spot) {
    if (!identical(_target, spot)) return;
    _target = null;
    _broadcastState();
  }

  /// Lo mismo, cuando ha llegado sin que nadie lo estuviera llevando: ha vuelto la red, o ha terminado una carga que ya no esperaba
  /// nadie.
  void _settle() {
    final target = _target;
    if (target != null &&
        !_moving &&
        _unfinished == null &&
        identical(_loadedSongs, _queueSongs) &&
        _player.processingState == ProcessingState.ready &&
        _player.currentIndex == target.index) {
      _target = null;
    }
  }

  /// La descarga de la canción [index] no avanza y tampoco da error. No se puede cortar desde aquí: se deja estar, y los
  /// siguientes intentos van por otro camino.
  void _abandonDownload(int index) {
    if (index < 0 || index >= _queueSongs.length) return;
    final id = _queueSongs[index].id;
    _streamSources[id]?.stalled = true;
    _direct.add(id);
  }

  String _titleAt(int index) =>
      index >= 0 && index < _queueSongs.length ? _queueSongs[index].title : '';

  Uri? _artUriOf(Song song) {
    final file = _covers?.fileFor(song.cover);
    return file == null ? null : Uri.file(file.path);
  }

  /// Enseña la canción [index] de la cola (título, artista y portada) y le pone su volumen (ADR-0046).
  void _showSong(int index) {
    final items = queue.value;
    if (!_active || index < 0) return;
    if (index < items.length) {
      // Solo si cambia algo (la canción o su portada): cada vez que se publica, Android rehace la notificación.
      if (!identical(mediaItem.value, items[index])) mediaItem.add(items[index]);
      _fillArtwork(index);
    }
    if (index < _queueSongs.length) _applyGain(_queueSongs[index]);
  }

  /// Si la canción que suena tiene portada pero aún no está guardada, la descarga una vez y la pone
  /// en la notificación. Si mientras tanto cambió de canción, no toca nada.
  void _fillArtwork(int index) {
    final covers = _covers;
    if (covers == null ||
        index >= _queueSongs.length ||
        index >= queue.value.length) {
      return;
    }
    final song = _queueSongs[index];
    final cover = song.cover;
    final item = queue.value[index];
    if (cover == null || item.id != song.id || item.artUri != null) return;
    unawaited(
      covers.ensure(cover).then((ok) {
        final art = ok ? _artUriOf(song) : null;
        if (art == null) return;
        final items = [...queue.value];
        final at = items.indexWhere((item) => item.id == song.id);
        if (at < 0) return;
        items[at] = items[at].copyWith(artUri: art);
        queue.add(items);
        if (mediaItem.value?.id == song.id) mediaItem.add(items[at]);
      }),
    );
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Errores, parones y recuperación

  /// Cada aviso de reproducción de just_audio.
  void _onPlaybackEvent(PlaybackEvent event) {
    _noteCut();
    final sounding =
        _player.playing &&
        event.processingState == ProcessingState.ready &&
        _player.processingState == ProcessingState.ready;
    _sounding = sounding ? event : null;
    _broadcastStateThrottled();
  }

  /// Se ha acabado la lista, sin repetir: se para y vuelve al principio de la canción, como la web. just_audio sigue diciendo que
  /// suena, y si se le pide que suene no hace nada: el botón se quedaba en «Pausar» y luego «Reproducir» no servía (comprobado en
  /// Android).
  void _stopAtEnd() {
    final index = _player.currentIndex;
    if (!_active ||
        index == null ||
        _target != null ||
        _moving ||
        !identical(_loadedSongs, _queueSongs)) {
      return;
    }
    _target = _Spot(index, Duration.zero);
    _stopWanting();
    unawaited(_guardQuiet(_player.pause));
  }

  /// Si un error ha parado la canción que sonaba, apunta por dónde iba. Al pararse, just_audio vuelve a dar la posición de la última
  /// vez que arrancó, saltó o se pausó: la barra se iba al principio y la canción empezaba de nuevo (comprobado en Android).
  void _noteCut() {
    final last = _sounding;
    if (last == null || _player.processingState != ProcessingState.idle) return;
    _sounding = null;
    final index = last.currentIndex;
    if (!_active ||
        _target != null ||
        index == null ||
        index != _player.currentIndex || // la que ha fallado es otra, a la que acababa de pasar la lista
        !identical(_loadedSongs, _queueSongs)) {
      return;
    }
    final elapsed =
        DateTime.now().difference(last.updateTime) * _player.speed;
    var position = last.updatePosition;
    if (elapsed > Duration.zero) position += elapsed;
    // No ha podido sonar más de lo que tenía cargado. Sin saber cuánto dura la canción, just_audio no da bien ese dato.
    final limit = last.bufferedPosition;
    if (last.duration != null &&
        limit >= last.updatePosition &&
        position > limit) {
      position = limit;
    }
    _target = _Spot(index, position);
  }

  void _onPlayerError(PlayerException error) {
    if (error.code == kLoadAbortedCode) return;
    _noteCut(); // el error puede llegar antes que el aviso de que se ha parado
    final index = error.index ?? _index;
    if (index == null) return;
    final seq = _loadSeq;
    unawaited(_exclusive(() => _recover(index, seq, error)));
  }

  /// Una canción DESCARGADA (de la web) cuyo fichero dura mucho menos de lo que dice el catálogo está truncada/corrupta:
  /// sonaría a medias y auto-avanzaría (parece un «salto»). Se borra y se re-transmite una vez (no entra en bucle). No
  /// toca las subidas propias (`song.local`), que no se pueden re-descargar.
  void _onDuration(Duration? duration) {
    final index = _player.currentIndex;
    if (index == null || !_truncated(index, duration)) return;
    final seq = _loadSeq;
    unawaited(
      _exclusive(() async {
        // Puede ser la de la canción de antes: mientras llega una lista nueva, el reproductor sigue con la otra. Se mira otra vez cuando
        // ya ha llegado, o se borraría una descarga buena porque la anterior era más corta.
        if (seq != _loadSeq ||
            _player.currentIndex != index ||
            !_truncated(index, _player.duration)) {
          return;
        }
        final song = _queueSongs[index];
        final asked = _order;
        // Si el fichero está entero, el que se equivoca de duración es el catálogo: volver a bajarla daría lo mismo, cada vez que sonara.
        if (await endsLikeASong(_queueFiles[index]!)) return;
        // SIN red NO se borra el fichero descargado (no se podría re-descargar): se preserva y sonará lo que haya;
        // cuando haya conexión, se detecta de nuevo y se re-descarga. No se marca como tratada si estamos offline.
        if (!await _isOnline() || asked != _order) return;
        _truncatedHandled.add(song.id);
        debugPrint(
          'reproductor: «${song.title}» descargada truncada (${_player.duration?.inSeconds}s < ${song.durationS.round()}s) y hay red; borro y re-transmito',
        );
        await _discardFile(song);
        await _reload(index, _position, asked);
      }),
    );
  }

  /// [duration] es mucho menos de lo que dice el catálogo de la canción [index], que suena desde su fichero. Con margen amplio para no
  /// borrar uno bueno por redondeos: menos del 80 % y al menos 10 s por debajo. Una vez por canción.
  bool _truncated(int index, Duration? duration) {
    if (!_active || duration == null || index < 0 || index >= _fromFile.length) {
      return false;
    }
    final song = _queueSongs[index];
    final real = duration.inMilliseconds / 1000;
    return _fromFile[index] &&
        !song.local &&
        real < song.durationS * 0.80 &&
        real + 10 < song.durationS &&
        !_truncatedHandled.contains(song.id);
  }

  /// Borra el fichero guardado de [song], que está cortado o roto, para volver a transmitirla. Su fuente también sobra: con
  /// la descarga ya acabada y sin el fichero, just_audio la dejaría esperando sin fin.
  Future<void> _discardFile(Song song) async {
    await _guardQuiet(() => _store.deleteCachedAudio(song.id));
    _forgetAttempts(song.id);
    _streamSources.remove(song.id);
  }

  /// Error (o parón sin salida) de la canción [index]. Por orden: si ya está guardada y no sonaba desde el fichero, se
  /// recarga desde el fichero en el mismo punto; sin red, se espera a que vuelva; si la biblioteca no tiene su audio, se
  /// salta; si no, se prueban las demás direcciones (ADR-0031) y, un poco después, todas otra vez ([retryDelays]). Solo
  /// entonces se pasa a otra que pueda sonar o, si no queda ninguna, se para con un aviso. Si la cola cambió, se recargó
  /// desde el error o el usuario mandó otra cosa, no hace nada: tras cada espera se vuelve a mirar, porque una orden nueva no puede
  /// quedarse detrás de la recuperación de la canción anterior.
  ///
  /// Con [from], lo que ha fallado es la propia carga de la canción, que tenía que empezar ahí: puede que el reproductor no
  /// haya llegado ni a situarse en ella.
  Future<void> _recover(
    int index,
    int seq,
    Object error, {
    Duration? from,
  }) async {
    if (!_active || seq != _loadSeq || seq == _handledSeq) return;
    if (index < 0 || index >= _queueSongs.length) return;
    final asked = _order;
    if (from == null && index != (_index ?? index)) {
      debugPrint('reproductor: error de una canción que no es la actual: $error');
      // Es el de la que se estaba dejando, que ha llegado tarde. El reproductor se ha parado igual y se ha perdido la búsqueda de la
      // nueva, que no tiene la culpa: se carga desde ella.
      final target = _target;
      if (target == null || !_playingForUser) return;
      _handledSeq = seq;
      await _reload(target.index, target.position, asked);
      return;
    }
    _handledSeq = seq;
    final song = _queueSongs[index];
    final position = from ?? _position;
    debugPrint('reproductor: «${song.title}» falló en $position: $error');
    if (song.id == _youtube?.id) {
      _stopWanting();
      _reportError(error);
      await _guardQuiet(_player.pause);
      _broadcastState();
      return;
    }
    _failed.add(song.id);
    // En pausa no se toca nada, y mucho menos se arranca: al pulsar «Reproducir» se carga de nuevo (_resume).
    if (!_playingForUser) return;
    _noteFailure(song, index, position);
    // Fichero LOCAL/cacheado que falla al decodificar: NO saltar de inmediato. Se reintenta el fichero una vez (un
    // error de MediaCodec suele ser pasajero). Si sigue fallando: SOLO con conexión y si es canción de la web se borra
    // y re-descarga (una vez, `_corruptHandled`, para no entrar en bucle). SIN red NUNCA se borra un fichero descargado
    // (no se podría recuperar) ni se toca la red: se preserva el fichero y se pasa a otra que pueda sonar sin red.
    if (_fromFile[index]) {
      if (!_fileRetried) {
        _fileRetried = true;
        debugPrint('reproductor: «${song.title}» (fichero) falló; reintento el fichero');
        await _reload(index, position, asked);
        return;
      }
      if (!song.local &&
          !_corruptHandled.contains(song.id) &&
          await _isOnline()) {
        if (asked != _order) return;
        _corruptHandled.add(song.id);
        debugPrint('reproductor: «${song.title}» cacheada corrupta y hay red; la borro y re-transmito');
        await _discardFile(song);
        await _reload(index, position, asked);
        return;
      }
      // Sin red (o ya intentado, o subida propia): preservar el fichero y saltar a otra reproducible.
      await _skip(index, 'No se pudo reproducir «${song.title}».', asked);
      return;
    }
    // Transmitida: si ya se guardó mientras sonaba, sigue desde el fichero.
    _direct.add(song.id);
    final file = _queueFiles[index];
    if (file != null && await file.exists()) {
      debugPrint(
        'reproductor: «${song.title}» ya está guardada; sigue desde el fichero',
      );
      await _reload(index, position, asked);
      return;
    }
    // Guardia de red (2026-11-23): un error del player con la red CAÍDA no debe saltar la canción NI quemar
    // fallbacks. Se espera y la escucha de conectividad reanuda la misma canción desde el mismo punto cuando vuelva
    // la red (ADR-0036/0046). La excepción es una canción a la que la cola ha llegado sola y que no ha empezado a sonar:
    // si después hay alguna guardada, sigue la música con ella.
    if (!await _isOnline()) {
      final next = position < const Duration(seconds: 1) && song.id != _chosenId
          ? await _nextPlayable(index, streaming: false)
          : null;
      if (asked != _order) return;
      if (next != null) {
        await _jumpAfterFailure(
          next,
          '«${song.title}» no está guardada y no hay conexión. Paso a la siguiente.',
          asked,
        );
        return;
      }
      _waitForNetwork(index, position);
      return;
    }
    if (asked != _order) return;
    // Hay red. just_audio no dice por qué ha fallado: se le pregunta a la biblioteca, y no se culpa a la conexión de algo
    // que no es suyo (hasta la 1.4.84, cualquier fallo acababa en «no hay conexión»; ADR-0060).
    final status = await _unlessSuperseded(_store.probeAudio(song));
    if (asked != _order) return;
    if (status == 404 || status == 410) {
      _missing.add(song.id);
      await _skip(
        index,
        'El audio de «${song.title}» no está en la biblioteca.',
        asked,
      );
      return;
    }
    // Con un servidor que no contesta, cada intento cuesta su plazo entero: no se insiste sin fin.
    final tired = _trouble.elapsed > giveUpAfter;
    final next = tired
        ? null
        : nextFallbackUri(
            song: song,
            cached: false,
            sources: _store.audioUris(song),
            tried: _sourcesTried[song.id] ?? const <Uri>{},
          );
    if (next != null) {
      debugPrint('reproductor: «${song.title}»: reintento desde ${next.host}');
      _streamUris[song.id] = next;
      await _reload(index, position, asked);
      return;
    }
    // Ninguna dirección ha funcionado. La red pudo caerse mientras se probaban.
    if (!await _isOnline()) {
      if (asked == _order) _waitForNetwork(index, position);
      return;
    }
    if (asked != _order) return;
    // Un corte corto se arregla solo: se vuelve a probar un poco después. Solo con la primera que falla: si la siguiente
    // también, el problema no es de una canción y no hay que ir esperando por todas.
    if (!tired && _retries < retryDelays.length && _failedRun.length <= 1) {
      _retryLater(index, position);
      return;
    }
    await _skip(
      index,
      status == null || status >= 500
          ? 'No se pudo cargar «${song.title}»: la biblioteca no responde.'
          : 'No se pudo reproducir «${song.title}».',
      asked,
      // Si ni siquiera contesta, las demás que hay que pedirle tampoco van a llegar.
      streaming: status != null,
    );
  }

  /// Apunta un fallo de [song] y decide si sigue siendo el mismo problema o es otro: una canción que ha vuelto a sonar un
  /// rato después de fallar recupera todos sus intentos, y con ella se corta la racha de fallos seguidos.
  void _noteFailure(Song song, int index, Duration position) {
    final recovered = position - _failedAt > kRecoveredAfter;
    if (_failedId != song.id || recovered) {
      _retries = 0;
      _trouble
        ..reset()
        ..start();
    }
    if (_failedId == song.id && recovered) _forgetAttempts(song.id);
    if (index != _skippedTo || position > kRecoveredAfter) _failedRun.clear();
    _failedRun.add(song.id);
    _failedId = song.id;
    _failedAt = position;
  }

  /// Vuelve a cargar la canción [index] en [position] y, si queda lista, sigue sonando. [asked] es la orden de la que viene: si
  /// ya hay otra más nueva, no hace nada.
  Future<void> _reload(int index, Duration position, int asked) async {
    if (asked != _order) return;
    if (await _setSources(index, position)) _startIfWanted();
  }

  /// Sin conexión: la canción se queda preparada para seguir en [position] en cuanto vuelva, y se dice. No se publica una
  /// pausa: el servicio saldría de primer plano y Android no le dejaría volver a entrar desde segundo plano.
  void _waitForNetwork(int index, Duration position) {
    debugPrint(
      'reproductor: sin conexión; espero a reanudar «${_titleAt(index)}» (no salto)',
    );
    _waitingForNetwork = true;
    _target = _Spot(index, position);
    _error.value =
        '«${_titleAt(index)}» no está guardada y no hay conexión. Seguirá sola cuando vuelva.';
    _ensureConnectivityWatch();
    _broadcastState();
  }

  /// La biblioteca falla aunque hay red: vuelve a probar dentro de un poco. Aquí no se escucha la conectividad: dice cómo está en
  /// cuanto se le pregunta, y con «hay red» se volvía a probar en el acto, sin espera y sin fin (ADR-0060).
  void _retryLater(int index, Duration position) {
    final delay = retryDelays[_retries];
    _retries += 1;
    debugPrint(
      'reproductor: «${_titleAt(index)}»: ninguna dirección responde; reintento $_retries/${retryDelays.length} en $delay',
    );
    _target = _Spot(index, position);
    _retry?.cancel();
    _retry = _retryTimer(delay, _tryAgain);
    _broadcastState();
  }

  /// Llega el momento de volver a probar con la canción que estaba esperando, a la red o al siguiente reintento.
  void _tryAgain() {
    final seq = _loadSeq;
    unawaited(
      _exclusive(() async {
        if (!_active || seq != _loadSeq || !_waiting) return;
        final index = _index;
        final position = _position;
        if (index == null || index < 0 || index >= _queueSongs.length) return;
        _stopWaiting();
        if (!_playingForUser) return;
        debugPrint('reproductor: vuelvo a probar «${_titleAt(index)}»');
        _error.value = null;
        _forgetAttempts(_queueSongs[index].id);
        await _reload(index, position, _order);
      }),
    );
  }

  /// Deja la canción [index] y pasa a la siguiente que pueda sonar; sin [streaming], a la siguiente que esté en el teléfono. Si no
  /// hay ninguna, se para. [reason] se enseña. [asked], como en [_reload].
  Future<void> _skip(
    int index,
    String reason,
    int asked, {
    bool streaming = true,
  }) async {
    final online = await _isOnline();
    final next = await _nextPlayable(
      index,
      streaming: streaming && online && _failedRun.length < kMaxFailedInARow,
    );
    if (asked != _order) return;
    if (next != null) {
      await _jumpAfterFailure(next, '$reason Paso a la siguiente.', asked);
      return;
    }
    _stopWanting();
    await _guardQuiet(_player.pause);
    _error.value = online
        ? '$reason No queda ninguna otra que pueda sonar.'
        : '$reason No quedan canciones que sonar sin conexión.';
    _broadcastState();
  }

  /// La siguiente canción, en el orden en que suena la cola, que está en el teléfono o, con [streaming], también las que hay
  /// que transmitir. Nunca una que ya ha fallado en esta racha o cuyo audio se sabe que no está.
  Future<int?> _nextPlayable(int index, {required bool streaming}) async {
    final playable = <bool>[];
    for (var i = 0; i < _queueSongs.length; i += 1) {
      final song = _queueSongs[i];
      final file = _queueFiles[i];
      playable.add(
        !_failedRun.contains(song.id) &&
            (playableOffline(
                  song: song,
                  cached: file != null && await file.exists(),
                ) ||
                (streaming &&
                    song.audio.isNotEmpty &&
                    !_missing.contains(song.id))),
      );
    }
    // Con repetir-todo se envuelve (hallazgo BAJO-6).
    return nextAvailableIndex(
      playable,
      index,
      wrap: _player.loopMode == LoopMode.all,
      order: _playOrder,
    );
  }

  /// Salta a [next] porque la anterior ha fallado, y explica por qué con [message].
  Future<void> _jumpAfterFailure(int next, String message, int asked) async {
    _skippedTo = next;
    await _reload(next, Duration.zero, asked);
    // Después de arrancar, porque _startPlayback limpia el error anterior.
    if (asked == _order) _error.value = message;
  }

  Future<void> _guardQuiet(Future<void> Function() action) async {
    try {
      await action();
    } catch (error) {
      debugPrint('reproductor: $error');
    }
  }

  /// Arma o quita el vigilante de parones: solo con la reproducción pedida, esperando datos y con una canción que
  /// llega por la red. Cualquier avance real de la posición lo deja listo para otro reintento.
  void _updateStallWatch() {
    final index = _player.currentIndex;
    final state = _player.processingState;
    final streamed =
        _active &&
        index != null &&
        index >= 0 &&
        index < _fromFile.length &&
        !_fromFile[index];
    final waiting =
        streamed &&
        !_waitingForNetwork && // sin cobertura ya esperamos por la escucha de conectividad; no re-armar (batería)
        !_loading && // una carga ya tiene su propio plazo (_setSources)
        _player.playing &&
        (state == ProcessingState.buffering ||
            state == ProcessingState.loading);
    if (!waiting) {
      _stall?.cancel();
      _stall = null;
      if (state == ProcessingState.ready &&
          _player.playing &&
          _player.position > _stallFrom) {
        _stallRetries = 0;
      }
      if (_waiting && state == ProcessingState.ready && _player.playing) {
        // Ha vuelto a sonar por su cuenta: ya no hay nada que esperar, y recargarla la haría retroceder.
        _stopWaiting();
        _error.value = null;
      }
      return;
    }
    if (_stall != null) return;
    _stallFrom = _player.position;
    _stall = Timer(stallTimeout, _onStall);
  }

  void _onStall() {
    _stall = null;
    final index = _player.currentIndex;
    final state = _player.processingState;
    if (!_active ||
        index == null ||
        index >= _fromFile.length ||
        _fromFile[index] ||
        !_player.playing ||
        !(state == ProcessingState.buffering ||
            state == ProcessingState.loading)) {
      return;
    }
    if (_player.position > _stallFrom) {
      _updateStallWatch();
      return;
    }
    final seq = _loadSeq;
    final position = _player.position;
    unawaited(
      _exclusive(() async {
        if (!_active || seq != _loadSeq) return;
        final asked = _order;
        final online = await _isOnline();
        if (asked != _order) return;
        // Cobertura caída: NO saltar. Se espera y se reanuda sola cuando vuelve la red (ADR-0036/0046).
        if (!online) {
          _waitForNetwork(index, position);
          return;
        }
        // Con conexión pero la fuente no responde: reintento desde el mismo punto, con una conexión nueva. Incrementamos
        // el contador ANTES de _setSources porque _setSources pone _stallRetries=0 (al ser el camino normal de cambiar de
        // pista); si no, los reintentos nunca se cuentan y nos quedamos en bucle infinito reintentando la
        // misma canción (2026-11-24).
        _abandonDownload(index);
        if (_stallRetries < kStallMaxRetries) {
          _stallRetries += 1;
          final attempt = _stallRetries;
          debugPrint(
            'reproductor: «${_titleAt(index)}» parada; reintento $attempt/$kStallMaxRetries desde el mismo punto',
          );
          if (await _setSources(index, position)) {
            _stallRetries = attempt; // _setSources lo había reseteado; recuperamos el contador
            _startIfWanted();
          }
          return;
        }
        // Reintento ya agotado y hay conexión: la fuente está caída; recuperar o, si no, saltar.
        await _recover(index, seq, const AppException('la red no responde'));
      }),
    );
  }

  /// La canción está atascada en sus últimos segundos ([kTailWait]): ya la tiene entera, pero el reproductor sigue cargando
  /// porque la siguiente no llega. Pasa también con las guardadas, y sin conexión.
  bool get _stuckAtTail {
    final index = _player.currentIndex;
    final next = _player.nextIndex;
    final duration = _player.duration;
    return _active &&
        !_loading &&
        _player.playing &&
        _player.processingState == ProcessingState.buffering &&
        index != null &&
        next != null &&
        next != index &&
        duration != null &&
        duration > Duration.zero &&
        _player.bufferedPosition >= duration - const Duration(milliseconds: 200);
  }

  void _updateTailWatch() {
    if (!_stuckAtTail) {
      _tail?.cancel();
      _tail = null;
      return;
    }
    _tail ??= Timer(tailWait, _leaveTail);
  }

  /// Pasa a la siguiente. Si es ella la que falla, el camino de error dirá por qué y seguirá con otra.
  void _leaveTail() {
    _tail = null;
    if (!_stuckAtTail) return;
    final index = _player.currentIndex!;
    final seq = _loadSeq;
    unawaited(
      _exclusive(() async {
        if (seq != _loadSeq || _player.currentIndex != index || !_stuckAtTail) {
          return;
        }
        debugPrint(
          'reproductor: «${_titleAt(index)}» se acaba y la siguiente no llega; paso a ella',
        );
        if (await _jumpTo(_player.nextIndex!)) _startIfWanted();
      }),
    );
  }

  /// Hay una canción esperando, a la red o al siguiente reintento.
  bool get _waiting => _waitingForNetwork || _retry != null;

  /// Escucha los cambios de conectividad una sola vez. Cuando vuelve la red y había una canción transmitida esperando,
  /// la reanuda desde donde se quedó en vez de saltarla. Solo mientras se espera a la red: en Android, connectivity_plus avisa
  /// del estado actual en cuanto se le escucha, sin que haya cambiado nada (ver [_retryLater]).
  void _ensureConnectivityWatch() {
    _connectivitySub ??= _connectivityChanges().listen(
      (_) => unawaited(_tryResumeOnReconnect()),
    );
    // La red pudo volver ENTRE la comprobación offline y esta suscripción: se re-comprueba una vez para no quedarse esperando
    // un cambio que ya pasó, por si ese primer aviso no llega (si ya hubiera otra escucha abierta, no lo da).
    unawaited(_tryResumeOnReconnect());
  }

  /// Si se estaba esperando a la red y ha vuelto, carga la canción desde donde se quedó. Si tampoco así suena (red inestable,
  /// servidor aún caído), la recuperación del error vuelve a esperar: no se deja al usuario en pausa sin salida (ADR-0046).
  Future<void> _tryResumeOnReconnect() async {
    if (!_waitingForNetwork || !_active) return;
    if (!await _isOnline() || !_waitingForNetwork) return;
    _retries = 0; // otra red: vuelve a tener todos sus intentos
    _trouble.reset();
    _tryAgain();
  }

  /// Cierre por inactividad: corre mientras hay cola y no suena nada; si llega a [idleStopAfter], para todo.
  void _updateIdleStop() {
    // Esperando cobertura NO cuenta como «sonando»: así el cierre por inactividad se arma y, si la red no vuelve en
    // [idleStopAfter], se suelta el servicio en primer plano y el bloqueo de CPU en vez de esperar sin fin (batería).
    final audible =
        !_waitingForNetwork &&
        isAudiblyPlaying(
          playing: _player.playing,
          state: _player.processingState,
        );
    if (!_active || audible) {
      _idleStop?.cancel();
      _idleStop = null;
      return;
    }
    _idleStop ??= Timer(idleStopAfter, () {
      _idleStop = null;
      if (_suspended) {
        // Una interrupción que no acaba (o una llamada muy larga) pasa a ser una pausa: el servicio sale de primer
        // plano y suelta el bloqueo de CPU. Si sigue sin sonar, el siguiente plazo lo cierra.
        debugPrint(
          'reproductor: interrumpido desde hace $idleStopAfter; queda en pausa',
        );
        _suspended = false;
        _broadcastState();
        return;
      }
      debugPrint('reproductor: sin sonar desde hace $idleStopAfter; se cierra');
      unawaited(stop());
    });
  }

  void _cancelTimers() {
    _idleStop?.cancel();
    _idleStop = null;
    _stall?.cancel();
    _stall = null;
    _tail?.cancel();
    _tail = null;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Órdenes

  @override
  Future<void> playAt(List<Song> songs, int index) async {
    if (index < 0 || index >= songs.length) {
      throw const AppException('Esa canción ya no está disponible.');
    }
    final order = _takeOver();
    _playOrders += 1;
    _chosenId = songs[index].id;
    // Tocar una canción es pedir que suene ya, aunque otra app tuviera el sonido un momento.
    _suspended = false;
    _starting = true;
    if (_sameQueue(songs)) _aim(index);
    await _exclusive(() async {
      if (order != _order) return; // ya se ha tocado otra
      try {
        final ready = _sameQueue(songs)
            ? await _jumpTo(index)
            : await _loadQueue(songs, index);
        // Si no se pudo preparar, el camino de error ya decide (otra dirección, esperar o la siguiente que pueda sonar).
        if (ready && order == _order) _startIfWanted();
      } catch (error) {
        if (order == _order) {
          _starting = false;
          _broadcastState();
        }
        throw AppException(describePlayerError(error));
      }
    });
  }

  /// Va a la canción [index] de la cola, desde el principio. Devuelve si quedó lista para sonar; si no, el camino de error ya se
  /// ocupa.
  ///
  /// ADR-0049: si se puede, basta una búsqueda, sin reconstruir ni recargar las fuentes. No se puede con el reproductor
  /// parado tras un error o cargando (la ignora), ni hacia una canción que ya ha fallado (tiene cargada la fuente que
  /// falló).
  Future<bool> _jumpTo(int index) {
    final id = _queueSongs[index].id;
    _forgetAttempts(id);
    return _seekable && !_failed.contains(id)
        ? _seekTo(index, Duration.zero)
        : _setSources(index, Duration.zero);
  }

  /// La canción [index] pasa a ser la actual ya, antes de que llegue el reproductor: título, artista, portada, volumen y barra al
  /// principio. Así la interfaz cambia al instante, en lugar de quedarse varios segundos con la anterior mientras llega la
  /// siguiente (ADR-0046).
  void _aim(int index) {
    _target = _Spot(index, Duration.zero);
    _showSong(index);
    _broadcastState();
  }

  /// Busca en la cola cargada (ver [_seekable]) la canción [index] en [position], y espera a que llegue. Devuelve false si falla, y
  /// entonces el camino de error ya se ocupa, o si el usuario manda otra cosa mientras tanto.
  ///
  /// Nunca se espera sin límite: si la canción de destino falla, just_audio no da la búsqueda por acabada y la cola de órdenes se
  /// quedaba bloqueada, con ella la recuperación del error y los toques siguientes (ADR-0060).
  Future<bool> _seekTo(int index, Duration position) async {
    final spot = _target = _seekingTo = _Spot(index, position);
    final done = Completer<bool>();
    void finish(bool ready) {
      if (!done.isCompleted) done.complete(ready);
    }

    final errors = _player.errorStream.listen((error) {
      if (error.code != kLoadAbortedCode) finish(false);
    });
    // Al final de la última canción no hay nada que preparar: la lista se acaba, y just_audio tampoco la da por terminada.
    var left = _player.processingState != ProcessingState.completed;
    final ends = _player.playbackEventStream.listen((event) {
      final ended = event.processingState == ProcessingState.completed;
      if (ended && left) finish(true);
      left = left || !ended;
    });
    // Tarda en llegar: ya está en ella y suena en cuanto pueda; si no llega nunca, el vigilante de parones lo resuelve.
    final late = Timer(seekWait, () => finish(true));
    unawaited(
      _player
          .seek(position, index: index)
          .then(
            (_) => finish(true),
            onError: (Object error) {
              // No ha querido ni buscarla, así que no avisará de ningún error: se atiende como tal, que es cargarla de nuevo.
              final seq = _loadSeq;
              if (identical(_target, spot)) {
                unawaited(
                  _exclusive(() => _recover(index, seq, error, from: position)),
                );
              }
              finish(false);
            },
          ),
    );
    unawaited(_superseded.future.then((_) => finish(false)));
    final bool ready;
    try {
      ready = await done.future;
    } finally {
      if (identical(_seekingTo, spot)) _seekingTo = null;
      late.cancel();
      await errors.cancel();
      await ends.cancel();
    }
    if (ready) _arrive(spot);
    return ready;
  }

  @override
  Future<void> playStream({
    required String id,
    required String title,
    required String artist,
    required Uri uri,
    bool arriving = false,
    Duration? duration,
    Map<String, String>? headers,
    List<Song> next = const [],
  }) {
    final order = _takeOver();
    _playOrders += 1;
    _suspended = false;
    _starting = true;
    return _exclusive(() async {
      if (order != _order) return; // ya se ha tocado otra cosa
      // Marcador para la cola: nunca se busca en la biblioteca ni se guarda.
      final video = Song(
        id: youtubeSongId(id),
        title: title,
        artist: artist,
        year: null,
        tags: const [],
        folderId: null,
        durationS: (duration?.inMilliseconds ?? 0) / 1000,
        license: '',
        audio: '',
      );
      try {
        final put = await _putQueue(
          [video, ...next],
          0,
          youtube: (
            id: video.id,
            // Lo que se está bajando lo pide el reproductor directamente, a su ritmo; a YouTube hay que pedírselo a trozos.
            source: () => arriving
                ? AudioSource.uri(uri, tag: video.id) as AudioSource
                : YoutubeAudioSource(uri: uri, headers: headers, tag: video.id)
                      as AudioSource,
          ),
        );
        if (!put) return;
        final pairs = await Future.wait(
          List.generate(_queueSongs.length, _sourceFor),
        );
        if (order != _order) return;
        _fromFile = [for (final (_, fromFile) in pairs) fromFile];
        _loadSeq += 1;
        if (!await _load([for (final (source, _) in pairs) source])) return;
      } catch (error) {
        if (order != _order) return;
        // Vaciar la cola no basta: si los datos llegan tarde, sonaría sin nada en pantalla con que pararlo.
        await _close();
        throw AppException(
          error is TimeoutException
              ? 'YouTube no responde. Vuelve a intentarlo.'
              : describePlayerError(error),
        );
      }
      _startIfWanted(); // puede haberlo pausado mientras cargaba
    });
  }

  /// Arranca la reproducción sin esperar a que termine la canción (el Future de just_audio dura hasta el final).
  void _startPlayback() {
    _error.value = null;
    // Al pedir que suene, deja de estar suspendida; play() marca playing antes de volver.
    unawaited(_player.play().catchError((Object error) => _reportError(error)));
    _suspended = false;
    _starting = false;
  }

  /// Una canción que se estaba preparando ya está lista: suena si el usuario lo sigue queriendo. Si mientras tanto ha
  /// pausado, se queda en pausa; si hay una llamada, sonará al acabar.
  void _startIfWanted() {
    if (_suspended || !_playingForUser) {
      _broadcastState();
      return;
    }
    _startPlayback();
  }

  /// Sigue sonando desde donde estaba o, si la lista se había acabado, desde el principio de la canción ([_stopAtEnd]). Tras un
  /// error just_audio queda parado y su play() no hace nada, o repite con la dirección que ha fallado; al acabar la lista tampoco
  /// hace nada; y a una carga que ya se dio por perdida no la vigila nadie. En los tres casos se carga de nuevo.
  Future<void> _resume() async {
    final lost = _target != null && !_moving;
    if (!lost && _player.processingState != ProcessingState.idle) {
      _startPlayback();
      return;
    }
    _suspended = false;
    _starting = true;
    await _loadAt(_index ?? 0, _position);
  }

  /// Orden nueva: carga otra vez la cola, con la canción [index] en [position]. Suena o no según lo que ya se quisiera.
  Future<void> _loadAt(int index, Duration position) {
    final order = _takeOver();
    _target = _Spot(index, position);
    _broadcastState();
    return _exclusive(() async {
      if (order != _order || !_active || index >= _queueSongs.length) return;
      _forgetAttempts(_queueSongs[index].id);
      await _reload(index, position, order);
    });
  }

  @override
  Future<void> togglePlayPause() async {
    if (_playingForUser) {
      await pause();
      return;
    }
    if (_queueIds.isEmpty) {
      throw const AppException('Elige una canción primero.');
    }
    await _resume();
  }

  /// El orden en que suena la cola cuando no es el de la lista (aleatorio); si no, null.
  List<int>? get _playOrder {
    if (!_player.shuffleModeEnabled) return null;
    final order = _player.shuffleIndices;
    return order.length == _queueSongs.length ? order : null;
  }

  /// La canción que suena [step] puestos después de la actual (o antes), o null si no la hay. Es la cuenta que hace just_audio,
  /// pero desde donde tiene que estar el reproductor ([_index]), no desde donde estaba.
  int? _neighbour(int step) {
    final index = _index;
    final length = _queueSongs.length;
    if (index == null || index < 0 || index >= length) return null;
    if (_player.loopMode == LoopMode.one) return index;
    final order = _playOrder;
    var place = (order?.indexOf(index) ?? index) + step;
    if (place < 0 || place >= length) {
      if (_player.loopMode != LoopMode.all) return null;
      place %= length;
    }
    return order?[place] ?? place;
  }

  @override
  Future<void> playNext() => _guard(() async {
    // Final de la cola sin repetir: antes no había siguiente y «Siguiente» no hacía nada (el usuario se quedaba
    // bloqueado al acabar el aleatorio o la última canción de la lista, 22-nov-2026). Ahora se cicla:
    //  - En aleatorio: se baraja de nuevo, con la actual la primera, y se pasa a la segunda (como Spotify).
    //  - En modo normal: vuelve al índice 0 de la cola.
    var next = _neighbour(1);
    if (next == null && _player.shuffleModeEnabled) {
      await _player.shuffle();
      next = _neighbour(1);
      await _sendShuffleOrder();
    }
    await _change(next ?? 0);
  });

  /// Como en cualquier reproductor: pasados unos segundos, «Anterior» vuelve al principio de la canción. En la primera de la
  /// cola, sin repetir, va a la última: así se puede escuchar lo último del aleatorio o del álbum.
  @override
  Future<void> playPrevious() => _guard(() async {
    if (_position > kRestartThreshold) {
      await seek(Duration.zero);
      return;
    }
    await _change(
      _neighbour(-1) ?? _playOrder?.last ?? _queueSongs.length - 1,
    );
  });

  /// Cambia a la canción [index] de la cola con «Siguiente» o «Anterior», sin tocar si suena o está en pausa.
  Future<void> _change(int index) async {
    if (index < 0 || index >= _queueSongs.length) return;
    final order = _takeOver();
    _chosenId = null;
    // Al acabar la lista se ha parado sola: cambiar de canción la vuelve a poner en marcha.
    if (_player.processingState == ProcessingState.completed) _starting = true;
    _aim(index);
    final ready = _seekable && !_failed.contains(_queueSongs[index].id)
        // Sin esperar turno: la búsqueda sale ya.
        ? await _seekTo(index, Duration.zero)
        : await _exclusive(
            () async => order == _order && _active && await _jumpTo(index),
          );
    // Si se estaba preparando otra canción, la orden que la iba a arrancar ya no cuenta: arranca esta.
    if (ready && order == _order) _startIfWanted();
  }

  /// Compensación por el cambio de target -16 LUFS → -14 LUFS (2026-12-25, ADR-0046 ampliado). Las canciones
  /// medidas con el target antiguo traen un gain_db 2 dB más negativo del que tocaría ahora; al sumar +2 al aplicar,
  /// Te Mudaste pasa de setVolume=0.385 (38 %) a 0.485 (48 %), y canciones -5 dB a -3 dB (70 %→80 %). Cuando el
  /// próximo barrido de `scripts/analizar_volumen.py --force` re-mida todo contra -14, bajar esta constante a 0.
  static const double kLoudnessCompensationDb = 2.0;

  /// Aplica la normalización de volumen (ADR-0046) de la canción que suena. Normalización COMPLETA en Android:
  ///  - tema FLOJO (gainDb > 0): se SUBE con el realzador de Android (`setTargetGain` en dB, amplifica de verdad), con el
  ///    volumen al 100 %; se acota a [kMaxBoostDb] para no distorsionar;
  ///  - tema FUERTE o neutro (gainDb ≤ 0): se BAJA con `setVolume` (10^(gainDb/20)) y sin realce.
  /// Best-effort; sin `gainDb`, volumen pleno y sin realce. Una vez por canción: just_audio lo conserva al recargar.
  void _applyGain(Song song) {
    if (identical(song, _gainSong)) return;
    _gainSong = song;
    if (song.gainDb == null) {
      unawaited(_guardQuiet(() => _loudness.setTargetGain(0)));
      unawaited(_guardQuiet(() => _player.setVolume(1)));
      return;
    }
    final gainDb = song.gainDb! + kLoudnessCompensationDb;
    if (gainDb > 0) {
      unawaited(_guardQuiet(() => _player.setVolume(1)));
      unawaited(_guardQuiet(() => _loudness.setTargetGain(math.min(gainDb, kMaxBoostDb))));
    } else {
      unawaited(_guardQuiet(() => _loudness.setTargetGain(0)));
      unawaited(_guardQuiet(() => _player.setVolume(gainDb == 0 ? 1 : math.pow(10, gainDb / 20).toDouble())));
    }
  }

  /// La canción cuya normalización de volumen está puesta.
  Song? _gainSong;

  /// Ganancia de realce aplicada ahora mismo (dB), para las pruebas.
  @visibleForTesting
  double get currentLoudnessGainDb => _loudness.targetGain;

  @override
  Future<void> play() async {
    if (_queueIds.isEmpty) return;
    await _resume();
  }

  @override
  Future<void> pause() async {
    // Se veía como sonando sin estarlo (una llamada, preparándose o esperando): al reproductor no le cambia nada, así que
    // hay que publicarlo. Y al volver la red o acabar de prepararse NO debe arrancar sola.
    final onlyForUser = _playingForUser && !_player.playing;
    final waiting = _waiting;
    _stopWanting();
    await _guard(_player.pause);
    if (onlyForUser || waiting) _broadcastState();
  }

  /// Para la música, cierra el servicio y su notificación y deja el reproductor vacío: sin canción ni cola, así
  /// la interfaz no muestra una canción que ya no está cargada.
  @override
  Future<void> stop() {
    _playOrders += 1;
    return _close();
  }

  Future<void> _close() async {
    _active = false;
    final order = _takeOver();
    _stopWanting();
    _cancelTimers();
    await _guardQuiet(() => _player.stop().timeout(seekWait));
    if (order != _order) return; // mientras se paraba se ha pedido otra canción
    await _clearQueue();
    await super.stop();
  }

  Future<void> _clearQueue() async {
    _active = false;
    _queueIds = const [];
    _queueSongs = const [];
    _queueFiles = const [];
    _fromFile = const [];
    _loadedSongs = null;
    _target = null;
    _sounding = null;
    _chosenId = null;
    _resetAttempts();
    _stopWanting();
    _youtube = null;
    queue.add(const []);
    mediaItem.add(null);
    _publish();
    _publishProgress();
  }

  /// Al quitar la app de recientes se para la música y se cierra el servicio y su notificación.
  @override
  Future<void> onTaskRemoved() => stop();

  /// Libera los recursos del handler (streams + player). Útil en tests y, si en el futuro el
  /// ciclo de vida de AudioService permite tirar el handler, también para liberar memoria en
  /// producción. En producción actual el handler vive todo el proceso, así que no se llama.
  Future<void> dispose() async {
    _active = false;
    _broadcastScheduled = false;
    _cancelTimers();
    _stopWanting();
    for (final sub in _playerSubs) {
      await sub.cancel();
    }
    _playerSubs.clear();
    await _player.dispose();
  }

  @override
  Future<void> skipToNext() => playNext();

  @override
  Future<void> skipToPrevious() => playPrevious();

  @override
  Future<void> skipToQueueItem(int index) => playAt(_queueSongs, index);

  @override
  Future<void> seek(Duration position) => _guard(() async {
    final index = _index;
    if (!_active || index == null) return;
    if (_seekable) {
      await _seekTo(index, position);
    } else if (_playingForUser || _moving) {
      // Cargando, o esperando para reintentar: no hay nada cargado donde buscar, y just_audio, además de no hacer caso, olvidaría qué
      // canción estaba cargando (si fallaba, volvía por la primera de la lista). Se carga ya en ese punto.
      await _loadAt(index, position);
    } else {
      // Parada por un error y en pausa: se cargará ahí al pulsar «Reproducir».
      _target = _Spot(index, position);
      _broadcastState();
    }
  });

  @override
  Future<void> setShuffle(bool enabled) => _guard(() async {
    // Al activarlo se baraja de nuevo, como en cualquier reproductor.
    if (enabled) {
      await _player.shuffle();
      await _sendShuffleOrder();
    }
    await _player.setShuffleModeEnabled(enabled);
  });

  /// Le pasa a Android el orden aleatorio nuevo. shuffle() de just_audio 0.10.6 no lo hace con la lista principal (la busca por su
  /// id entre las fuentes, y no está): «Siguiente» iba por el orden nuevo y la lista, al acabar cada canción, por el de cuando se
  /// cargó. Quitar un tramo vacío del final no cambia la lista y sí manda el orden.
  Future<void> _sendShuffleOrder() async {
    final length = _player.audioSources.length;
    if (length > 0) await _player.removeAudioSourceRange(length, length);
  }

  @override
  Future<void> setRepeat(LoopSetting mode) => _guard(
    () => _player.setLoopMode(switch (mode) {
      LoopSetting.off => LoopMode.off,
      LoopSetting.all => LoopMode.all,
      LoopSetting.one => LoopMode.one,
    }),
  );

  // Controles del sistema (notificación, auriculares, Android Auto) para aleatorio y repetir.
  @override
  Future<void> setShuffleMode(AudioServiceShuffleMode shuffleMode) =>
      setShuffle(shuffleMode != AudioServiceShuffleMode.none);

  @override
  Future<void> setRepeatMode(AudioServiceRepeatMode repeatMode) =>
      setRepeat(switch (repeatMode) {
        AudioServiceRepeatMode.none => LoopSetting.off,
        AudioServiceRepeatMode.one => LoopSetting.one,
        AudioServiceRepeatMode.all ||
        AudioServiceRepeatMode.group => LoopSetting.all,
      });

  bool _sameQueue(List<Song> songs) {
    if (!_active) return false;
    if (songs.length != _queueIds.length) return false;
    for (var i = 0; i < songs.length; i++) {
      if (songs[i].id != _queueIds[i]) return false;
    }
    return true;
  }

  /// Ejecuta una orden del reproductor y convierte cualquier fallo en un AppException con motivo.
  Future<void> _guard(Future<void> Function() action) async {
    try {
      await action();
    } catch (error) {
      throw AppException(describePlayerError(error));
    }
  }

  void _reportError(Object error) {
    debugPrint('reproductor: $error');
    // Cambiar de canción deprisa interrumpe la anterior: no es un fallo que deba ver el usuario.
    if (error is PlayerInterruptedException) return;
    _error.value = describePlayerError(error);
  }

  /// Recalcula lo que ve la interfaz a partir de la canción actual y del estado del reproductor.
  void _publish() {
    final item = _active ? mediaItem.value : null;
    final state = _player.processingState;
    final playing = _active && _playingForUser;
    final now = NowPlaying(
      songId: item?.id,
      title: item?.title ?? '',
      artist: item?.artist ?? '',
      playing: playing,
      buffering:
          state == ProcessingState.loading ||
          state == ProcessingState.buffering ||
          (state == ProcessingState.idle && (_player.playing || _starting)),
      shuffle: _player.shuffleModeEnabled,
      repeat: _repeatOf(_player.loopMode),
    );
    if (now != _now.value) _now.value = now;
  }

  static LoopSetting _repeatOf(LoopMode mode) => switch (mode) {
    LoopMode.off => LoopSetting.off,
    LoopMode.all => LoopSetting.all,
    LoopMode.one => LoopSetting.one,
  };

  /// Publica la posición solo cuando el reproductor informa de un cambio (sin sondeos):
  /// la interfaz la extrapola mientras está a la vista.
  void _publishProgress() {
    if (!_active) {
      _progress.value = PlaybackProgress.zero;
      return;
    }
    final duration = _player.duration ?? mediaItem.value?.duration;
    _progress.value = PlaybackProgress(
      position: _position,
      duration: duration ?? Duration.zero,
      // Solo avanza mientras suena: cargando, esperando a la red o al acabar la lista, la barra se queda donde está.
      playing:
          _target == null &&
          _player.playing &&
          _player.processingState == ProcessingState.ready,
      speed: _player.speed,
      updatedAt: DateTime.now(),
    );
  }

  /// Si ya hay un broadcast encolado en el tick actual, no hace nada: el que vendrá leerá
  /// `_player.*` cuando se ejecute y publicará el estado más reciente. Si no hay ninguno, lo
  /// programa como microtask (misma cola del event loop).
  void _broadcastStateThrottled() {
    if (_broadcastScheduled) return;
    _broadcastScheduled = true;
    scheduleMicrotask(() {
      _broadcastScheduled = false;
      _broadcastState();
    });
  }

  void _broadcastState() {
    _settle();
    if (_player.processingState == ProcessingState.completed) _stopAtEnd();
    final playing = _playingForUser;
    playbackState.add(
      playbackState.value.copyWith(
        controls: [
          MediaControl.skipToPrevious,
          if (playing) MediaControl.pause else MediaControl.play,
          MediaControl.skipToNext,
        ],
        systemActions: const {
          MediaAction.seek,
          MediaAction.skipToNext,
          MediaAction.skipToPrevious,
          MediaAction.skipToQueueItem,
          MediaAction.setShuffleMode,
          MediaAction.setRepeatMode,
        },
        androidCompactActionIndices: const [0, 1, 2],
        processingState: serviceProcessingState(
          _player.processingState,
          active: _active,
          playing: _player.playing || _starting,
          suspended: _suspended,
        ),
        playing: playing,
        updatePosition: _position,
        bufferedPosition: _player.bufferedPosition,
        speed: _player.speed,
        queueIndex: _index,
        shuffleMode: _player.shuffleModeEnabled
            ? AudioServiceShuffleMode.all
            : AudioServiceShuffleMode.none,
        repeatMode: switch (_player.loopMode) {
          LoopMode.off => AudioServiceRepeatMode.none,
          LoopMode.all => AudioServiceRepeatMode.all,
          LoopMode.one => AudioServiceRepeatMode.one,
        },
      ),
    );
    _publish();
    _publishProgress();
    _updateIdleStop();
    _updateStallWatch();
    _updateTailWatch();
  }
}

/// Transmite una canción y la guarda en [file] mientras suena (LockCachingAudioSource, experimental en just_audio 0.10).
/// Además sabe si su descarga ha empezado: just_audio no la corta al cambiar de canción ni de cola.
// ignore: experimental_member_use
class _SavingSource extends LockCachingAudioSource {
  // ignore: experimental_member_use
  _SavingSource(super.uri, {required this.file, super.tag})
    : super(cacheFile: file);

  final File file;
  bool _started = false;

  /// Se quedó esperando datos sin dar error: no se le vuelve a pedir nada.
  bool stalled = false;

  /// Ha empezado a descargar y el fichero no está completo: puede estar escribiendo en su temporal.
  bool get downloading => _started && !file.existsSync();

  /// Cuando su descarga falla, just_audio, además de darlo aquí, deja el mismo error suelto en un Future que nadie atiende:
  /// acababa en el registro de errores de la app como si fuera un fallo suyo. Se recoge en una zona aparte; el resultado sale
  /// por un Completer de fuera, porque los errores de un Future no cruzan de una zona a otra.
  @override
  // ignore: experimental_member_use
  Future<StreamAudioResponse> request([int? start, int? end]) {
    _started = true;
    // ignore: experimental_member_use
    final response = Completer<StreamAudioResponse>();
    runZonedGuarded(
      () => super
          .request(start, end)
          .then(response.complete, onError: response.completeError),
      (error, _) => debugPrint('reproductor: descarga de $uri: $error'),
    );
    return response.future;
  }
}

/// A partir de esta posición, «Anterior» reinicia la canción en lugar de ir a la anterior.
const Duration kRestartThreshold = Duration(seconds: 3);

/// Texto para el usuario de un error del reproductor o de la preparación del audio.
String describePlayerError(Object error) {
  if (error is AppException) return error.message;
  if (error is PlayerException) return error.message ?? 'código ${error.code}';
  if (error is PlayerInterruptedException) {
    return 'la orden se interrumpió; vuelve a intentarlo';
  }
  return 'error inesperado ($error)';
}

/// Orden aleatorio ESTABLE: conserva el barajado entre recargas del reproductor (ADR-0046). just_audio llama a
/// `shuffle()` en cada `load()`; aquí es un no-op para NO re-aleatorizar y que, tras un reintento/parón/reconexión,
/// no se repitan canciones ya escuchadas. El barajado nuevo solo ocurre en `setShuffle(true)` y al cargar una cola nueva.
class _StableShuffleOrder extends ShuffleOrder {
  _StableShuffleOrder(List<int> desired) : _desired = List<int>.of(desired);

  // El orden que se quiere CONSERVAR. just_audio, al cargar, hace clear()+insert(0,n) sobre este objeto (lo deja en
  // identidad) y DESPUÉS llama shuffle(); por eso la permutación deseada se guarda aparte y se restaura en shuffle(),
  // no en el constructor (si no, clear() la borraría antes de usarla). ADR-0046.
  final List<int> _desired;
  final List<int> _indices = [];

  @override
  List<int> get indices => _indices;

  @override
  void shuffle({int? initialIndex}) {
    _indices
      ..clear()
      ..addAll(_desired);
  }

  @override
  void insert(int index, int count) {
    for (var i = 0; i < _indices.length; i++) {
      if (_indices[i] >= index) _indices[i] += count;
    }
    for (var i = 0; i < count; i++) {
      _indices.add(index + i);
    }
  }

  @override
  void removeRange(int start, int end) {
    _indices.removeWhere((i) => i >= start && i < end);
    for (var i = 0; i < _indices.length; i++) {
      if (_indices[i] >= end) _indices[i] -= end - start;
    }
  }

  @override
  void clear() => _indices.clear();
}
