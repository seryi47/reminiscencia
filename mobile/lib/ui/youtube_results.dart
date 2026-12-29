import 'dart:async';

import 'package:flutter/material.dart';
import 'package:wakelock_plus/wakelock_plus.dart';

import '../app_error.dart';
import '../arriving_audio.dart';
import '../duplicates.dart';
import '../local_audio.dart';
import '../playback.dart';
import '../services.dart';
import '../shared_upload.dart';
import '../theme.dart';
import '../upload_tracker.dart';
import '../youtube_foreground.dart' as fg;
import '../youtube_importer.dart';
import '../youtube_imports_store.dart';
import '../youtube_stream.dart';
import 'common.dart';

/// Wrapper que permite silenciar WakeLock en tests (no hay plugin nativo disponible).
typedef WakelockToggle = Future<void> Function(bool enable);
WakelockToggle wakelockToggle = (enable) => enable
    ? WakelockPlus.enable()
    : WakelockPlus.disable();

enum YoutubeDownloadState { idle, running, queued, error }

class YoutubeDownload {
  const YoutubeDownload(
    this.state, [
    this.message = '',
    this.progress,
    this.bytesReceived,
    this.bytesTotal,
    this.bytesPerSecond,
    this.etaSeconds,
    this.phase,
  ]);

  final YoutubeDownloadState state;
  final String message;

  /// 0-100 %, de la fase de conversión del server yttowav. null fuera de esa fase.
  final double? progress;

  /// Bytes descargados del WAV durante el streaming. null fuera de la fase descarga.
  final int? bytesReceived;

  /// Tamaño total del WAV si el server lo publicó en Content-Length. null si no se conoce.
  final int? bytesTotal;

  /// Velocidad en bytes/s (ventana móvil de ~2 s). null hasta la primera medición.
  final int? bytesPerSecond;

  /// Segundos estimados para terminar. null si no hay total o velocidad medida.
  final int? etaSeconds;

  /// Fase actual: "convirtiendo", "en cola", "procesándose (X %)", "descargando WAV"...
  final String? phase;
}

/// Una canción que se ha pedido escuchar y todavía no suena.
class _Listening {
  _Listening(this.id, this.orders) {
    done.future.ignore(); // el error lo recoge quien espere, aunque llegue antes de que se ponga a esperar
  }

  final String id;

  /// [PlaybackPort.playOrders] al pedirla: si cambia, se ha puesto otra cosa y esta ya no suena.
  int orders;

  /// Se completa cuando empieza a sonar o cuando ya no va a hacerlo; con error, si el reproductor no ha podido.
  final Completer<void> done = Completer<void>();
}

/// Estado de la tarjeta tras enviar la canción: «En cola» solo si algo llegó a la web; si no, el motivo real.
YoutubeDownload downloadAfterUpload(SharedUploadResult sent) {
  if (sent.uploaded == 0) {
    // Nada llegó a subirse: el motivo del primer fallo, o un mensaje genérico si ni siquiera hubo nada que subir (todas
    // las pistas del lote fallaron antes de la cola). Nunca «En cola», que haría creer que se está publicando.
    final message = sent.items.isNotEmpty
        ? 'No se pudo subir la canción: ${sent.items.first.message}'
        : 'No se pudo descargar la canción.';
    return YoutubeDownload(YoutubeDownloadState.error, message);
  }
  return YoutubeDownload(
    YoutubeDownloadState.queued,
    describeUploadResult(sent),
  );
}

/// Descargas iniciadas desde el buscador. Viven fuera de la pantalla para seguir si se repinta o se cambia de pestaña,
/// y se guardan en disco ([YoutubeImportsStore]) para **reanudarse al abrir la app** si el sistema la cerró a media
/// descarga: la mitad de «importar» ya no se pierde «como si nunca hubiera pasado» (la de «subir» ya era persistente).
class YoutubeDownloads extends ChangeNotifier {
  YoutubeDownloads({YoutubeImportsStore? store})
    : _store = store ?? YoutubeImportsStore();

