// ignore_for_file: experimental_member_use

import 'dart:async';

import 'package:just_audio/just_audio.dart';

/// Una carga de fuentes que pidió el handler: qué fuentes, desde qué canción y en qué punto.
class LoadCall {
  LoadCall(this.sources, this.initialIndex, this.initialPosition, [this.shuffleOrder]);

  final List<AudioSource> sources;
  final int? initialIndex;
  final Duration? initialPosition;
  final ShuffleOrder? shuffleOrder;

  /// Dirección de la fuente [index]: `file://…` si suena desde el fichero, la de la red si se transmite.
  Uri uriAt(int index) => switch (sources[index]) {
    final LockCachingAudioSource source => source.uri,
    final UriAudioSource source => source.uri,
    _ => throw StateError('fuente inesperada'),
  };

  /// Se transmite (guardándola o directa), no suena desde un fichero.
  bool streamedAt(int index) => uriAt(index).scheme != 'file';

  /// Se transmite y se guarda a la vez. Si no, y se transmite, va directa de la red al reproductor.
  bool savedWhileStreaming(int index) =>
      sources[index] is LockCachingAudioSource;
}

/// Reproductor falso con la misma forma que just_audio 0.10, para probar SonidosAudioHandler sin plataforma. Falla como el
/// real en Android (leído en su código, 0.10.6, y comprobado en el emulador):
/// - tras un error queda en `idle` con `playing` como estaba, y solo una carga nueva lo prepara;
/// - la posición solo avanza sonando ([playFor]). En cuanto un error lo para, vuelve a ser la de la última vez que arrancó, saltó
///   o se pausó: por dónde iba hay que calcularlo con la hora y lo cargado, que van en los avisos;
/// - buscar una canción cuya fuente falla no termina nunca: cambia de índice, avisa por errorStream y el Future se queda
///   esperando;
/// - buscar mientras carga no hace nada, y termina al momento; pero olvida qué canción estaba cargando: si la carga falla, se
///   queda en la primera de la lista;
/// - una carga nueva interrumpe la que estuviera en marcha (PlayerInterruptedException), salvo que esa sea la primera desde
///   que el reproductor estaba en `idle`: entonces espera a que termine, y si no termina, no empieza nunca. Solo `stop` la
///   libera;
/// - a una canción le quedan menos de 5 s y la siguiente falla: se queda en `buffering` sin fin y sin dar error;
/// - al acabar la lista sigue diciendo que suena, y `play()` no hace nada; buscar el final de la última canción la acaba, y tampoco
///   termina;
/// - `currentIndexStream` repite el índice en cada aviso de reproducción, y al empezar una carga o una búsqueda todavía da el
///   de antes;
/// - una lista nueva tarda en llegar a Android ([travelTime]): hasta entonces sigue la de antes, y buscar se hace en ella;
/// - `shuffle()` no le pasa a Android el orden nuevo ([androidOrder]): solo lo hacen cargar o cambiar la lista.
class FakeAudioPlayer implements AudioPlayer {
  final _events = StreamController<PlaybackEvent>.broadcast(sync: true);
  final _errors = StreamController<PlayerException>.broadcast(sync: true);
  final _playing = StreamController<bool>.broadcast(sync: true);
  final _index = StreamController<int?>.broadcast(sync: true);

  final List<LoadCall> loads = [];
  final List<String> log = [];

  /// Índices cuya carga falla (la canción no se puede preparar): setAudioSources lanza y se avisa por errorStream.
  /// Buscar uno de ellos, como en just_audio, no acaba nunca: falla y el Future de seek se queda esperando.
  final Set<int> failingIndexes = {};

  /// Índices cuya carga falla SOLO desde el fichero local (el streaming de ese índice sí funciona): simula un fichero
  /// descargado corrupto que, al re-transmitirlo, suena bien.
  final Set<int> failingFileIndexes = {};

  /// Fallos más finos: por la fuente concreta que se le ha dado (dirección, si guarda o va directa…).
  bool Function(int index, AudioSource source)? failWhen;

