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
    this.seekWait = kSeekWait,
    Future<bool> Function()? isOnline,
    Stream<bool> Function()? connectivityChanges,
    // ignore: prefer_initializing_formals
  })  : _covers = covers,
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
    _playerSubs.add(_player.playbackEventStream.listen((_) => _broadcastStateThrottled()));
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
    _playerSubs.add(_player.currentIndexStream.listen((index) {
      final items = queue.value;
      if (_active && index != null && index >= 0 && index < items.length) {
        mediaItem.add(items[index]);
        _fillArtwork(index);
      }
      if (_active && index != null && index >= 0 && index < _queueSongs.length) {
        _applyGain(_queueSongs[index]); // normalización de volumen de la canción que suena (ADR-0046)
      }
      // Otra canción: los reintentos por parón y por fichero vuelven a estar disponibles.
      if (index != _lastIndex) {
        _stallRetries = 0;
        _fileRetried = false;
      }
      _lastIndex = index;
      _publish();
    }));
    if (configureSession) unawaited(_configureSession());
  }

  /// Subscripciones a los streams del AudioPlayer (ver constructor). Se cancelan en dispose().
  final List<StreamSubscription<Object?>> _playerSubs = [];

  final LibraryStore _store;

  /// Cierre por inactividad ([kIdleStopAfter]); en pruebas, más corto.
  final Duration idleStopAfter;

  /// Vigilante de parones de la red ([kStallTimeout]); en pruebas, más corto.
  final Duration stallTimeout;

  /// Espera máxima de una búsqueda ([kSeekWait]); en pruebas, más corta.
  final Duration seekWait;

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
  // Fichero de cada canción (null en YouTube) y si su fuente actual es ese fichero (si no, llega por la red).
  List<File?> _queueFiles = const [];
  List<bool> _fromFile = const [];
  // Dirección de audio en uso por canción transmitida y las ya probadas en esta cola (ADR-0031).
  final Map<String, Uri> _streamUris = <String, Uri>{};
  final Map<String, Set<Uri>> _sourcesTried = <String, Set<Uri>>{};
  // Fuente transmitida de cada canción de la cola, reutilizada en cada recarga mientras su dirección no cambie:
  // just_audio registra cada fuente nueva en su servidor local y no la quita nunca, y así una descarga en curso
  // tampoco se repite.
  // ignore: experimental_member_use
  final Map<String, LockCachingAudioSource> _streamSources =
      // ignore: experimental_member_use
      <String, LockCachingAudioSource>{};
  // Escuchar de YouTube (ADR-0021): su dirección, para poder recargarla.
  Uri? _youtubeUri;
  Map<String, String>? _youtubeHeaders;

  /// Hay una cola cargada y no se ha parado. Solo entonces se protege el servicio de un `idle` pasajero.
  bool _active = false;

  /// Parada por una interrupción pasajera (una llamada); sigue sola al acabar. Para el servicio y la interfaz sigue
  /// sonando.
  bool _suspended = false;

  /// Número de la última carga de fuentes: un error de una carga anterior ya no se atiende.
  int _loadSeq = 0;

  int? _lastIndex;
  Timer? _idleStop;
  Timer? _stall;
  Duration _stallFrom = Duration.zero;
  int _stallRetries = 0;

  /// Reintento del fichero local de la canción actual antes de descartarlo (análogo a [_stallRetries], ADR-0046).
  bool _fileRetried = false;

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

  /// Si suena para el usuario: sonando de verdad o parada por una interrupción pasajera.
  bool get _playingForUser => _player.playing || _suspended;

  /// Interrupción del foco de audio (ver la clase). Pasajera (`pause`): se para sin publicarlo como pausa y sigue
  /// al acabar. Definitiva (`unknown`): pausa de verdad. Atenuar (`duck`): Android baja el volumen solo.
  @visibleForTesting
  void handleInterruption(AudioInterruptionEvent event) {
    if (event.begin) {
      switch (event.type) {
        case AudioInterruptionType.pause:
          if (_player.playing) {
            // Antes de pausar: la pausa se publica ya como «suspendida», nunca como pausa.
            _suspended = true;
            unawaited(_guardQuiet(_player.pause));
          }
        case AudioInterruptionType.unknown:
          if (_playingForUser) {
            _suspended = false;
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
      _startPlayback();
      _broadcastState();
    }
  }

  /// Auriculares desenchufados: pausa de verdad.
  @visibleForTesting
  void handleBecomingNoisy() {
    if (!_playingForUser) return;
    _suspended = false;
    unawaited(_guardQuiet(_player.pause));
    _broadcastState();
  }

  /// Las operaciones de cola se ejecutan una detrás de otra, para que dos toques seguidos no se pisen.
  Future<T> _exclusive<T>(Future<T> Function() operation) {
    final run = _serial.then((_) => operation());
    _serial = run.then<void>((_) {}, onError: (Object error) {});
    return run;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Cola y fuentes

  /// Prepara [songs] como cola, empezando por [initialIndex] (la canción tocada se prepara primero: sin red, una
  /// primera canción no guardada ya no impide oír la tocada). Un fallo de la canción inicial al prepararse no
  /// rompe la cola: lo atiende el camino de error (otra dirección, o saltar a la siguiente que pueda sonar).
  Future<bool> _loadQueue(List<Song> songs, int initialIndex) async {
    if (songs.isEmpty) {
      throw const AppException('La biblioteca no tiene canciones.');
    }
    final items = songs
        .map(
          (song) => MediaItem(
            id: song.id,
            title: song.title,
            artist: song.artist.isEmpty ? null : song.artist,
            album: 'Reminiscencia',
            duration: Duration(milliseconds: (song.durationS * 1000).round()),
            artUri: _artUriOf(song),
          ),
        )
        .toList();
    final files = <File?>[];
    for (final song in songs) {
      // Las canciones locales (ADR-0013) tienen su fichero en `audio` y nunca se transmiten.
      files.add(song.local ? File(song.audio) : await _store.audioFile(song));
    }
    final initial = songs[initialIndex];
    if (initial.local && !await files[initialIndex]!.exists()) {
      throw AppException(
        'Falta el archivo de «${initial.title}». Bórrala de la lista y vuelve a añadirla.',
      );
    }
    _cancelTimers();
    _youtubeUri = null;
    _youtubeHeaders = null;
    _queueSongs = songs;
    _queueIds = [for (final song in songs) song.id];
    _queueFiles = files;
    // Se recalcula en _setSources; se fija aquí con la longitud correcta para no dejar una ventana en la que
    // _fromFile tenga distinta longitud que _queueSongs (evita un RangeError).
    _fromFile = List<bool>.filled(songs.length, false);
    _streamUris.clear();
    _streamSources.clear();
    _sourcesTried.clear();
    _truncatedHandled.clear();
    _corruptHandled.clear();
    // Otra cola: deja de esperar red de la canción anterior (si no, al volver la red recargaría la nueva sin querer).
    _waitingForNetwork = false;
    _connectivitySub?.cancel();
    _connectivitySub = null;
    _active = true;
    // Pre-descarga la portada de la canción inicial antes de publicar el MediaItem para que la notificación
    // multimedia (y la vista grande de la pantalla de bloqueo) arranque con artwork y no con un placeholder.
    // Sin esto, muchas canciones arrancan con artUri=null y Android muestra la notificación compacta.
    // 2026-12-22.
    final initialCover = songs[initialIndex].cover;
    if (initialCover != null && _covers != null) {
      final cached = _covers.fileFor(initialCover);
      if (cached == null) {
        // Esperamos hasta ~300 ms a que llegue la portada; si tarda más, seguimos sin ella y
        // `_fillArtwork` la rellenará cuando esté.
        await _covers.ensure(initialCover).timeout(
          const Duration(milliseconds: 300),
          onTimeout: () => false,
        );
        final art = _artUriOf(songs[initialIndex]);
        if (art != null) items[initialIndex] = items[initialIndex].copyWith(artUri: art);
      }
    }
    queue.add(items);
    mediaItem.add(items[initialIndex]);
    _fillArtwork(initialIndex);
    _publish();
    // Cola nueva: se baraja de nuevo (si el aleatorio está activo); las recargas posteriores conservan el orden.
    return _setSources(initialIndex, Duration.zero, freshShuffle: true);
  }

  /// Fuente de la canción [index] de la cola: su fichero si ya está en el teléfono (aunque se descargara después de
  /// cargar la cola), o la transmisión que la guarda mientras suena.
  Future<(AudioSource, bool fromFile)> _sourceFor(int index) async {
    final song = _queueSongs[index];
    final youtube = _youtubeUri;
    if (youtube != null) {
      return (
        YoutubeAudioSource(uri: youtube, headers: _youtubeHeaders, tag: song.id)
            as AudioSource,
        false,
      );
    }
    final file = _queueFiles[index]!;
    if (song.local || await file.exists()) {
      // Una local sin fichero falla al llegar a ella y se salta.
      return (AudioSource.file(file.path, tag: song.id) as AudioSource, true);
    }
    final uri = _streamUris[song.id] ??= _store.audioUri(song);
    (_sourcesTried[song.id] ??= <Uri>{}).add(uri);
    final reused = _streamSources[song.id];
    if (reused != null && reused.uri == uri) {
      // Refrescar posición en el LRU: volver a insertar al final del LinkedHashMap.
      _streamSources.remove(song.id);
      _streamSources[song.id] = reused;
      return (reused as AudioSource, false);
    }
    // LockCachingAudioSource (experimental en just_audio 0.10) transmite y guarda a la vez. Si al pedirla el
    // fichero ya está completo, lo sirve desde el disco sin red.
    // ignore: experimental_member_use
    final source = LockCachingAudioSource(uri, cacheFile: file, tag: song.id);
    _streamSources[song.id] = source;
    // ADR-0049: tope LRU para no acumular buffers nativos en sesiones largas. Las entradas más antiguas se eliminan
    // tras superar 20 (empírico: suficiente para un álbum entero reproduciendo y la pre-carga de la siguiente, sin
    // retener centenares si el usuario salta por mucha canción distinta).
    while (_streamSources.length > _kStreamSourcesMaxLRU) {
      final oldestKey = _streamSources.keys.first;
      _streamSources.remove(oldestKey);
    }
    return (source as AudioSource, false);
  }

  static const int _kStreamSourcesMaxLRU = 20;

  /// (Re)carga todas las fuentes de la cola, comprobando de nuevo qué está guardado, y prepara [index] en
  /// [position]. Es también la forma de recuperarse de un error: tras un error just_audio queda parado y solo una
  /// carga nueva lo vuelve a preparar. Devuelve false si la canción [index] no se pudo preparar (ya se está
  /// atendiendo el error).
  Future<bool> _setSources(
    int index,
    Duration position, {
    bool freshShuffle = false,
  }) async {
    // Antes el bucle hacía `await` SECUENCIAL de `_sourceFor(i)` sobre 500 canciones (cada una hacía un `stat()` de
    // disco) → 200-500 ms antes de sonar al abrir un álbum. Con `Future.wait` se lanzan en paralelo (el disk I/O es
    // concurrent-friendly) y baja a ~50-100 ms (ADR-0049).
    final pairs = await Future.wait(
      List.generate(_queueSongs.length, (i) => _sourceFor(i)),
    );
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
    try {
      await _player.setAudioSources(
        sources,
        initialIndex: index,
        initialPosition: position,
        shuffleOrder: order,
      );
      return true;
    } on PlayerInterruptedException catch (error) {
      // Otra carga la sustituyó: no es un fallo.
      debugPrint('reproductor: carga interrumpida: $error');
      return false;
    } on PlayerException catch (error) {
      // La canción inicial no se pudo preparar: se atiende como cualquier error (errorStream también lo avisa; el
      // número de carga evita atenderlo dos veces).
      debugPrint(
        'reproductor: no se pudo preparar «${_titleAt(index)}»: $error',
      );
      unawaited(_exclusive(() => _recover(index, seq, error)));
      return false;
    }
  }

  String _titleAt(int index) =>
      index >= 0 && index < _queueSongs.length ? _queueSongs[index].title : '';

  Uri? _artUriOf(Song song) {
    final file = _covers?.fileFor(song.cover);
    return file == null ? null : Uri.file(file.path);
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

  void _onPlayerError(PlayerException error) {
    final index = error.index ?? _player.currentIndex;
    if (index == null) return;
    final seq = _loadSeq;
    unawaited(_exclusive(() => _recover(index, seq, error)));
  }

  /// Una canción DESCARGADA (de la web) cuyo fichero dura mucho menos de lo que dice el catálogo está truncada/corrupta:
  /// sonaría a medias y auto-avanzaría (parece un «salto»). Se borra y se re-transmite una vez (no entra en bucle). No
  /// toca las subidas propias (`song.local`), que no se pueden re-descargar.
  void _onDuration(Duration? duration) {
    if (duration == null || !_active) return;
    final index = _player.currentIndex;
    if (index == null ||
        index < 0 ||
        index >= _queueSongs.length ||
        index >= _fromFile.length ||
        !_fromFile[index]) {
      return;
    }
    final song = _queueSongs[index];
    if (song.local || song.durationS <= 0) return;
    final real = duration.inMilliseconds / 1000.0;
    // Margen amplio para no borrar un fichero bueno por redondeos: <80% y al menos 10 s por debajo.
    if (real >= song.durationS * 0.80 || real + 10 >= song.durationS) return;
    if (_truncatedHandled.contains(song.id)) return;
    final seq = _loadSeq;
    final position = _player.position;
    unawaited(
      _exclusive(() async {
        if (!_active || seq != _loadSeq || _player.currentIndex != index) return;
        if (_truncatedHandled.contains(song.id)) return;
        // SIN red NO se borra el fichero descargado (no se podría re-descargar): se preserva y sonará lo que haya;
        // cuando haya conexión, se detecta de nuevo y se re-descarga. No se marca como tratada si estamos offline.
        if (!await _isOnline()) return;
        _truncatedHandled.add(song.id);
        debugPrint(
          'reproductor: «${song.title}» descargada truncada (${real.round()}s < ${song.durationS.round()}s) y hay red; borro y re-transmito',
        );
        await _guardQuiet(() => _store.deleteCachedAudio(song.id));
        _sourcesTried.remove(song.id);
        _streamUris.remove(song.id);
        _streamSources.remove(song.id);
        if (await _setSources(index, position)) _startPlayback();
      }),
    );
  }

  /// Error (o parón sin salida) de la canción [index]. Por orden: si ya está guardada y no sonaba desde el fichero,
  /// se recarga desde el fichero en el mismo punto; si se transmitía, se prueba la siguiente dirección de su audio
  /// (Worker, r2.dev y la web; ADR-0031) en el mismo punto; si no, se salta a la siguiente que pueda sonar sin red. Si
  /// no queda ninguna, se pausa con un aviso. Si la cola cambió o se recargó desde el error, no hace nada.
  Future<void> _recover(int index, int seq, Object error) async {
    if (!_active || seq != _loadSeq) return;
    if (index < 0 || index >= _queueSongs.length) return;
    if (index != (_player.currentIndex ?? index)) {
      debugPrint('reproductor: error de un elemento que no suena: $error');
      return;
    }
    final song = _queueSongs[index];
    final position = _player.position;
    debugPrint('reproductor: «${song.title}» falló: $error');
    if (_youtubeUri != null) {
      _reportError(error);
      _suspended = false;
      await _guardQuiet(_player.pause);
      return;
    }
    final file = _queueFiles[index];
    // Fichero LOCAL/cacheado que falla al decodificar: NO saltar de inmediato. Se reintenta el fichero una vez (un
    // error de MediaCodec suele ser pasajero). Si sigue fallando: SOLO con conexión y si es canción de la web se borra
    // y re-descarga (una vez, `_corruptHandled`, para no entrar en bucle). SIN red NUNCA se borra un fichero descargado
    // (no se podría recuperar) ni se toca la red: se preserva el fichero y se pasa a otra que pueda sonar sin red.
    if (_fromFile[index]) {
      if (!_fileRetried) {
        _fileRetried = true;
        debugPrint('reproductor: «${song.title}» (fichero) falló; reintento el fichero');
        if (await _setSources(index, position)) {
          _startPlayback();
          return;
        }
      }
      if (!song.local &&
          !_corruptHandled.contains(song.id) &&
          await _isOnline()) {
        _corruptHandled.add(song.id);
        debugPrint('reproductor: «${song.title}» cacheada corrupta y hay red; la borro y re-transmito');
        await _guardQuiet(() => _store.deleteCachedAudio(song.id));
        _sourcesTried.remove(song.id);
        _streamUris.remove(song.id);
        _streamSources.remove(song.id);
        if (await _setSources(index, position)) {
          _startPlayback();
          return;
        }
      }
      // Sin red (o ya intentado, o subida propia): preservar el fichero y saltar a otra reproducible sin conexión.
      await _skipUnavailable(index);
      return;
    }
    // Transmitida: si ya se guardó mientras sonaba, sigue desde el fichero.
    if (file != null && await file.exists()) {
      debugPrint(
        'reproductor: «${song.title}» ya está guardada; sigue desde el fichero',
      );
      if (await _setSources(index, position)) {
        _startPlayback();
      }
      return;
    }
    // Guardia de red (2026-11-23): un error del player con la red CAÍDA no debe saltar la canción NI quemar
    // fallbacks. Igual que en `_onStall`, marcamos espera y la escucha de conectividad reanudará la misma canción
    // desde el mismo punto cuando vuelva la red (ADR-0036/0046). Antes el `_recover` iba directo a
    // fallback→skipUnavailable y una pérdida transitoria de red (packet loss de 1-2 s que ya volvió al chequear,
    // o caída real) saltaba la canción.
    if (!await _isOnline()) {
      debugPrint(
        'reproductor: «${song.title}» falló sin cobertura; espero a reanudar (no salto)',
      );
      _waitingForNetwork = true;
      _ensureConnectivityWatch();
      await _guardQuiet(_player.pause);
      return;
    }
    final next = nextFallbackUri(
      song: song,
      cached: false,
      sources: _store.audioUris(song),
      tried: _sourcesTried[song.id] ?? const <Uri>{},
    );
    if (next != null) {
      debugPrint('reproductor: «${song.title}»: reintento desde ${next.host}');
      _streamUris[song.id] = next;
      if (await _setSources(index, position)) {
        _startPlayback();
      }
      return;
    }
    // Agotados fallbacks: re-chequear online. Si en este breve lapso la red se cayó, esperar en vez de saltar.
    if (!await _isOnline()) {
      debugPrint(
        'reproductor: «${song.title}» sin fallbacks y la red cayó; espero a reanudar',
      );
      _waitingForNetwork = true;
      _ensureConnectivityWatch();
      await _guardQuiet(_player.pause);
      return;
    }
    await _skipUnavailable(index);
  }

  /// Salta a la siguiente canción que puede sonar sin red (comprobando de nuevo lo guardado). Si no hay, pausa.
  Future<void> _skipUnavailable(int index) async {
    final song = _queueSongs[index];
    final streamed = !_fromFile[index];
    final playable = [
      for (var i = 0; i < _queueSongs.length; i++)
        playableOffline(
          song: _queueSongs[i],
          cached: _queueFiles[i] != null && await _queueFiles[i]!.exists(),
        ),
    ];
    // La que acaba de fallar no se vuelve a intentar en este salto. Con repetir-todo se envuelve (hallazgo BAJO-6).
    final next = nextAvailableIndex(
      playable,
      index,
      wrap: _player.loopMode == LoopMode.all,
    );
    if (next != null) {
      if (await _setSources(next, Duration.zero)) {
        _startPlayback();
      }
    } else {
      _suspended = false;
      await _guardQuiet(_player.pause);
    }
    // Se muestra después de arrancar, porque _startPlayback limpia el error anterior.
    final reason = streamed
        ? '«${song.title}» no está guardada y no hay conexión.'
        : 'No se pudo reproducir «${song.title}».';
    _error.value = next == null
        ? '$reason No quedan canciones que sonar sin conexión.'
        : '$reason Paso a la siguiente.';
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
        // Cobertura caída: NO saltar. Se espera y se reanuda sola cuando vuelve la red (ADR-0036/0046).
        if (!await _isOnline()) {
          _waitingForNetwork = true;
          _ensureConnectivityWatch();
          debugPrint(
            'reproductor: sin conexión; espero a reanudar «${_titleAt(index)}» (no salto)',
          );
          return;
        }
        // Con conexión pero la fuente no responde: reintento desde el mismo punto. Incrementamos el contador
        // ANTES de _setSources porque _setSources pone _stallRetries=0 (al ser el camino normal de cambiar de
        // pista); si no, los reintentos nunca se cuentan y nos quedamos en bucle infinito reintentando la
        // misma canción (2026-11-24).
        if (_stallRetries < kStallMaxRetries) {
          _stallRetries += 1;
          final attempt = _stallRetries;
          debugPrint(
            'reproductor: «${_titleAt(index)}» parada; reintento $attempt/$kStallMaxRetries desde el mismo punto',
          );
          if (await _setSources(index, position)) {
            _stallRetries = attempt; // _setSources lo había reseteado; recuperamos el contador
            _startPlayback();
          }
          return;
        }
        // Reintento ya agotado y hay conexión: la fuente está caída; recuperar o, si no, saltar.
        await _recover(index, seq, const AppException('la red no responde'));
      }),
    );
  }

  /// Escucha los cambios de conectividad una sola vez. Cuando vuelve la red y había una canción transmitida esperando,
  /// la reanuda desde donde se quedó en vez de saltarla.
  void _ensureConnectivityWatch() {
    _connectivitySub ??= _connectivityChanges().listen(
      (_) => unawaited(_tryResumeOnReconnect()),
    );
    // La red pudo volver ENTRE la comprobación offline y esta suscripción (connectivity_plus no emite el estado actual
    // al suscribirse): se re-comprueba una vez para no quedarse esperando un cambio que ya pasó.
    unawaited(_tryResumeOnReconnect());
  }

  /// Si se estaba esperando red y ya la hay, reanuda la canción desde donde se quedó. Solo deja de esperar (y cancela
  /// la escucha) si la reanudación FUNCIONÓ; si falla (red inestable, servidor aún caído), se sigue esperando y otro
  /// cambio de red lo reintenta, para no dejar al usuario en pausa sin recuperación (ADR-0046).
  Future<void> _tryResumeOnReconnect() async {
    if (!_waitingForNetwork || !_active) return;
    if (!await _isOnline()) return;
    final seq = _loadSeq;
    await _exclusive(() async {
      if (!_active || seq != _loadSeq || !_waitingForNetwork) return;
      final index = _player.currentIndex;
      if (index == null || index < 0 || index >= _queueSongs.length) return;
      if (_fromFile[index]) {
        _waitingForNetwork = false;
        _connectivitySub?.cancel();
        _connectivitySub = null;
        return; // ya suena desde el fichero local
      }
      debugPrint('reproductor: vuelve la conexión; reanudo «${_titleAt(index)}»');
      if (await _setSources(index, _player.position)) {
        _startPlayback();
        _waitingForNetwork = false;
        _connectivitySub?.cancel();
        _connectivitySub = null;
      }
    });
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
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Órdenes

  @override
  Future<void> playAt(List<Song> songs, int index) => _exclusive(() async {
    if (index < 0 || index >= songs.length) {
      throw const AppException('Esa canción ya no está disponible.');
    }
    // El usuario elige una canción: cualquier espera de red de la anterior queda sin efecto (que no recargue sola luego).
    _waitingForNetwork = false;
    _connectivitySub?.cancel();
    _connectivitySub = null;
    bool ready;
    try {
      // Siempre se carga (nunca se busca): una carga acaba siempre, lista o con error, y vuelve a mirar lo guardado.
      // Buscar no sirve: tras un error just_audio queda parado y no se prepara, y si la fuente de destino falla, la
      // búsqueda no acaba nunca y bloquearía la cola de órdenes (y con ella la recuperación del error).
      if (_sameQueue(songs)) {
        // ADR-0049: si la cola es idéntica y just_audio ya la tiene cargada, basta un seek al índice: no reconstruyen
        // ni recargan las sources (antes `_setSources` las reconstruía enteras → hasta 50-100 ms extra y un
        // cortocircuito del buffer en curso). `shuffleModeEnabled` y `shuffleIndices` quedan tal cual, porque la cola
        // no ha cambiado. Si just_audio no está en estado válido (idle o error) caemos al camino de recarga.
        try {
          await _player.seek(Duration.zero, index: index);
          ready = true;
        } catch (_) {
          ready = await _setSources(index, Duration.zero);
        }
      } else {
        ready = await _loadQueue(songs, index);
      }
    } on AppException {
      rethrow;
    } catch (error) {
      throw AppException(describePlayerError(error));
    }
    // Si no se pudo preparar, el camino de error ya decide (otra dirección o la siguiente que pueda sonar).
    if (ready) _startPlayback();
  });

  @override
  Future<void> playStream({
    required String id,
    required String title,
    required String artist,
    required Uri uri,
    Duration? duration,
    Map<String, String>? headers,
  }) => _exclusive(() async {
    final queueId = 'yt-$id';
    final item = MediaItem(
      id: queueId,
      title: title,
      artist: artist.isEmpty ? null : artist,
      album: 'YouTube',
      duration: duration,
    );
    _cancelTimers();
    queue.add([item]);
    _youtubeUri = uri;
    _youtubeHeaders = headers;
    // Marcador para la cola: nunca se busca en la biblioteca ni se guarda.
    _queueSongs = [
      Song(
        id: queueId,
        title: title,
        artist: artist,
        year: null,
        tags: const [],
        folderId: null,
        durationS: (duration?.inMilliseconds ?? 0) / 1000,
        license: '',
        audio: '',
      ),
    ];
    _queueIds = [queueId];
    _queueFiles = const [null];
    _fromFile = const [false];
    _streamUris.clear();
    _streamSources.clear();
    _sourcesTried.clear();
    _active = true;
    _loadSeq += 1;
    try {
      await _player.setAudioSources([
        YoutubeAudioSource(uri: uri, headers: headers, tag: queueId),
      ]);
    } catch (error) {
      await _clearQueue();
      throw AppException(describePlayerError(error));
    }
    mediaItem.add(item);
    _publish();
    _startPlayback();
  });

  /// Arranca la reproducción sin esperar a que termine la canción (el Future de just_audio dura hasta el final).
  void _startPlayback() {
    _error.value = null;
    // Al pedir que suene, deja de estar suspendida; play() marca playing antes de volver.
    unawaited(_player.play().catchError((Object error) => _reportError(error)));
    _suspended = false;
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
    _startPlayback();
  }

  @override
  Future<void> playNext() => _guard(() async {
    // Final de la cola sin repetir: antes, nextIndex quedaba null y «Siguiente» no hacía nada (el usuario se
    // quedaba bloqueado al acabar el aleatorio o la última canción de la lista, 22-nov-2026). Ahora se cicla:
    //  - En aleatorio: re-baraja y arranca por el primero del nuevo orden (como Spotify).
    //  - En modo normal: vuelve al índice 0 de la cola.
    if (_player.nextIndex == null && _queueIds.isNotEmpty) {
      if (_player.shuffleModeEnabled) {
        await _player.shuffle();
      }
      _publishIndexOptimistically(0);
      await _bounded(_player.seek(Duration.zero, index: 0));
      return;
    }
    _publishIndexOptimistically(_player.nextIndex);
    await _bounded(_player.seekToNext());
  });

  /// Como en cualquier reproductor: pasados unos segundos, «Anterior» vuelve al principio de la canción.
  @override
  Future<void> playPrevious() => _guard(() async {
    if (_player.position > kRestartThreshold) {
      await _bounded(_player.seek(Duration.zero));
      return;
    }
    // Primera canción de la cola sin loop: antes `!hasPrevious` reiniciaba al segundo 0 y ya está. Ahora cicla
    // al último (natural: te lleva al final para que puedas escuchar lo último del aleatorio o del álbum).
    if (!_player.hasPrevious && _queueIds.isNotEmpty) {
      final last = _queueIds.length - 1;
      _publishIndexOptimistically(last);
      await _bounded(_player.seek(Duration.zero, index: last));
      return;
    }
    _publishIndexOptimistically(_player.previousIndex);
    await _bounded(_player.seekToPrevious());
  });

  /// Publica YA la metadata de la canción de destino de un salto (título, artista y portada), sin esperar a que just_audio
  /// transite de índice: así la interfaz cambia al instante en lugar de quedarse varios segundos con la canción anterior
  /// mientras se bufferea la siguiente (ADR-0046). `nextIndex`/`previousIndex` respetan el orden aleatorio y el modo de
  /// repetición. Es optimista: `currentIndexStream` confirma o corrige el índice real cuando la transición termina, y no se
  /// toca `_lastIndex` (lo gobierna ese stream). No modifica el reproductor.
  void _publishIndexOptimistically(int? index) {
    final items = queue.value;
    if (_active && index != null && index >= 0 && index < items.length && index != _lastIndex) {
      mediaItem.add(items[index]);
      _fillArtwork(index);
      if (index < _queueSongs.length) _applyGain(_queueSongs[index]); // volumen al instante en el salto (ADR-0046)
      _publish();
    }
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
  /// Best-effort; sin `gainDb`, volumen pleno y sin realce.
  void _applyGain(Song song) {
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

  /// Ganancia de realce aplicada ahora mismo (dB), para las pruebas.
  @visibleForTesting
  double get currentLoudnessGainDb => _loudness.targetGain;

  @override
  Future<void> play() async {
    if (_queueIds.isEmpty) return;
    _startPlayback();
  }

  @override
  Future<void> pause() async {
    final wasSuspended = _suspended;
    _suspended = false;
    // Si el usuario pausa mientras se esperaba cobertura, se deja de esperar: al volver la red NO debe arrancar sola.
    _waitingForNetwork = false;
    _connectivitySub?.cancel();
    _connectivitySub = null;
    await _guard(_player.pause);
    // Si ya estaba parada por una interrupción, pausar no cambia el reproductor: hay que publicarlo.
    if (wasSuspended) _broadcastState();
  }

  /// Para la música, cierra el servicio y su notificación y deja el reproductor vacío: sin canción ni cola, así
  /// la interfaz no muestra una canción que ya no está cargada.
  @override
  Future<void> stop() async {
    _active = false;
    _suspended = false;
    _waitingForNetwork = false;
    _connectivitySub?.cancel();
    _connectivitySub = null;
    _loadSeq += 1;
    _cancelTimers();
    await _guardQuiet(_player.stop);
    await _clearQueue();
    await super.stop();
  }

  Future<void> _clearQueue() async {
    _active = false;
    _queueIds = const [];
    _queueSongs = const [];
    _queueFiles = const [];
    _fromFile = const [];
    _streamUris.clear();
    _streamSources.clear();
    _sourcesTried.clear();
    _truncatedHandled.clear();
    _corruptHandled.clear();
    _waitingForNetwork = false;
    _connectivitySub?.cancel();
    _connectivitySub = null;
    _youtubeUri = null;
    _youtubeHeaders = null;
    _suspended = false;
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
    _broadcastScheduled = false;
    _cancelTimers();
    _connectivitySub?.cancel();
    _connectivitySub = null;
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
  Future<void> skipToQueueItem(int index) async {
    await _guard(() => _bounded(_player.seek(Duration.zero, index: index)));
    _startPlayback();
  }

  @override
  Future<void> seek(Duration position) =>
      _guard(() => _bounded(_player.seek(position)));

  /// Espera una búsqueda de just_audio como mucho [seekWait]: solo acaba cuando la canción queda lista, y si su
  /// fuente falla no acaba nunca (el error llega por errorStream y lo atiende el camino de error).
  Future<void> _bounded(Future<void> seek) => seek.timeout(
    seekWait,
    onTimeout: () => debugPrint('reproductor: la búsqueda no terminó'),
  );

  @override
  Future<void> setShuffle(bool enabled) => _guard(() async {
    // Al activarlo se baraja de nuevo, como en cualquier reproductor.
    if (enabled) await _player.shuffle();
    await _player.setShuffleModeEnabled(enabled);
  });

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
    if (!_active || _youtubeUri != null) return false;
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
          (state == ProcessingState.idle && _player.playing),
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
      position: _player.position,
      duration: duration ?? Duration.zero,
      playing: _player.playing,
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
          playing: _player.playing,
          suspended: _suspended,
        ),
        playing: playing,
        updatePosition: _player.position,
        bufferedPosition: _player.bufferedPosition,
        speed: _player.speed,
        queueIndex: _player.currentIndex,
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