  final YoutubeImportsStore _store;
  final Map<String, YoutubeDownload> _byId = {};
  // Importaciones en curso (aún no entregadas a la cola de subidas): lo que se persiste para poder reanudarlo.
  final Map<String, PendingYoutubeImport> _pending = {};
  // Contador de descargas activas: mantiene el WakeLock vivo mientras sea > 0, para que Android
  // no meta el proceso en Doze y los Future.delayed/fetch del polling se queden congelados con la
  // pantalla apagada (2026-12-20). Al llegar a 0 libera el WakeLock.
  int _activeDownloads = 0;
  // Token de cancelación por descarga activa: permite cortar el sondeo/descarga (cancelación del usuario o pausa en
  // segundo plano). Sin esto, una importación lanzada desde el buscador no se podía detener y seguía gastando batería
  // y datos con la pantalla apagada.
  final Map<String, YoutubeImportCancellation> _cancellations = {};
  // Ids pausados por pasar la app a segundo plano: se conservan en _pending y se reanudan al volver a primer plano.
  final Set<String> _suspended = {};
  // Ids que el usuario canceló a propósito: terminan en «idle», sin aviso de error y sin reanudarse.
  final Set<String> _userCancelled = {};
  bool _restored = false;
  // La última que se ha pedido escuchar y aún no suena, y las que se están bajando y ya se pueden escuchar (vídeo → audio).
  _Listening? _listening;
  final Map<String, ArrivingAudio> _arriving = {};

  // Tope del historial en memoria del singleton: las tarjetas terminadas (en cola, error, idle) más antiguas se
  // descartan cuando se superan, para que el mapa no crezca sin límite en una sesión larga con muchas descargas.
  static const int _maxHistory = 200;

  YoutubeDownload of(String id) =>
      _byId[id] ?? const YoutubeDownload(YoutubeDownloadState.idle);

  void _set(String id, YoutubeDownload value) {
    _byId[id] = value;
    _pruneHistory();
    notifyListeners();
  }

  /// Evita el crecimiento sin fin de [_byId]: si pasa de [_maxHistory], descarta las entradas más antiguas que ya están
  /// en un estado terminal (nunca una en curso ni una pendiente de reanudar). Dart conserva el orden de inserción.
  void _pruneHistory() {
    if (_byId.length <= _maxHistory) return;
    for (final id in _byId.keys.toList(growable: false)) {
      if (_byId.length <= _maxHistory) break;
      final state = _byId[id]!.state;
      final terminal = state == YoutubeDownloadState.queued ||
          state == YoutubeDownloadState.error ||
          state == YoutubeDownloadState.idle;
      if (terminal && !_pending.containsKey(id)) _byId.remove(id);
    }
  }

  /// ¿Se está preparando para escucharla? Deja de estarlo si entretanto se pone otra cosa.
  bool isPreparing(AppServices services, String id) =>
      _listening?.id == id &&
      _listening?.orders == services.playback.playOrders;

  /// «Escuchar» (ADR-0021): la pone en cuanto se puede y después sigue con la biblioteca. Mientras tanto se descarga, como con
  /// «Descargar». Si ya está en la biblioteca suena desde ahí. Si no, lo que antes esté listo: el audio directo de YouTube, que
  /// tarda un segundo pero casi nunca lo deja, o el de la propia descarga, en cuanto ha llegado bastante. No interrumpe lo que el
  /// usuario ponga mientras tanto. Lanza AppException si el reproductor no puede con ella; si falla la descarga, lo dice [of].
  Future<void> listen(AppServices services, YoutubeSearchResult result) async {
    final id = result.id;
    final playback = services.playback;
    if (isPreparing(services, id)) return;
    if (playback.nowPlaying.value.songId == youtubeSongId(id)) {
      if (!playback.nowPlaying.value.playing) await playback.togglePlayPause();
      return;
    }
    _forget(_listening);
    final listening = _Listening(id, playback.playOrders);
    _listening = listening;
    notifyListeners();
    final audio = _arriving[id];
    if (audio != null) {
      unawaited(_playArriving(services, result, audio));
    } else if (of(id).state == YoutubeDownloadState.queued) {
      if (!await _playSong(services, id)) {
        // Se descargó, pero ya no se sabe cuál es: se empieza de nuevo.
        _byId.remove(id);
        unawaited(start(services, result));
      }
    } else {
      // A la vez: YouTube tarda unos 10 segundos en decir que no lo deja, y con la descarga ya en marcha no se pierden.
      unawaited(start(services, result));
      unawaited(_playDirect(services, result));
    }
    await listening.done.future;
  }