  /// Cargas que no terminan ni dan error, como un servidor que acepta la conexión y no contesta: hasta que otra las
  /// interrumpe o la prueba llama a [finishLoad].
  bool Function(int index, AudioSource source)? hangWhen;
  Completer<Duration?>? _hanging;

  /// La carga colgada es la primera desde que el reproductor estaba parado: las siguientes esperan a que termine.
  bool _hangingFirst = false;

  /// Hay una carga colgada.
  bool get hanging => _hanging != null;

  /// Cargas que se han pedido mientras había otra colgada y no han llegado a empezar.
  int blockedLoads = 0;

  /// Termina bien la carga que estaba colgada.
  void finishLoad() {
    final pending = _hanging;
    _hanging = null;
    if (pending == null) throw StateError('no hay ninguna carga colgada');
    setState(ProcessingState.ready);
    pending.complete(_duration);
  }

  bool _isFile(int index, List<AudioSource> sources) {
    final source = sources[index];
    return source is UriAudioSource && source.uri.scheme == 'file';
  }

  bool _fails(int index, List<AudioSource> sources) =>
      failingIndexes.contains(index) ||
      (failingFileIndexes.contains(index) && _isFile(index, sources)) ||
      (failWhen?.call(index, sources[index]) ?? false);

  ProcessingState _state = ProcessingState.idle;
  bool _isPlaying = false;
  int? _currentIndex;
  Duration _position = Duration.zero;

  /// Lo que lleva sonando desde que arrancó, saltó o se pausó por última vez.
  Duration _playedFor = Duration.zero;

  bool get _sounding => _isPlaying && _state == ProcessingState.ready;

  /// Suena un rato.
  void playFor(Duration time) {
    if (!_sounding) throw StateError('no está sonando');
    _playedFor += time;
    _emit();
  }

  /// La posición que da en este momento pasa a ser la del último aviso.
  void _mark() {
    if (_sounding) _position += _playedFor;
    _playedFor = Duration.zero;
  }

  /// Ha olvidado qué canción estaba cargando (se buscó mientras cargaba).
  bool _forgot = false;

  @override
  Stream<PlaybackEvent> get playbackEventStream => _events.stream;

  @override
  Stream<PlayerException> get errorStream => _errors.stream;

  @override
  Stream<bool> get playingStream => _playing.stream;

  @override
  Stream<int?> get currentIndexStream => _index.stream;

  @override
  Stream<bool> get shuffleModeEnabledStream => const Stream.empty();

  @override
  Stream<LoopMode> get loopModeStream => const Stream.empty();

  @override
  Stream<PositionDiscontinuity> get positionDiscontinuityStream =>
      const Stream.empty();

  @override
  ProcessingState get processingState => _state;

  @override
  bool get playing => _isPlaying;

  @override
  int? get currentIndex =>
      _forgot && _state == ProcessingState.idle ? 0 : _currentIndex;

  @override
  Duration get position => _sounding ? _position + _playedFor : _position;

  Duration? _buffered;

  /// Hasta dónde está cargada la canción; si no se dice otra cosa, hasta donde suena.
  @override
  Duration get bufferedPosition => _buffered ?? _position + _playedFor;

  /// Lo que necesita Android por delante para dar por lista una canción (`bufferForPlayback`).
  static const Duration playbackThreshold = Duration(seconds: 5);

  /// La siguiente canción falla al cargarse por adelantado.
  bool get _nextFails {
    final next = nextIndex;
    return next != null && _fails(next, loads.last.sources);
  }

  /// La siguiente ha acabado llegando: la que estaba atascada en sus últimos segundos sigue.
  void nextArrives() {
    failingIndexes.clear();
    failWhen = null;
    setState(ProcessingState.ready);
  }

  Duration? _duration = const Duration(minutes: 3);
  final _durationCtrl = StreamController<Duration?>.broadcast(sync: true);

  @override
  Duration? get duration => _duration;