  /// La canción [id] está lista. Devuelve su espera, para ponerla, o null si no se quería escuchar o si ya se ha puesto otra cosa.
  _Listening? _take(AppServices services, String id) {
    final wanted = isPreparing(services, id);
    if (_listening?.id != id) return null;
    final listening = _listening!;
    _listening = null;
    if (!wanted) _forget(listening);
    notifyListeners();
    return wanted ? listening : null;
  }

  void _forget(_Listening? listening) {
    if (identical(_listening, listening)) _listening = null;
    if (listening != null && !listening.done.isCompleted) {
      listening.done.complete();
    }
  }

  /// La pone con [play] si se sigue queriendo escuchar. Devuelve si ha llegado a pedírselo al reproductor.
  Future<bool> _play(
    AppServices services,
    String id,
    Future<void> Function() play,
  ) async {
    final listening = _take(services, id);
    if (listening == null) return false;
    try {
      await play();
      listening.done.complete();
    } catch (error, stack) {
      listening.done.completeError(error, stack);
    }
    return true;
  }

  Future<void> _playDirect(
    AppServices services,
    YoutubeSearchResult result,
  ) async {
    final YoutubeStream? stream;
    try {
      stream = await services.streamResolver?.resolve(result.id);
    } catch (_) {
      return; // YouTube no lo deja: sonará el de la descarga
    }
    if (stream == null) return;
    final listening = _take(services, result.id);
    if (listening == null) return;
    final playing = services.playback.playStream(
      id: result.id,
      title: result.title,
      artist: result.artist,
      uri: stream.uri,
      headers: stream.headers,
      duration: result.durationS > 0
          ? Duration(seconds: result.durationS)
          : stream.duration,
      next: services.library.songs,
    );
    listening.orders = services.playback.playOrders; // esta orden es suya
    try {
      await playing;
      listening.done.complete();
    } catch (error, stack) {
      if (_listening != null ||
          of(result.id).state != YoutubeDownloadState.running) {
        listening.done.completeError(error, stack);
        return;
      }
      // La dirección no ha servido: vuelve a esperar a la descarga, que puede haber llegado ya.
      _listening = listening;
      notifyListeners();
      final audio = _arriving[result.id];
      if (audio != null) await _playArriving(services, result, audio);
    }
  }

  Future<void> _playArriving(
    AppServices services,
    YoutubeSearchResult result,
    ArrivingAudio audio,
  ) => _play(
    services,
    result.id,
    () async => services.playback.playStream(
      id: result.id,
      title: result.title,
      artist: result.artist,
      uri: await audio.serve(),
      arriving: true,
      duration: audio.duration,
      next: services.library.songs,
    ),
  );

  /// La pone desde la biblioteca, si la descarga ya ha llegado a ella (aunque aún se esté publicando).
  Future<bool> _playSong(AppServices services, String id) async {
    final uploads = services.library.uploads.entries;
    final entry = uploads.where((e) => e.source?.youtubeVideoId == id).lastOrNull;
    if (entry == null) return false;
    return _play(services, id, () => services.library.playUpload(entry.key));
  }

  /// Cancela una descarga en curso a petición del usuario: deja de sondear y descargar, la quita de pendientes y la
  /// marca como terminada (sin aviso de error). No hace nada si no está activa.
  void cancel(String id) {
    final token = _cancellations[id];
    if (token == null) return;
    _userCancelled.add(id);
    token.cancel();
  }

  /// La app pasa a segundo plano: ANTES cortábamos todo para ahorrar batería. Desde 2026-12-20 el
  /// user quiere que las descargas continúen con la pantalla apagada: solo lo seguimos usando si
  /// resume() quiere relanzar lo que quedó (no hay nada que cancelar). Dejado como API para no
  /// romper tests y por si el usuario fuerza una pausa manual algún día.
  void suspend() {
    // No-op desde 2026-12-20. Las descargas siguen vivas con WakeLock mientras `_activeDownloads > 0`.
  }

  /// Adquiere el WakeLock al empezar una descarga Y arranca el Foreground Service de descargas
  /// (contador: solo la primera llamada activa ambos). El WakeLock mantiene la CPU despierta; el
  /// Foreground Service con notificación persistente evita que Android (One UI / MIUI) mate el
  /// proceso tras minutos con la pantalla apagada (Doze agresivo).
  Future<void> _acquireWakeLock() async {
    _activeDownloads++;
    if (_activeDownloads == 1) {
      try {
        await wakelockToggle(true);
      } catch (_) {
        // Sin plugin nativo (tests, desktop): seguimos sin WakeLock, la descarga se intenta igual.
      }
      try {
        await fg.startYoutubeForegroundTask();
      } catch (_) {
        // Sin plugin nativo (tests, desktop) o sin permiso de notificaciones: la descarga sigue
        // con solo WakeLock. Peor UX en One UI, pero no romper la funcionalidad.
      }
    }
  }

  /// Libera el WakeLock y para el Foreground Service al terminar la última descarga (contador: solo
  /// la última llamada libera ambos).
  Future<void> _releaseWakeLock() async {
    if (_activeDownloads > 0) _activeDownloads--;
    if (_activeDownloads == 0) {
      try {
        await wakelockToggle(false);
      } catch (_) {
        // Sin plugin nativo: no hay nada que liberar.
      }
      try {
        await fg.stopYoutubeForegroundTask();
      } catch (_) {
        // Sin plugin nativo o servicio no arrancado: nada que hacer.
      }
    }
  }

  /// La app vuelve a primer plano: reanuda las importaciones que seguían pendientes (las pausó [suspend] o un cierre).
  void resume(AppServices services) {
    for (final pending in _pending.values.toList(growable: false)) {
      final state = of(pending.id).state;
      if (state == YoutubeDownloadState.running ||
          state == YoutubeDownloadState.queued) {
        continue;
      }
      unawaited(start(services, pending.toResult()));
    }
  }

  /// Guarda en disco las importaciones en curso. Es «best-effort»: si falla (p. ej. sin `path_provider` en pruebas),
  /// la descarga sigue igual; solo no se podría reanudar tras un cierre.
  Future<void> _savePending() async {
    try {
      await _store.write(_pending.values.toList(growable: false));
    } catch (_) {
      // Sin persistencia la descarga continúa; solo se pierde la reanudación automática.
    }
  }

  /// Reanuda las importaciones que quedaron a medias cuando el sistema cerró la app. Se llama una vez al abrir
  /// (y es idempotente): [start] no duplica si la importación ya está en curso.
  Future<void> restore(AppServices services) async {
    if (_restored) return;
    _restored = true;
    await services.youtube?.deleteLeftovers();
    List<PendingYoutubeImport> pending;
    try {
      pending = await _store.read();
    } catch (_) {
      return;
    }
    // 2026-12-22: antes de relanzar, filtramos los pending que YA se subieron o publicaron en la sesión
    // anterior. Si el proceso murió ENTRE `uploadShared` (que entregó la canción a la cola persistente de
    // subidas) y `_pending.remove` (que limpia el índice en disco), al próximo arranque el restore volvía
    // a descargar la misma canción — y el user la veía duplicada («Publicándose…» junto a la que ya estaba
    // publicada). Usamos la regla común de posibles duplicados (título+artista, ADR-0026) contra el
    // upload tracker y el catálogo cargado. Si hay match, descartamos el pending.
    final toLaunch = <PendingYoutubeImport>[];
    for (final entry in pending) {
      if (_alreadyInLibraryOrInFlight(services, entry)) {
        continue;
      }
      _pending[entry.id] = entry;
      toLaunch.add(entry);
    }
    // Si descartamos alguna, reescribimos el índice en disco para que no vuelva a leerse al siguiente arranque.
    if (toLaunch.length != pending.length) {
      unawaited(_savePending());
    }
    for (final entry in toLaunch) {
      unawaited(start(services, entry.toResult()));
    }
  }