  @override
  Stream<Duration?> get durationStream => _durationCtrl.stream;

  /// Simula la duración real del fichero (para probar la detección de descarga truncada).
  void setDuration(Duration? value) {
    _duration = value;
    _durationCtrl.add(value);
  }

  /// Lo que dura lo que se cargue a partir de ahora, si no es lo mismo que lo de antes.
  Duration? nextDuration;

  @override
  double get speed => 1.0;

  /// Aleatorio simulado: la prueba lo activa y fija el orden; el handler conserva ese orden entre recargas.
  bool shuffleEnabled = false;
  List<int> shuffleIndicesValue = const [];

  /// El orden aleatorio que tiene Android, que es el que sigue la lista sola al acabar cada canción.
  List<int> androidOrder = const [];

  @override
  bool get shuffleModeEnabled => shuffleEnabled;

  @override
  List<int> get shuffleIndices => shuffleIndicesValue;

  @override
  Future<void> setShuffleModeEnabled(bool enabled) async {
    shuffleEnabled = enabled;
  }

  /// La canción actual, la primera, como el DefaultShuffleOrder de just_audio; las demás, del revés, para que se sepa el orden.
  @override
  Future<void> shuffle() async {
    if (loads.isEmpty) return;
    final current = currentIndex ?? 0;
    shuffleIndicesValue = [
      current,
      for (var i = loads.last.sources.length - 1; i >= 0; i -= 1)
        if (i != current) i,
    ];
  }

  @override
  List<AudioSource> get audioSources =>
      loads.isEmpty ? const [] : loads.last.sources;

  @override
  Future<void> removeAudioSourceRange(int start, int end) async {
    if (start != end) throw UnimplementedError('la cola no se cambia así');
    androidOrder = List.of(shuffleIndicesValue);
  }

  LoopMode loopModeValue = LoopMode.off;

  @override
  LoopMode get loopMode => loopModeValue;

  @override
  bool get hasPrevious => previousIndex != null;

  @override
  int? get nextIndex => _relative(1);

  @override
  int? get previousIndex => _relative(-1);

  int? _relative(int step) {
    final current = _currentIndex;
    final length = audioSources.length;
    if (current == null || length == 0) return null;
    if (loopMode == LoopMode.one) return current;
    final order = shuffleEnabled && shuffleIndices.length == length
        ? shuffleIndices
        : [for (var i = 0; i < length; i += 1) i];
    final place = order.indexOf(current) + step;
    if (place >= 0 && place < length) return order[place];
    return loopMode == LoopMode.all ? order[place % length] : null;
  }

  void _emit() {
    _events.add(
      PlaybackEvent(
        processingState: _state,
        updateTime: DateTime.now().subtract(_playedFor),
        updatePosition: _position,
        bufferedPosition: bufferedPosition,
        duration: _duration,
        currentIndex: currentIndex,
      ),
    );
    // Con el índice retenido, el nativo todavía no ha llegado a la canción nueva.
    _index.add(_heldIndex == null ? currentIndex : _beforeHeld);
  }

  /// Simula un cambio de estado del reproductor nativo.
  void setState(ProcessingState state, {Duration? position, Duration? buffered}) {
    _mark();
    _state = state;
    if (position != null) _position = position;
    _buffered = buffered;
    _emit();
  }

  /// Simula un error de la canción que suena: idle y aviso por errorStream, como just_audio 0.10. La posición que da entonces no
  /// es la del corte.
  void fail(int index, [String message = 'Source error']) {
    _state = ProcessingState.idle;
    _emit();
    _playedFor = Duration.zero;
    _errors.add(PlayerException(0, message, index));
  }

  /// Un aviso de error suelto, sin que el reproductor se pare (el de una carga cancelada, por ejemplo).
  void reportError(int code, String message, int index) =>
      _errors.add(PlayerException(code, message, index));