  /// true si [pending] coincide con una canción que ya existe en la biblioteca (catálogo cargado) o con una
  /// subida que ya pasó de la fase de conversión (saved/publishing/published) — en ambos casos, relanzar la
  /// descarga sería crear un duplicado. Usa la regla común [isPossibleDuplicate] (título+artista
  /// normalizados y duración si la hay).
  bool _alreadyInLibraryOrInFlight(
    AppServices services,
    PendingYoutubeImport pending,
  ) {
    final probe = DuplicateCandidate(
      title: pending.title,
      artist: pending.artist,
      durationS: pending.durationS > 0 ? pending.durationS.toDouble() : null,
    );
    // ¿Ya la subimos y está en vuelo o publicada?
    for (final entry in services.library.uploads.entries) {
      final stage = entry.stage;
      final advanced = stage == UploadStage.saved ||
          stage == UploadStage.publishing ||
          stage == UploadStage.published ||
          stage == UploadStage.slow;
      if (!advanced) continue;
      final candidate = DuplicateCandidate(
        title: entry.title,
        artist: entry.artist,
        durationS: entry.durationS > 0 ? entry.durationS : null,
      );
      if (isPossibleDuplicate(probe, candidate)) return true;
    }
    // ¿Ya está en el catálogo cargado?
    for (final song in services.library.songs) {
      final candidate = DuplicateCandidate(
        title: song.title,
        artist: song.artist,
        durationS: song.durationS,
      );
      if (isPossibleDuplicate(probe, candidate)) return true;
    }
    return false;
  }

  /// Misma descarga que pegar la URL en Homeostasia: el proxy lee título y artista, se convierte a WAV y se envía por
  /// la cola de subidas, que lo publica en la biblioteca.
  Future<void> start(AppServices services, YoutubeSearchResult result) async {
    final current = of(result.id).state;
    if (current == YoutubeDownloadState.running ||
        current == YoutubeDownloadState.queued) {
      return;
    }
    final importer = services.youtube;
    if (importer == null) {
      _set(
        result.id,
        const YoutubeDownload(
          YoutubeDownloadState.error,
          'La descarga de YouTube no está disponible en esta versión.',
        ),
      );
      if (_pending.remove(result.id) != null) unawaited(_savePending());
      return;
    }
    _set(
      result.id,
      const YoutubeDownload(
        YoutubeDownloadState.running,
        'Preparando la descarga…',
      ),
    );
    // Se guarda la intención ANTES del trabajo largo: si el sistema cierra la app a media descarga, al volver se reanuda.
    // Sin bloquear el inicio de la importación (la escritura es de milisegundos y la cola serial del store ordena los cambios).
    _pending[result.id] = PendingYoutubeImport.fromResult(result);
    unawaited(_savePending());
    // Token propio para poder cancelar/pausar esta descarga (cancelación del usuario o paso a segundo plano).
    final cancellation = YoutubeImportCancellation();
    _cancellations[result.id] = cancellation;
    _userCancelled.remove(result.id);
    _suspended.remove(result.id);
    // WakeLock: la descarga puede durar minutos y Android, con la pantalla apagada, metería el
    // proceso en Doze congelando los Future.delayed/fetch del polling. El contador interno
    // mantiene un único lock aunque haya N descargas simultáneas.
    await _acquireWakeLock();
    List<YoutubeImportedAudio>? imported;
    try {
      if (!await services.library.canUpload()) {
        throw const AppException(kOfflineMessage);
      }
      // Un resultado de búsqueda trae su duración: se pasa como referencia para detectar una descarga truncada (ADR-0046).
      imported = await importer.importPlaylist(
        result.url,
        expectedDurationS: result.durationS > 0 ? result.durationS.toDouble() : null,
        cancellation: cancellation,
        onProgress: (progress) {
          final audio = progress.audio;
          if (audio != null && _arriving[result.id] != audio) {
            _arriving[result.id] = audio;
            unawaited(_playArriving(services, result, audio));
          }
          if (of(result.id).state == YoutubeDownloadState.running) {
            _set(
              result.id,
              YoutubeDownload(
                YoutubeDownloadState.running,
                progress.message,
                progress.progress,
                progress.bytesReceived,
                progress.bytesTotal,
                progress.bytesPerSecond,
                progress.etaSeconds,
                progress.phase,
              ),
            );
          }
        },
      );
      final sent = await services.library.uploadShared([
        for (final audio in imported)
          PickedAudioFile(
            name: audio.name,
            path: audio.path,
            artist: audio.track.artist.isEmpty
                ? result.artist
                : audio.track.artist,
            youtubePlaylistId: audio.track.playlistId,
            youtubePlaylistName: audio.track.playlistTitle,
            youtubeVideoId: _extractYoutubeVideoId(audio.track.url),
          ),
      ]);
      // Entregada a la cola de subidas, que SÍ es persistente y se reanuda sola: ya no hace falta recordarla aquí.
      _pending.remove(result.id);
      unawaited(_savePending());
      _set(result.id, downloadAfterUpload(sent));
      // Si no se ha podido poner mientras llegaba, ya está en la biblioteca.
      await _playSong(services, result.id);
    } catch (error) {
      if (_suspended.remove(result.id)) {
        // Pausada por segundo plano: se CONSERVA en _pending (y en disco) para reanudarla entera al volver a primer
        // plano. No es un error ni una cancelación del usuario.
        _set(result.id, const YoutubeDownload(
          YoutubeDownloadState.idle, 'En pausa (segundo plano).'));
      } else if (_userCancelled.remove(result.id)) {
        // Cancelación a propósito: termina en idle, sin aviso de error, y no se reanuda.
        _pending.remove(result.id);
        unawaited(_savePending());
        _set(result.id, const YoutubeDownload(YoutubeDownloadState.idle));
      } else {
        _pending.remove(result.id);
        unawaited(_savePending());
        _set(
          result.id,
          YoutubeDownload(
            YoutubeDownloadState.error,
            error is AppException
                ? error.message
                : 'No se pudo descargar la canción: ${describeError(error)}',
          ),
        );
      }
    } finally {
      _cancellations.remove(result.id);
      _forget(_take(services, result.id)); // ya no va a llegar nada más
      await _discard(services, importer, result.id, imported);
      // Libera el WakeLock cuando esta descarga termina. Si hay otras en curso el contador
      // interno las sigue manteniendo activo.
      await _releaseWakeLock();
    }
  }