  /// La canción se acaba y la cola pasa sola a [index], como en una reproducción seguida.
  void advanceTo(int index) {
    _currentIndex = index;
    _position = Duration.zero;
    _playedFor = Duration.zero;
    _index.add(index);
    if (_fails(index, loads.last.sources)) {
      fail(index);
    } else {
      setState(ProcessingState.ready);
    }
  }

  /// Lo que tarda una lista nueva en llegar a Android: just_audio la prepara antes canción a canción. Mientras viaja, el
  /// reproductor sigue con la de antes.
  Duration travelTime = Duration.zero;
  int _travels = 0;
  int _generation = 0;

  /// Hay una lista pedida que aún no ha llegado a Android.
  bool get travelling => _travels > 0;

  @override
  Future<Duration?> setAudioSources(
    List<AudioSource> audioSources, {
    bool preload = true,
    int? initialIndex,
    Duration? initialPosition,
    ShuffleOrder? shuffleOrder,
  }) async {
    final generation = ++_generation;
    if (travelTime > Duration.zero) {
      _travels += 1;
      await Future<void>.delayed(travelTime);
      _travels -= 1;
      if (generation != _generation) {
        throw PlayerInterruptedException('Loading interrupted');
      }
    }
    // Replica lo que just_audio hace con el ShuffleOrder al cargar (just_audio.dart _init + _load): lo reinicia a
    // identidad y luego llama shuffle(). Sin esto el test no probaría el comportamiento REAL del orden aleatorio.
    if (shuffleOrder != null) {
      shuffleOrder.clear();
      shuffleOrder.insert(0, audioSources.length);
      shuffleOrder.shuffle();
    }
    final pending = _hanging;
    if (pending != null) {
      if (_hangingFirst) {
        blockedLoads += 1;
        await pending.future;
      } else {
        _hanging = null;
        pending.completeError(PlayerInterruptedException('Loading interrupted'));
      }
    }
    final first = _state == ProcessingState.idle;
    if (_currentIndex != null) _index.add(_currentIndex);
    loads.add(LoadCall(audioSources, initialIndex, initialPosition, shuffleOrder));
    _duration = nextDuration ?? _duration;
    androidOrder = List.of(shuffleOrder?.indices ?? shuffleIndicesValue);
    _forgot = false;
    _currentIndex = initialIndex ?? 0;
    _position = initialPosition ?? Duration.zero;
    _playedFor = Duration.zero;
    _heldIndex = null;
    _index.add(_currentIndex);
    final idx = _currentIndex!;
    if (hangWhen?.call(idx, audioSources[idx]) ?? false) {
      setState(ProcessingState.loading);
      _hangingFirst = first;
      return (_hanging = Completer<Duration?>()).future;
    }
    // failingFileIndexes: falla SOLO cuando la fuente de ese índice es el fichero local (para probar que, tras borrar
    // un fichero corrupto, el re-streaming SÍ suena).
    if (_fails(idx, audioSources)) {
      fail(idx);
      throw PlayerException(0, 'Source error', idx);
    }
    setState(ProcessingState.ready);
    _durationCtrl.add(_duration); // como just_audio: al preparar, publica la duración real del fichero
    return _duration;
  }

  /// Si está activo, un cambio de índice por `seek` NO se emite por `currentIndexStream` hasta llamar a [emitHeldIndex]. Sirve
  /// para probar la publicación optimista del handler: la metadata debe cambiar sin esperar a que el índice real transite.
  bool holdIndexStream = false;
  int? _heldIndex;
  int? _beforeHeld;
  void emitHeldIndex() {
    if (_heldIndex != null) {
      _index.add(_heldIndex);
      _heldIndex = null;
    }
  }

  /// Las búsquedas tardan en llegar, como con una canción que se transmite: su Future acaba con [arrive], y una nueva da por
  /// acabada la anterior (`abortSeek`).
  bool slowSeeks = false;
  Completer<void>? _arriving;

  /// Hay una búsqueda que todavía no ha llegado.
  bool get arriving => _arriving != null;

  /// La siguiente búsqueda ni se intenta: Android la rechaza (`seekTo` lanza) y no avisa por errorStream.
  bool refusesSeek = false;