  /// Borra lo descargado, que ya está subido o no sirve. Si es lo que está en el reproductor, cuando deje de estarlo.
  Future<void> _discard(
    AppServices services,
    YoutubeImporter importer,
    String id,
    List<YoutubeImportedAudio>? imported,
  ) async {
    final audio = _arriving.remove(id);
    Future<void> delete() async {
      await audio?.close();
      if (imported != null) await importer.cleanup(imported);
    }

    final playback = services.playback;
    // Al cerrar el reproductor avisa de que no hay canción antes de vaciar la cola, y de que la ha vaciado ya no avisa.
    bool inUse() =>
        playback.nowPlaying.value.songId != null &&
        playback.queueSongIds.contains(youtubeSongId(id));
    if (audio == null || !inUse()) return delete();
    void check() {
      if (inUse()) return;
      playback.nowPlaying.removeListener(check);
      unawaited(delete());
    }

    playback.nowPlaying.addListener(check);
  }
}

final YoutubeDownloads youtubeDownloads = YoutubeDownloads();

/// Sección «En YouTube» del buscador (ADR-0021). Sola si la biblioteca no tiene la canción; si la tiene, tras pulsar
/// «Buscar en YouTube».
class YoutubeSearchSection extends StatefulWidget {
  const YoutubeSearchSection({
    super.key,
    required this.services,
    required this.query,
    required this.automatic,
    this.debounce = const Duration(milliseconds: 700),
  });

  final AppServices services;
  final String query;
  final bool automatic;
  final Duration debounce;

  @override
  State<YoutubeSearchSection> createState() => _YoutubeSearchSectionState();
}

class _YoutubeSearchSectionState extends State<YoutubeSearchSection> {
  static final Map<String, List<YoutubeSearchResult>> _cache = {};
  // Tope de la caché de búsquedas (compartida por toda la app): sin él, cada texto distinto deja una entrada para siempre.
  static const int _maxCacheEntries = 50;

  Timer? _timer;
  YoutubeImportCancellation? _cancellation;
  List<YoutubeSearchResult>? _results;
  String? _error;
  bool _loading = false;

  String? get _text => youtubeSearchQuery(widget.query);

  @override
  void initState() {
    super.initState();
    youtubeDownloads.addListener(_onDownloads);
    _plan();
  }

  @override
  void didUpdateWidget(YoutubeSearchSection old) {
    super.didUpdateWidget(old);
    if (old.query != widget.query || old.automatic != widget.automatic) {
      _plan();
    }
  }

  @override
  void dispose() {
    youtubeDownloads.removeListener(_onDownloads);
    _timer?.cancel();
    _cancellation?.cancel();
    super.dispose();
  }

  void _onDownloads() {
    if (mounted) setState(() {});
  }

  void _plan() {
    _timer?.cancel();
    _cancellation?.cancel();
    _cancellation = null;
    _error = null;
    _loading = false;
    final text = _text;
    _results = text == null ? null : _cache[text];
    if (text == null || _results != null) return;
    if (widget.automatic && widget.services.youtube != null) {
      _loading = true;
      _timer = Timer(widget.debounce, _search);
    }
  }

  Future<void> _search() async {
    final text = _text;
    final importer = widget.services.youtube;
    if (text == null || importer == null) return;
    _cancellation?.cancel();
    final cancellation = YoutubeImportCancellation();
    _cancellation = cancellation;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final found = await importer.search(text, cancellation: cancellation);
      _cache.remove(text); // reinserta al final para que la más usada no sea la primera en caer
      _cache[text] = found;
      while (_cache.length > _maxCacheEntries) {
        _cache.remove(_cache.keys.first); // descarta la entrada más antigua
      }
      if (!mounted || cancellation.isCancelled) return;
      setState(() {
        _results = found;
        _loading = false;
      });
    } catch (error) {
      if (!mounted || cancellation.isCancelled) return;
      setState(() {
        _loading = false;
        _error = error is AppException
            ? error.message
            : 'No se pudo buscar en YouTube: ${describeError(error)}';
      });
    }
  }

  Future<void> _listen(YoutubeSearchResult result) async {
    try {
      await youtubeDownloads.listen(widget.services, result);
    } catch (error) {
      _notify('No se pudo escuchar «${result.title}»: ${describeError(error)}');
    }
  }

  void _notify(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final text = _text;
    final Widget body;
    if (text == null) {
      body = Text(
        'Escribe al menos 3 letras para buscar también en YouTube.',
        style: theme.textTheme.bodyMedium,
      );
    } else if (widget.services.youtube == null) {
      body = Text(
        'La búsqueda en YouTube no está disponible en esta versión.',
        style: theme.textTheme.bodyMedium,
      );
    } else if (_error != null) {
      body = Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(_error!, key: const Key('youtube-error')),
          TextButton(
            key: const Key('youtube-retry'),
            onPressed: _search,
            child: const Text('Reintentar'),
          ),
        ],
      );
    } else if (_loading) {
      body = Row(
        children: [
          const SizedBox(
            width: 18,
            height: 18,
            child: CircularProgressIndicator(strokeWidth: 2),
          ),
          const SizedBox(width: 12),
          Text('Buscando en YouTube…', style: theme.textTheme.bodyMedium),
        ],
      );
    } else if (_results == null) {
      body = Align(
        alignment: Alignment.centerLeft,
        child: OutlinedButton.icon(
          key: const Key('youtube-search-button'),
          onPressed: _search,
          icon: const Icon(Icons.search_rounded),
          label: Text('Buscar «$text» en YouTube'),
        ),
      );
    } else if (_results!.isEmpty) {
      body = Text(
        'YouTube no ha encontrado canciones para «$text».',
        key: const Key('youtube-empty'),
        style: theme.textTheme.bodyMedium,
      );
    } else {
      body = Column(
        children: [
          for (final result in _results!)
            _YoutubeResultTile(
              result: result,
              download: youtubeDownloads.of(result.id),
              preparing: youtubeDownloads.isPreparing(
                widget.services,
                result.id,
              ),
              onListen: () => _listen(result),
              onDownload: () => youtubeDownloads.start(widget.services, result),
            ),
        ],
      );
    }
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 0),
      child: Semantics(
        liveRegion: true,
        child: Column(
          key: const Key('youtube-section'),
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Semantics(
              header: true,
              child: Text('En YouTube', style: theme.textTheme.titleLarge),
            ),
            const SizedBox(height: 8),
            body,
          ],
        ),
      ),
    );
  }
}

class _YoutubeResultTile extends StatelessWidget {
  const _YoutubeResultTile({
    required this.result,
    required this.download,
    required this.preparing,
    required this.onListen,
    required this.onDownload,
  });