  /// Llega la canción o el punto que se buscó en último lugar.
  void arrive() {
    setState(ProcessingState.ready);
    _arriving?.complete();
    _arriving = null;
  }

  @override
  Future<void> seek(Duration? position, {int? index}) {
    log.add('seek:${index ?? _currentIndex}');
    if (refusesSeek) {
      refusesSeek = false;
      return Future<void>.error(StateError('búsqueda rechazada'));
    }
    if (travelling) return Future<void>.value(); // se hace en la lista de antes, y se pierde
    if (_state == ProcessingState.loading) {
      _forgot = true;
      return Future<void>.value();
    }
    _arriving?.complete();
    _arriving = null;
    _index.add(_currentIndex);
    if (index != null && index != _currentIndex) {
      if (holdIndexStream) {
        _beforeHeld = _currentIndex;
        _heldIndex = index;
      }
      _currentIndex = index;
      if (!holdIndexStream) _index.add(index);
    }
    _position = position ?? Duration.zero;
    _playedFor = Duration.zero;
    if (_state != ProcessingState.idle &&
        loads.isNotEmpty &&
        _fails(_currentIndex!, loads.last.sources)) {
      // En Android, `seek` solo responde cuando la canción de destino queda lista; si su fuente falla, avisa del error y no
      // responde nunca (`completeSeek` solo se llama en STATE_READY, y `sendError` no toca `seekResult`). Esta simulación
      // lo daba por terminado, y por eso las pruebas no vieron que tocar una canción rota dejaba bloqueado el reproductor.
      scheduleMicrotask(() => fail(_currentIndex!));
      return Completer<void>().future;
    }
    final length = _duration;
    if (_state != ProcessingState.idle &&
        loads.isNotEmpty &&
        length != null &&
        length - _position < playbackThreshold &&
        _nextFails) {
      // Ya está entera, pero hasta tener 5 s por delante Android espera a la siguiente. La búsqueda tampoco termina.
      setState(ProcessingState.buffering, buffered: length);
      return Completer<void>().future;
    }
    if (_state != ProcessingState.idle && length != null && _position >= length && nextIndex == null) {
      setState(ProcessingState.buffering);
      scheduleMicrotask(() => setState(ProcessingState.completed));
      return Completer<void>().future;
    }
    if (slowSeeks) {
      setState(ProcessingState.buffering);
      return (_arriving = Completer<void>()).future;
    }
    _buffered = null;
    // Acabada la lista, buscar la vuelve a poner en marcha.
    if (_state == ProcessingState.completed) _state = ProcessingState.ready;
    _emit();
    return Future<void>.value();
  }

  // Normalización de volumen (ADR-0046): se guarda el último valor para poder comprobarlo en las pruebas.
  double volumeValue = 1.0;
  @override
  Future<void> setVolume(double volume) async => volumeValue = volume;

  @override
  Future<void> seekToNext() =>
      seek(Duration.zero, index: (_currentIndex ?? 0) + 1);

  @override
  Future<void> seekToPrevious() =>
      seek(Duration.zero, index: (_currentIndex ?? 0) - 1);

  @override
  Future<void> play() async {
    log.add('play');
    if (_isPlaying) return;
    _isPlaying = true;
    _playing.add(true);
    _emit();
  }

  @override
  Future<void> pause() async {
    log.add('pause');
    if (!_isPlaying) return;
    _mark();
    _isPlaying = false;
    _playing.add(false);
    _emit();
  }

  /// Android no contesta al pararlo: se para, pero el Future no acaba.
  bool stopHangs = false;

  @override
  Future<void> stop() async {
    log.add('stop');
    _generation += 1;
    final pending = _hanging;
    _hanging = null;
    pending?.completeError(PlayerInterruptedException('Loading interrupted'));
    _mark();
    _isPlaying = false;
    _playing.add(false);
    setState(ProcessingState.idle);
    if (stopHangs) await Completer<void>().future;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