  final YoutubeSearchResult result;
  final YoutubeDownload download;
  final bool preparing;
  final VoidCallback onListen;
  final VoidCallback onDownload;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final palette = paletteOf(context);
    final meta = [
      if (result.artist.isNotEmpty) result.artist,
      if (result.durationS > 0) formatYoutubeDuration(result.durationS),
    ].join(' · ');
    final busy = download.state == YoutubeDownloadState.running;
    final queued = download.state == YoutubeDownloadState.queued;
    return Card(
      key: Key('youtube-result-${result.id}'),
      margin: const EdgeInsets.only(bottom: 8),
      color: palette.elevated,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(result.title, style: theme.textTheme.titleMedium),
            if (meta.isNotEmpty) Text(meta, style: theme.textTheme.bodySmall),
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              runSpacing: 4,
              children: [
                FilledButton.icon(
                  key: Key('youtube-listen-${result.id}'),
                  onPressed: preparing ? null : onListen,
                  icon: preparing
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : const Icon(Icons.play_arrow_rounded),
                  label: Text(preparing ? 'Preparando…' : 'Escuchar'),
                ),
                OutlinedButton.icon(
                  key: Key('youtube-download-${result.id}'),
                  onPressed: busy || queued ? null : onDownload,
                  icon: Icon(
                    queued ? Icons.check_rounded : Icons.download_rounded,
                  ),
                  label: Text(
                    queued
                        ? 'En cola'
                        : busy
                        ? 'Descargando…'
                        : download.state == YoutubeDownloadState.error
                        ? 'Reintentar'
                        : 'Descargar',
                  ),
                ),
              ],
            ),
            if (download.message.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      preparing
                          ? '${download.message} Sonará sola en cuanto esté lista.'
                          : download.message,
                      key: Key('youtube-status-${result.id}'),
                      style: theme.textTheme.bodySmall,
                    ),
                    if (busy) _buildProgressBar(context, download),
                    if (busy)
                      Text(
                        _formatDownloadDetail(download),
                        key: Key('youtube-detail-${result.id}'),
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: theme.textTheme.bodySmall?.color
                              ?.withValues(alpha: 0.7),
                        ),
                      ),
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }

  /// Barra de progreso: % de conversión del server, o bytes del WAV cuando sabemos el total.
  Widget _buildProgressBar(BuildContext context, YoutubeDownload download) {
    double? value;
    if (download.progress != null) {
      value = (download.progress!.clamp(0, 100)) / 100;
    } else if (download.bytesTotal != null && download.bytesTotal! > 0 && download.bytesReceived != null) {
      value = (download.bytesReceived! / download.bytesTotal!).clamp(0, 1);
    }
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: LinearProgressIndicator(
        key: Key('youtube-progress-${result.id}'),
        value: value, // null → indeterminate (barra animada)
        minHeight: 4,
      ),
    );
  }

  /// Texto detallado: "18.4 MB / 28.7 MB · 2.8 MB/s · quedan 4 s", o "0.3 MB · 2.8 MB/s" si no hay total.
  /// Si no hay bytes todavía (fase conversión), devuelve cadena vacía — la barra ya informa.
  String _formatDownloadDetail(YoutubeDownload download) {
    final received = download.bytesReceived;
    if (received == null || received <= 0) return '';
    final total = download.bytesTotal;
    final bps = download.bytesPerSecond;
    final eta = download.etaSeconds;
    final parts = <String>[];
    if (total != null && total > 0) {
      parts.add('${_formatBytes(received)} / ${_formatBytes(total)}');
    } else {
      parts.add(_formatBytes(received));
    }
    if (bps != null && bps > 0) parts.add('${_formatBytes(bps)}/s');
    if (eta != null && eta > 0) parts.add('quedan ${_formatSeconds(eta)}');
    return parts.join(' · ');
  }

  static String _formatBytes(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
  }

  static String _formatSeconds(int s) {
    if (s < 60) return '${s}s';
    final m = s ~/ 60;
    final r = s % 60;
    return '${m}m ${r.toString().padLeft(2, '0')}s';
  }
}

/// Extrae el id del vídeo de YouTube de una URL típica (`https://www.youtube.com/watch?v=...` o
/// `https://youtu.be/...`), para que el buzón lo pueda almacenar como `youtube_video_id` y el dedup «duro» por
/// videoId funcione en futuras importaciones (ADR-0026 ampliado, 2026-12-23). Null si no se puede extraer.
String? _extractYoutubeVideoId(String url) {
  final uri = Uri.tryParse(url);
  if (uri == null) return null;
  final v = uri.queryParameters['v'];
  if (v != null && v.isNotEmpty) return v;
  if (uri.host.endsWith('youtu.be') && uri.pathSegments.isNotEmpty) {
    final id = uri.pathSegments.first;
    return id.isNotEmpty ? id : null;
  }
  return null;
}
