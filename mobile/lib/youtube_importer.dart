import 'dart:async';
import 'dart:convert';
import 'dart:developer' as developer;
import 'dart:io';
import 'dart:math';

import 'package:flutter/foundation.dart' show debugPrint;
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'app_error.dart';
import 'arriving_audio.dart';
import 'library_store.dart';
import 'youtube_cancellation.dart';
import 'youtube_direct.dart';

export 'youtube_cancellation.dart';

const int kYoutubeMaxPlaylistItems = 200;
const int kYoutubeMaxWavBytes = 256 * 1024 * 1024;
const int kYoutubeMaxTitleRunes = 120;
/// Concurrencia de conversiones simultáneas por IP. Bajada de 4 a 2 el 2026-11-25: yttowav acepta /api/convert con batch 4
/// pero descarta la mitad de los jobs en el backend (404 inmediato en /api/status) cuando satura su cupo de concurrencia
/// por IP. Patrón observado en la web: 2 pistas OK / 2 pistas 404 por tanda. Con 2 cada pista arranca de verdad; el
/// throughput apenas baja porque yttowav serializa los `yt-dlp` por IP de todos modos. Espejo de la web (ADR-0044).
const int kYoutubeConcurrency = 2;
/// TTL del `pendingJob` guardado en SharedPreferences. yttowav purga los jobs tras unas horas; un id heredado de una
/// importación de ayer devuelve 404 en /api/status («La conversión ya no está disponible»). Por encima del TTL se descarta
/// y se crea uno nuevo. Espejo del fix web (ADR-0044 ampliado 2026-11-25).
const Duration kYoutubePendingJobTtl = Duration(minutes: 30);
const int kYoutubeConvertCreateAttempts = 6;
/// ADR-0049: tope de TIMEOUTS consecutivos del conversor en la misma tanda. Antes podía gastar hasta ~18 min en una
/// sola pista (6 intentos × 3 min de timeout). Con este circuito, tras 2 timeouts seguidos salta a la siguiente pista
/// y la marca como fallida para el reintento posterior.
const int kYoutubeMaxConsecutiveTimeouts = 2;
const int kYoutubeStatusErrorRetries = 5;
const Duration kYoutubeConvertCreateGap = Duration(seconds: 2);
const Duration kYoutubePollInterval = Duration(seconds: 3);
const Duration kYoutubeJobTimeout = Duration(minutes: 10);
const Duration kYoutubeRequestTimeout = Duration(seconds: 45);
const Duration kYoutubeDownloadTimeout = Duration(minutes: 3);

/// Validación anti-truncado (ADR-0046): si la duración REAL del WAV descargado es menor que la esperada por este factor,
/// se considera un recorte/descarga incompleta y se rechaza (y se prueba otro candidato si lo hay). El margen es amplio a
/// propósito para no rechazar ediciones legítimas (un «radio edit» frente a la versión de álbum difiere como mucho un
/// 10-20 %); solo ataja los cortes graves que reportaba el usuario (unos segundos o un minuto de una canción de varios
/// minutos). Solo se aplica cuando se conoce la duración esperada y supera el suelo (los interludios cortos no se validan,
/// porque unos segundos de diferencia son un porcentaje enorme sin que haya truncado).
const double kYoutubeMinDurationRatio = 0.70;
const double kYoutubeDurationCheckFloorS = 60;

/// Suelo ABSOLUTO (ADR-0046): ninguna descarga por debajo de este umbral se da por buena, aunque no se conozca la duración
/// esperada (p. ej. una playlist de YouTube). Ataja los recortes de «unos segundos o un minuto». Excepción: si se conoce la
/// duración esperada y el tema es genuinamente más corto que esto, se respeta (hay interludios/skits de menos de 90 s).
const double kYoutubeMinDurationS = 90;

/// Conversor yttowav. La APK habla DIRECTAMENTE con él (no por el Worker) en convert/status/download: así cada teléfono
/// usa su propia IP, con su propio cupo diario (40/día por IP), en vez de compartir la única IP del Worker con toda la
/// web (que es lo que agotaba el cupo). La lista de la playlist y la búsqueda siguen yendo por el Worker, porque
/// necesitan yt-dlp y no se pueden hacer desde el teléfono. ADR-0045.
const String kConverterApi = 'https://api.yttowav.org';

/// Canción que devuelve el proxy de playlists.
class YoutubeTrack {
  const YoutubeTrack({
    required this.url,
    required this.title,
    this.artist = '',
    this.playlistId,
    this.playlistTitle,
    this.expectedDurationS,
    this.alternatives = const [],
  });

  final String url;
  final String title;
  final String artist;
  final String? playlistId;
  final String? playlistTitle;

  /// Duración esperada de la canción en segundos (de Spotify o del propio candidato de YouTube), si se conoce. Sirve para
  /// detectar descargas truncadas: un WAV mucho más corto que esto es un recorte/incompleto y se rechaza (ADR-0046).
  final double? expectedDurationS;

  /// URLs de respaldo (otros candidatos de YouTube) a los que saltar si la descarga sale truncada. El primero que dé un WAV
  /// con duración coherente gana; así una transferencia no se queda con un archivo inservible (ADR-0046).
  final List<String> alternatives;
}

String _artistText(Object? value) {
  if (value is! String) return '';
  return String.fromCharCodes(value.trim().runes.take(200));
}

/// Una canción en el teléfono y lo que dura, si se sabe.
typedef _Downloaded = ({File file, double? seconds});

/// Audio descargado y listo para entrar en la cola normal de subidas.
class YoutubeImportedAudio {
  const YoutubeImportedAudio({
    required this.name,
    required this.path,
    required this.track,
  });

  final String name;
  final String path;
  final YoutubeTrack track;
}

class YoutubeImportProgress {
  const YoutubeImportProgress({
    required this.index,
    required this.total,
    required this.title,
    required this.phase,
    this.queuePosition,
    this.queueLength,
    this.progress,
    this.bytesReceived,
    this.bytesTotal,
    this.bytesPerSecond,
    this.etaSeconds,
    this.audio,
  });

  final int index;
  final int total;
  final String title;
  final String phase;
  final int? queuePosition;
  final int? queueLength;

  /// % 0-100, cuando lo publica yttowav en su `/api/status` durante la conversión.
  final double? progress;

  /// Bytes descargados del WAV (fase "descargando WAV"). null fuera de esa fase.
  final int? bytesReceived;

  /// Tamaño total del WAV si el server mandó `Content-Length`. null si lo desconocemos.
  final int? bytesTotal;

  /// Velocidad media reciente en bytes/segundo (ventana móvil). null si aún no se ha medido.
  final int? bytesPerSecond;

  /// Segundos estimados para terminar. null si no hay total conocido o velocidad medida.
  final int? etaSeconds;

  /// La canción, en cuanto ha llegado bastante para escucharla sin que se pare; lo demás sigue llegando.
  final ArrivingAudio? audio;

  String get message => '${index + 1} de $total: $phase «$title»';
}

typedef YoutubeImportProgressCallback =
    void Function(YoutubeImportProgress progress);

/// Callback de progreso de bytes del streaming del WAV (2026-12-20). Se dispara como máximo cada
/// 500 ms. `bytesPerSecond` y `etaSeconds` son null hasta que hay medición (primera llamada) o
/// cuando falta el tamaño total (server sin Content-Length).
typedef _WavBytesCallback =
    void Function(int received, int? total, int? bytesPerSecond, int? etaSeconds);

class YoutubeHttpException extends AppException {
  const YoutubeHttpException(
    super.message, {
    required this.statusCode,
    this.retryAfter,
  });

  final int statusCode;
  final String? retryAfter;
}

/// Tope DIARIO del conversor (yttowav gratuito: 40/día). No se arregla hoy: corta la tanda y se avisa.
class YoutubeDailyLimitException extends AppException {
  const YoutubeDailyLimitException([
    super.message = 'Límite diario del conversor alcanzado (40/día). Vuelve mañana.',
  ]);
}

/// La descarga salió truncada/incompleta (duración real muy por debajo de la esperada) y no quedaban más candidatos a los
/// que saltar. No se entrega un audio inservible: la pista falla (en un lote se omite, en una sola se muestra; ADR-0046).
class YoutubeTruncatedException extends AppException {
  const YoutubeTruncatedException(super.message);
}

/// El conversor no tiene tope diario de verdad (ADR-0044): aunque el mensaje de error diga «daily conversion limit»,
/// reintentar funciona. Se conserva la función para los tests y llamadas antiguas, pero siempre devuelve false.
bool _isDailyLimit(Object error) { return false; } // ignore: unused_element

/// YouTube bloquea el vídeo pidiendo iniciar sesión / confirmar que no es un bot (2026-12-20).
/// Lo lanza `_createJob` o el polling cuando yttowav devuelve el mensaje característico. El caller
/// puede detectarlo y reintentar con el fallback del Worker (que tiene cookies configuradas).
class YoutubeBotCheckException extends AppException {
  const YoutubeBotCheckException([
    super.message = 'YouTube pide iniciar sesión para este vídeo.',
  ]);
}

/// Detecta el bot-check de YouTube en el mensaje de error de yttowav. Mensajes conocidos:
/// «Sign in to confirm you're not a bot», «confirm your age», «age-restricted», «login required».
/// Caso típico desde finales de 2026.
///
/// 2026-12-22: TAMBIÉN cualquier HTTP 403 del conversor, porque yttowav ahora devuelve 403 sin
/// mensaje descriptivo cuando YouTube lo bloquea por falta de cookies. Antes no activaba el
/// fallback al Worker, y el user veía «La web respondió con el código 403» eternamente.
bool _isYoutubeBotCheck(Object error) {
  if (error is YoutubeHttpException && error.statusCode == 403) return true;
  final text = (error is AppException ? error.message : error.toString()).toLowerCase();
  if (text.contains('sign in to confirm')) return true;
  if (text.contains("you're not a bot") || text.contains('you are not a bot')) return true;
  if (text.contains('bot-check') || text.contains('bot check')) return true;
  if (text.contains('confirm your age') || text.contains('age-restricted')) return true;
  if (text.contains('login required')) return true;
  // Mensajes genéricos que incluyen «código 403» (del YoutubeImporter al formatear HTTP errors).
  if (text.contains('código 403') || text.contains('código 429')) return true;
  return false;
}

class _PendingYoutubeJob {
  const _PendingYoutubeJob({
    required this.jobId,
    required this.traceId,
    required this.savedAt,
  });

  final String jobId;
  final String traceId;
  /// Marca temporal en milisegundos (epoch) para aplicar el TTL (`kYoutubePendingJobTtl`).
  final int savedAt;
}

/// Cliente Android del importador de YouTube.
///
/// La lista de la playlist y la búsqueda las pide al Worker (necesitan yt-dlp). La conversión a WAV (convert, status y
/// download) va DIRECTA a yttowav desde el teléfono (ADR-0045): así cada móvil usa su propia IP, con su cupo diario
/// propio, en vez de compartir la única IP del Worker con toda la web. Los WAV se descargan a una carpeta temporal para
/// que `homeostasia.dart` los entregue a `LibraryController.uploadShared`.
/// Resultado de buscar en YouTube desde el buscador (ADR-0021).
class YoutubeSearchResult {
  const YoutubeSearchResult({
    required this.id,
    required this.url,
    required this.title,
    this.artist = '',
    this.durationS = 0,
  });

  final String id;
  final String url;
  final String title;
  final String artist;
  final int durationS;
}

final RegExp _videoIdPattern = RegExp(r'^[A-Za-z0-9_-]{11}$');

/// Texto que se manda a YouTube (entre 3 y 100 letras, sin espacios de más) o null si no sirve.
String? youtubeSearchQuery(String raw) {
  final text = raw.trim().replaceAll(RegExp(r'\s+'), ' ');
  final length = text.runes.length;
  return length >= 3 && length <= 100 ? text : null;
}

/// Segundos a «3:45» o «1:02:03».
String formatYoutubeDuration(int seconds) {
  final total = seconds > 0 ? seconds : 0;
  final h = total ~/ 3600;
  final m = (total % 3600) ~/ 60;
  final s = (total % 60).toString().padLeft(2, '0');
  return h > 0 ? '$h:${m.toString().padLeft(2, '0')}:$s' : '$m:$s';
}

/// Lee la respuesta de `/api/youtube/search`; descarta lo que no tiene la forma esperada.
List<YoutubeSearchResult> parseYoutubeSearch(Object? json) {
  final items = json is Map ? json['items'] : null;
  if (items is! List) {
    throw const AppException('La respuesta de la búsqueda no es válida.');
  }
  final seen = <String>{};
  final results = <YoutubeSearchResult>[];
  for (final raw in items) {
    if (raw is! Map) continue;
    final id = raw['id'];
    final title = raw['title'];
    if (id is! String || !_videoIdPattern.hasMatch(id) || !seen.add(id)) {
      continue;
    }
    if (title is! String || title.trim().isEmpty) continue;
    final duration = raw['durationS'];
    results.add(
      YoutubeSearchResult(
        id: id,
        url: 'https://www.youtube.com/watch?v=$id',
        title: title.trim(),
        artist: _artistText(raw['artist']),
        durationS: duration is num ? duration.round() : 0,
      ),
    );
  }
  return results;
}

class YoutubeImporter {
  YoutubeImporter({
    required this.client,
    this.direct,
    Uri? base,
    Uri? converterBase,
    Uri? fallbackConverterBase,
    Future<Directory> Function()? tempDir,
    Future<void> Function(Duration)? wait,
    DateTime Function()? clock,
  }) : base = base ?? Uri.parse(kLibraryBase),
       // 2026-12-25: INVERTIDO. Antes la APK iba DIRECTA a yttowav.org (ADR-0045) para no gastar el cupo del pool
       // del Worker. Pero yttowav.org lleva días bloqueado por Cloudflare WAF del operador (403/530 constantes), y
       // en el móvil solo da «El servicio de conversión rechazó la canción (HTTP 530)». Ahora el primario es el
       // Worker (que usa el pool Mac→Render con cookies de YouTube) y yttowav queda como fallback por si algún
       // día vuelve. El cupo compartido es trade-off aceptable mientras yttowav.org siga caído.
       converterBase = converterBase ?? Uri.parse('${kLibraryBase}api/youtube/'),
       fallbackConverterBase = fallbackConverterBase ?? Uri.parse('$kConverterApi/'),
       _tempDir = tempDir ?? getTemporaryDirectory,
       _wait = wait ?? Future<void>.delayed,
       _clock = clock ?? DateTime.now;

  final http.Client client;

  /// Lo que se intenta primero: que el audio lo baje el propio teléfono (ADR-0063). Sin él, todo pasa por el servidor.
  final YoutubeDirect? direct;
  final Uri base;

  /// Conversor yttowav (ADR-0045): convert/status/download van aquí, directos desde el teléfono.
  final Uri converterBase;

  /// Fallback cuando yttowav bloquea un vídeo por bot-check (2026-12-20): apunta al Worker
  /// (`${kLibraryBase}api/youtube/`), que a su vez delega al pool Mac→Render→yttowav con cookies.
  final Uri fallbackConverterBase;
  final Future<Directory> Function() _tempDir;
  final Future<void> Function(Duration) _wait;
  final DateTime Function() _clock;
  final Random _random = Random.secure();
  DateTime? _nextConvertCreateAt;

  Future<List<YoutubeImportedAudio>> importPlaylist(
    String playlistUrl, {
    YoutubeImportProgressCallback? onProgress,
    YoutubeImportCancellation? cancellation,
    double? expectedDurationS,
  }) async {
    cancellation?.throwIfCancelled();
    final listed = await listPlaylist(playlistUrl, cancellation: cancellation);
    cancellation?.throwIfCancelled();
    // Para un vídeo suelto (descarga manual), el buscador ya conoce su duración: se pasa como referencia anti-truncado
    // (ADR-0046). En una playlist real el proxy no da duración, así que `expectedDurationS` es null y no se valida.
    final tracks = expectedDurationS == null
        ? listed
        : [
            for (final track in listed)
              YoutubeTrack(
                url: track.url,
                title: track.title,
                artist: track.artist,
                playlistId: track.playlistId,
                playlistTitle: track.playlistTitle,
                expectedDurationS: expectedDurationS,
                alternatives: track.alternatives,
              ),
          ];
    return importTracks(tracks, onProgress: onProgress, cancellation: cancellation);
  }

  /// Convierte una lista de pistas ya conocidas (p. ej. coincidencias de Spotify ya resueltas a YouTube; ADR-0044) sin
  /// volver a leer YouTube: cada [YoutubeTrack] ya trae su URL, título y artista. Mismo camino que una playlist.
  /// Id de vídeo de una URL de YouTube (público, para la guardia anti-duplicados del auto-reanudar).
  static String? videoIdOf(String value) => _videoId(value);

  Future<List<YoutubeImportedAudio>> importTracks(
    List<YoutubeTrack> tracks, {
    YoutubeImportProgressCallback? onProgress,
    YoutubeImportCancellation? cancellation,
    Set<String>? skipVideoIds,
    void Function()? onDailyLimit,
  }) async {
    cancellation?.throwIfCancelled();
    final root = await _tempDir();
    final importDir = Directory(
      '${root.path}/youtube-import-${DateTime.now().microsecondsSinceEpoch}-${_random.nextInt(1 << 20)}',
    );
    await importDir.create(recursive: true);

    // En un LOTE (varias pistas) el fallo de una no debe tirar las demás ni borrar lo ya descargado; en una importación de
    // UNA sola pista sí se propaga el error, para que la interfaz lo muestre tal cual (p. ej. «la conversión ya no está
    // disponible, inicia de nuevo»).
    final tolerateFailures = tracks.length > 1;
    final output = List<YoutubeImportedAudio?>.filled(tracks.length, null);
    var next = 0;
    var dailyLimit = false; // tope diario del conversor: para los workers y devuelve lo ya convertido
    Future<void> worker() async {
      while (true) {
        if (dailyLimit) return; // otro worker topó con el límite diario: no se sigue
        final index = next;
        next += 1;
        if (index >= tracks.length) return;
        final track = tracks[index];
        // Guardia anti-duplicados: si este vídeo ya se importó (en un ciclo anterior del auto-reanudar), se salta: ni se
        // reconvierte ni se vuelve a subir. No cuenta como fallo.
        if (skipVideoIds != null) {
          final vid = _videoId(track.url);
          if (vid != null && skipVideoIds.contains(vid)) continue;
        }
        try {
          output[index] = await _convertAndDownload(
            track,
            index: index,
            total: tracks.length,
            directory: importDir,
            onProgress: onProgress,
            cancellation: cancellation,
          );
        } on YoutubeDailyLimitException {
          // Tope diario: se para la tanda (sin tirar lo ya descargado) y se avisa una vez.
          if (!dailyLimit) { dailyLimit = true; onDailyLimit?.call(); }
          return;
        } catch (_) {
          // Una cancelación aborta siempre; el fallo puntual de una pista de un lote (p. ej. el conversor la rechazó con
          // 503) se omite y se sigue con las demás.
          if (!tolerateFailures || (cancellation?.isCancelled ?? false)) rethrow;
        }
      }
    }

    try {
      await Future.wait([
        for (var i = 0; i < min(kYoutubeConcurrency, tracks.length); i += 1)
          worker(),
      ]);
      final imported = output.whereType<YoutubeImportedAudio>().toList();
      // Si ninguna pista llegó a descargarse (lote entero fallido), no se deja el directorio temporal vacío: `cleanup`
      // no lo borraría porque no recibe ninguna ruta.
      if (imported.isEmpty) await _deleteQuietly(importDir);
      return imported;
    } catch (_) {
      await _deleteQuietly(importDir);
      rethrow;
    }
  }

  /// Cuándo se abrió la app: el importador se crea con ella.
  final int _openedAt = DateTime.now().microsecondsSinceEpoch;

  /// Borra lo que dejó a medias una sesión anterior, si el sistema cerró la app: cada canción son unos 40 MB. Lo de esta sesión no
  /// se toca, aunque ya se esté bajando algo.
  Future<void> deleteLeftovers() async {
    try {
      await for (final entity in (await _tempDir()).list()) {
        final name = RegExp(r'^youtube-import-(\d+)-\d+$').firstMatch(
          entity.uri.pathSegments.lastWhere((part) => part.isNotEmpty),
        );
        if (entity is Directory &&
            name != null &&
            int.parse(name[1]!) < _openedAt) {
          await _deleteQuietly(entity);
        }
      }
    } catch (_) {
      // Sin carpeta temporal no hay restos.
    }
  }

  /// Borra los WAV temporales después de que la cola normal haya terminado.
  Future<void> cleanup(Iterable<YoutubeImportedAudio> audios) async {
    final directories = <String>{
      for (final audio in audios) File(audio.path).parent.path,
    };
    for (final path in directories) {
      await _deleteQuietly(Directory(path));
    }
  }

  Future<List<YoutubeTrack>> listPlaylist(
    String value, {
    YoutubeImportCancellation? cancellation,
  }) async {
    final url = _youtubeImportUrl(value.trim());
    if (url == null) {
      throw const AppException('La URL de YouTube no es válida.');
    }
    final response = await _get(
      _endpoint(
        'api/youtube/playlist',
      ).replace(queryParameters: {'url': value.trim()}),
      cancellation: cancellation,
    );
    final data = _json(response);
    final rawItems = data['items'];
    if (rawItems is! List) {
      throw const AppException(
        'La respuesta no contiene una lista válida de canciones.',
      );
    }
    final playlistId = url.queryParameters['list'];
    String? playlistTitle;
    if (playlistId != null) {
      final playlist = data['playlist'];
      if (playlist is! Map ||
          playlist['id'] != playlistId ||
          playlist['title'] is! String ||
          (playlist['title'] as String).trim().isEmpty) {
        throw const AppException(
          'YouTube no ha devuelto el nombre de la playlist; no se iniciará una importación sin álbum.',
        );
      }
      playlistTitle = (playlist['title'] as String).trim();
    }
    final seen = <String>{};
    final tracks = <YoutubeTrack>[];
    for (final raw in rawItems) {
      if (raw is! Map) continue;
      final itemUrl = raw['url'];
      if (itemUrl is! String) continue;
      final id = _videoId(itemUrl);
      if (id == null || !seen.add(id)) continue;
      final title =
          raw['title'] is String && (raw['title'] as String).trim().isNotEmpty
          ? (raw['title'] as String).trim()
          : 'audio';
      tracks.add(
        YoutubeTrack(
          url: itemUrl,
          title: title,
          artist: _artistText(raw['artist']),
          playlistId: playlistId,
          playlistTitle: playlistTitle,
        ),
      );
      if (tracks.length >= kYoutubeMaxPlaylistItems) break;
    }
    if (tracks.isEmpty) {
      throw const AppException(
        'No se han encontrado canciones en la playlist.',
      );
    }
    return tracks;
  }

  /// Convierte y descarga una pista, con validación anti-truncado y salto automático a otro candidato (ADR-0046).
  ///
  /// Recorre `[track.url, ...track.alternatives]`: por cada uno convierte+descarga el WAV (`_convertOneUrl`) y comprueba que
  /// su duración REAL cuadra con `track.expectedDurationS`. Si sale truncado (o la conversión de ese candidato falla) y queda
  /// otro candidato, salta al siguiente; si no queda ninguno, lanza el error. Así una transferencia nunca se queda con un
  /// archivo de unos segundos: o entrega una versión íntegra o falla (sin marcarse como completada).
  Future<YoutubeImportedAudio> _convertAndDownload(
    YoutubeTrack track, {
    required int index,
    required int total,
    required Directory directory,
    YoutubeImportProgressCallback? onProgress,
    YoutubeImportCancellation? cancellation,
  }) async {
    final urls = <String>[
      track.url,
      for (final alt in track.alternatives)
        if (alt.isNotEmpty && alt != track.url) alt,
    ];
    Object lastError = const AppException('No se pudo transferir la canción.');
    for (var i = 0; i < urls.length; i++) {
      cancellation?.throwIfCancelled();
      final hasMore = i < urls.length - 1;
      final candidate = YoutubeTrack(
        url: urls[i],
        title: track.title,
        artist: track.artist,
        playlistId: track.playlistId,
        playlistTitle: track.playlistTitle,
        expectedDurationS: track.expectedDurationS,
      );
      try {
        final (:file, :seconds) = await _downloadOneUrl(
          candidate,
          index: index,
          total: total,
          directory: directory,
          onProgress: onProgress,
          cancellation: cancellation,
        );
        // Validación anti-truncado (con la duración REAL, no la que diga la cabecera, que yttowav puede falsear):
        //  1) recorte respecto a la duración esperada de Spotify (si se conoce y no es un tema genuinamente corto), y
        //  2) SUELO ABSOLUTO de 90 s: nada por debajo cuenta como válido aunque no se conozca la esperada (p. ej. playlist
        //     de YouTube), salvo que Spotify diga que el tema dura de verdad menos de 90 s.
        final expected = track.expectedDurationS;
        final tooShort = seconds != null && _tooShort(seconds, expected);
        if (tooShort) {
          await _deleteQuietly(file);
          final message =
              'La descarga de «${track.title}» salió incompleta o demasiado corta '
              '(${seconds.round()} s${expected != null ? ' de ${expected.round()} s esperados' : ''}).';
          if (hasMore) {
            onProgress?.call(
              YoutubeImportProgress(
                index: index,
                total: total,
                title: track.title,
                phase: 'salió corta; probando otra versión',
              ),
            );
            lastError = YoutubeTruncatedException(message);
            continue;
          }
          throw YoutubeTruncatedException(message);
        }
        return YoutubeImportedAudio(
          name: '${_safeTitle(track.title)}${file.path.substring(file.path.lastIndexOf('.'))}',
          path: file.path,
          track: track,
        );
      } on YoutubeDailyLimitException {
        rethrow; // el tope diario corta la tanda; no es cosa del candidato
      } catch (error) {
        if (cancellation?.isCancelled ?? false) rethrow; // una cancelación aborta siempre
        lastError = error;
        if (!hasMore) rethrow;
        onProgress?.call(
          YoutubeImportProgress(
            index: index,
            total: total,
            title: track.title,
            phase: 'no se pudo con esa versión; probando otra',
          ),
        );
      }
    }
    throw lastError;
  }

  /// Una descarga que no puede ser la canción entera (ADR-0046): mucho más corta que lo esperado o, si no se sabe, por debajo del
  /// suelo de 90 s.
  static bool _tooShort(double actual, double? expected) {
    final genuinelyShort = expected != null && expected < kYoutubeMinDurationS;
    return (expected != null &&
            expected >= kYoutubeDurationCheckFloorS &&
            actual < expected * kYoutubeMinDurationRatio) ||
        (actual < kYoutubeMinDurationS && !genuinelyShort);
  }

  /// Lo que se espera antes de volver a pedírsela a YouTube cuando no se la ha dado ni al teléfono ni al servidor: a veces no atiende a
  /// una conexión durante unos segundos, y después sí.
  static const List<int> _pausesIfRefused = [10, 20, 40];

  /// Hasta cuándo ya no se espera, porque con otra canción se ha esperado en balde: una lista larga no acabaría nunca.
  DateTime _noWaitingUntil = DateTime.fromMillisecondsSinceEpoch(0);

  /// Primero la baja el teléfono; si YouTube no se lo permite, el servidor. Si tampoco, se espera un poco y se vuelve a probar. Al final
  /// se cuenta el motivo que le ha dado al teléfono, que es el que sirve: el del servidor puede ser solo que está apagado.
  Future<_Downloaded> _downloadOneUrl(
    YoutubeTrack track, {
    required int index,
    required int total,
    required Directory directory,
    YoutubeImportProgressCallback? onProgress,
    YoutubeImportCancellation? cancellation,
  }) async {
    AppException? refused;
    Future<_Downloaded?> onPhone() async {
      final direct = this.direct;
      if (direct == null) return null;
      try {
        return await _downloadDirect(
          direct,
          track,
          index: index,
          total: total,
          directory: directory,
          onProgress: onProgress,
          cancellation: cancellation,
        );
      } catch (error) {
        cancellation?.throwIfCancelled();
        debugPrint(
          'YouTube: el teléfono no ha podido bajar ${track.url}: $error'
          '${error is YoutubeRefused && error.answer.isNotEmpty ? ' (${error.answer})' : ''}',
        );
        if (error is AppException) refused = error;
        return null;
      }
    }

    var downloaded = await onPhone();
    if (downloaded != null) return downloaded;
    try {
      final file = await _convertOneUrl(
        track,
        index: index,
        total: total,
        directory: directory,
        onProgress: onProgress,
        cancellation: cancellation,
      );
      return (file: file, seconds: await _wavDurationS(file));
    } on AppException {
      cancellation?.throwIfCancelled();
      if (refused == null) rethrow;
    }
    for (final pause in _pausesIfRefused) {
      final reason = refused!;
      if (reason is! YoutubeRefused ||
          reason.lasting ||
          _clock().isBefore(_noWaitingUntil)) {
        throw reason;
      }
      onProgress?.call(
        YoutubeImportProgress(
          index: index,
          total: total,
          title: track.title,
          phase: 'esperando a que YouTube deje bajar',
        ),
      );
      await _waitCancellable(Duration(seconds: pause), cancellation);
      downloaded = await onPhone();
      if (downloaded != null) return downloaded;
    }
    _noWaitingUntil = _clock().add(const Duration(minutes: 5));
    throw refused!;
  }

  Future<_Downloaded> _downloadDirect(
    YoutubeDirect direct,
    YoutubeTrack track, {
    required int index,
    required int total,
    required Directory directory,
    YoutubeImportProgressCallback? onProgress,
    YoutubeImportCancellation? cancellation,
  }) async {
    final videoId = _videoId(track.url);
    if (videoId == null) {
      throw const AppException(
        'El enlace de YouTube no contiene un vídeo válido.',
      );
    }
    ArrivingAudio? arriving;
    final watch = Stopwatch()..start();
    var toldAt = Duration.zero;
    void tell([YoutubeAudio? audio, int received = 0]) {
      final perSecond = received * 1000 ~/ max(1, watch.elapsedMilliseconds);
      onProgress?.call(
        YoutubeImportProgress(
          index: index,
          total: total,
          title: track.title,
          phase: 'descargando',
          bytesReceived: audio == null ? null : received,
          bytesTotal: audio?.bytes,
          bytesPerSecond: audio == null ? null : perSecond,
          etaSeconds: audio == null || perSecond == 0
              ? null
              : (audio.bytes - received) ~/ perSecond,
          audio: arriving,
        ),
      );
    }

    tell();
    try {
      final (:audio, :file) = await direct.download(
        videoId,
        file: (extension) => File('${directory.path}/$index-$videoId.$extension'),
        cancellation: cancellation,
        onBytes: (audio, file, received) {
          final seconds = audio.duration.inMilliseconds / 1000;
          var playable = false;
          if (arriving != null) {
            arriving!.arrived();
          } else if (!_tooShort(seconds, track.expectedDurationS) &&
              enoughToPlay(
                received: received,
                total: audio.bytes,
                byteRate: audio.bytes ~/ seconds,
                elapsed: watch.elapsed,
              )) {
            arriving = ArrivingAudio(
              file: file,
              total: audio.bytes,
              duration: audio.duration,
              type: audio.type,
            );
            playable = true;
          }
          if (playable || watch.elapsed - toldAt >= _tellEvery) {
            toldAt = watch.elapsed;
            tell(audio, received);
          }
        },
      );
      arriving?.finish();
      return (file: file, seconds: audio.duration.inMilliseconds / 1000);
    } catch (error) {
      arriving?.fail(error);
      rethrow;
    }
  }

  /// Cada cuánto se cuenta por dónde va una descarga.
  static const Duration _tellEvery = Duration(milliseconds: 500);

  Future<File> _convertOneUrl(
    YoutubeTrack track, {
    required int index,
    required int total,
    required Directory directory,
    YoutubeImportProgressCallback? onProgress,
    YoutubeImportCancellation? cancellation,
  }) async {
    // Primer intento: yttowav directo (ADR-0045, preserva cupo por IP del móvil).
    try {
      return await _convertOneUrlWithBase(
        track,
        index: index,
        total: total,
        directory: directory,
        onProgress: onProgress,
        cancellation: cancellation,
        activeBase: converterBase,
      );
    } on YoutubeBotCheckException catch (_) {
      // 2026-12-20: yttowav no puede con bot-check. Reintento con el Worker (pool con cookies).
      // No reintentamos si el fallback coincide con la base principal (configuración rara).
      if (fallbackConverterBase.toString() == converterBase.toString()) rethrow;
      onProgress?.call(
        YoutubeImportProgress(
          index: index,
          total: total,
          title: track.title,
          phase: 'YouTube pide iniciar sesión; probando por el servidor con cookies',
        ),
      );
      // Si había un pendiente de yttowav, no sirve para el Worker. Limpiamos.
      final videoId = _videoId(track.url);
      if (videoId != null) await _removePendingJob(videoId);
      return await _convertOneUrlWithBase(
        track,
        index: index,
        total: total,
        directory: directory,
        onProgress: onProgress,
        cancellation: cancellation,
        activeBase: fallbackConverterBase,
      );
    }
  }

  /// Flujo completo de conversión con una base concreta (yttowav o Worker). Extraído de
  /// `_convertOneUrl` para que el fallback de bot-check pueda reintentarlo contra la otra base.
  Future<File> _convertOneUrlWithBase(
    YoutubeTrack track, {
    required int index,
    required int total,
    required Directory directory,
    required Uri activeBase,
    YoutubeImportProgressCallback? onProgress,
    YoutubeImportCancellation? cancellation,
  }) async {
    cancellation?.throwIfCancelled();
    final videoId = _videoId(track.url);
    if (videoId == null) {
      throw const AppException(
        'El enlace de YouTube no contiene un vídeo válido.',
      );
    }
    final pending = await _readPendingJob(videoId);
    final traceId = pending?.traceId ?? _newTraceId();
    final deadline = _clock().add(kYoutubeJobTimeout);
    onProgress?.call(
      YoutubeImportProgress(
        index: index,
        total: total,
        title: track.title,
        phase: 'convirtiendo',
      ),
    );
    final jobId =
        pending?.jobId ??
        await _createJob(
          track,
          deadline: deadline,
          traceId: traceId,
          index: index,
          total: total,
          onProgress: onProgress,
          cancellation: cancellation,
          base: activeBase,
        );
    if (pending == null) {
      await _savePendingJob(
        videoId,
        _PendingYoutubeJob(
          jobId: jobId,
          traceId: traceId,
          savedAt: _clock().millisecondsSinceEpoch,
        ),
      );
    }
    // El polling trabaja sobre esta variable para que el rescate 404 (abajo) pueda sustituir el jobId por uno fresco sin
    // salir del bucle. ADR-0044 ampliado 2026-11-25.
    var activeJobId = jobId;
    var rescuedAfter404 = false;
    var poll = 0;
    var statusErrors = 0;
    String? previousState;
    String? downloadCandidate;
    while (true) {
      cancellation?.throwIfCancelled();
      poll++;
      late Map<String, dynamic> status;
      try {
        status = _json(
          await _get(
            _opEndpoint(
              'status',
              base: activeBase,
              query: {'jobId': activeJobId},
            ),
            headers: {
              'X-Homeostasia-Trace': traceId,
              // 2026-12-22 (sección 11): header canónico para que el Worker correlacione cuando
              // la conversión cae al fallback (activeBase == fallbackConverterBase). yttowav
              // ignora el header; el Worker lo lee y lo mete en sus logs.
              'X-Trace-Id': traceId,
              'X-Homeostasia-Poll': '$poll',
              ..._converterHeaders(base: activeBase),
            },
            cancellation: cancellation,
          ),
        );
        statusErrors = 0;
      } on Object catch (error) {
        if (error is YoutubeHttpException && error.statusCode == 404) {
          // Rescate 404: yttowav devuelve 404 tanto si reutilizamos un pendingJob viejo como si satura su cupo de
          // concurrencia por IP y descarta un job recién creado. Un único reintento: creamos job nuevo y seguimos.
          // Si el nuevo vuelve a ser 404, SÍ es terminal. Espejo del fix web (ADR-0044 ampliado 2026-11-25).
          if (!rescuedAfter404) {
            rescuedAfter404 = true;
            await _removePendingJob(videoId);
            await _waitCancellable(const Duration(seconds: 5), cancellation);
            cancellation?.throwIfCancelled();
            activeJobId = await _createJob(
              track,
              deadline: _clock().add(kYoutubeJobTimeout),
              traceId: traceId,
              index: index,
              total: total,
              onProgress: onProgress,
              cancellation: cancellation,
              base: activeBase,
            );
            await _savePendingJob(
              videoId,
              _PendingYoutubeJob(
                jobId: activeJobId,
                traceId: traceId,
                savedAt: _clock().millisecondsSinceEpoch,
              ),
            );
            continue;
          }
          await _removePendingJob(videoId);
          throw const AppException(
            'La conversión ya no está disponible. Inicia de nuevo para crear otro trabajo.',
          );
        }
        final retryable = error is YoutubeHttpException
            ? error.statusCode == 408 ||
                  error.statusCode == 429 ||
                  error.statusCode >= 500
            : error is AppException;
        if (!retryable) rethrow;
        statusErrors++;
        if (statusErrors >= kYoutubeStatusErrorRetries) {
          throw AppException(
            'No se pudo consultar el estado de «${track.title}» tras '
            '$statusErrors intentos: '
            '${error is AppException ? error.message : 'error desconocido'}',
          );
        }
        onProgress?.call(
          YoutubeImportProgress(
            index: index,
            total: total,
            title: track.title,
            phase:
                'no se pudo consultar el estado; reintento '
                '$statusErrors/$kYoutubeStatusErrorRetries en 3 s'
                '${error is AppException ? ': ${error.message}' : ''}',
          ),
        );
        await _waitCancellable(kYoutubePollInterval, cancellation);
        cancellation?.throwIfCancelled();
        continue;
      }
      final state = status['status'] is String
          ? (status['status'] as String).toLowerCase()
          : 'processing';
      final queuePosition = _safeInteger(status['queuePosition']);
      final queueLength = _safeInteger(status['queueLength']);
      final progress = _safeProgress(status['progress']);
      final phase = _statusPhase(
        state,
        queuePosition: queuePosition,
        queueLength: queueLength,
        progress: progress,
      );
      onProgress?.call(
        YoutubeImportProgress(
          index: index,
          total: total,
          title: track.title,
          phase: phase,
          queuePosition: queuePosition,
          queueLength: queueLength,
          progress: progress,
        ),
      );
      if (poll == 1 || poll % 10 == 0 || state != previousState) {
        developer.log(
          'Traza $traceId; estado de conversión: $state; consulta $poll'
          '${queuePosition == null ? '' : '; posición $queuePosition'}'
          '${progress == null ? '' : '; progreso ${progress.round()} %'}',
          name: 'Homeostasia',
        );
      }
      previousState = state;
      if (state == 'error' || state == 'failed') {
        await _removePendingJob(videoId);
        final errorMessage = _firstString([
              status['error'],
              status['errorText'],
              status['message'],
            ]) ??
            'La conversión de «${track.title}» falló.';
        // 2026-12-20: puede llegar aquí cuando YouTube descubre el bot-check DESPUÉS de crear el job
        // (yttowav devuelve "completed" con error en el status). Elevamos como BotCheckException
        // para que _convertOneUrl reintente con el Worker (pool con cookies).
        if (_isYoutubeBotCheck(AppException(errorMessage))) {
          throw YoutubeBotCheckException(errorMessage);
        }
        throw AppException(errorMessage);
      }
      // yttowav anuncia a veces el final solo con la URL de descarga, sin estado «completed».
      downloadCandidate = _firstString([
        status['downloadUrl'],
        status['downloadPath'],
        status['url'],
      ]);
      if (state == 'completed' || state == 'done' || downloadCandidate != null) {
        break;
      }
      if (DateTime.now().isAfter(deadline)) {
        throw AppException(
          'La conversión de «${track.title}» tardó demasiado.',
        );
      }
      await _waitCancellable(kYoutubePollInterval, cancellation);
    }

    cancellation?.throwIfCancelled();
    onProgress?.call(
      YoutubeImportProgress(
        index: index,
        total: total,
        title: track.title,
        phase: 'descargando WAV',
      ),
    );
    final output = File('${directory.path}/$index-$videoId.wav');
    // La descarga es reanudable: si el WAV (grande) se corta en móvil, _downloadWav pide el resto con Range.
    ArrivingAudio? arriving;
    try {
      await _downloadWav(
        _resolveDownload(downloadCandidate, activeJobId, base: activeBase),
        output,
        headers: _converterHeaders(base: activeBase),
        cancellation: cancellation,
        onBytes: (received, totalBytes, bytesPerSecond, etaSeconds) {
          onProgress?.call(
            YoutubeImportProgress(
              index: index,
              total: total,
              title: track.title,
              phase: 'descargando WAV',
              bytesReceived: received,
              bytesTotal: totalBytes,
              bytesPerSecond: bytesPerSecond,
              etaSeconds: etaSeconds,
              audio: arriving,
            ),
          );
        },
        onArriving: (audio) {
          if (_tooShort(audio.duration.inMilliseconds / 1000, track.expectedDurationS)) return;
          arriving = audio;
        },
      );
      arriving?.finish();
    } catch (error) {
      arriving?.fail(error);
      rethrow;
    }
    await _removePendingJob(videoId);
    return output;
  }

  Future<String> _createJob(
    YoutubeTrack track, {
    required DateTime deadline,
    required String traceId,
    required int index,
    required int total,
    YoutubeImportProgressCallback? onProgress,
    YoutubeImportCancellation? cancellation,
    Uri? base,
  }) async {
    final effectiveBase = base ?? converterBase;
    final videoId = _videoId(track.url);
    if (videoId == null) {
      throw const AppException(
        'El enlace de YouTube no contiene un vídeo válido.',
      );
    }
    final canonicalUrl = _canonicalVideoUrl(videoId);
    final title = String.fromCharCodes(track.title.runes.take(200));
    for (var attempt = 1; attempt <= kYoutubeConvertCreateAttempts; attempt++) {
      cancellation?.throwIfCancelled();
      await _waitForCreateTurn(deadline);
      cancellation?.throwIfCancelled();
      late Map<String, dynamic> converted;
      try {
        converted = _json(
          await _post(
            _opEndpoint('convert', base: effectiveBase),
            {
              'url': canonicalUrl,
              'title': title,
              'format': 'wav',
              'quality': 'original',
            },
            headers: {'X-Homeostasia-Trace': traceId, 'X-Trace-Id': traceId, ..._converterHeaders(base: effectiveBase)},
            cancellation: cancellation,
          ),
        );
      } on Object catch (error) {
        // 2026-12-20: bot-check de YouTube → el caller puede reintentar con el Worker (que tiene
        // cookies). Lanzamos tipo distinguible para que _convertOneUrl lo detecte sin heurística.
        if (_isYoutubeBotCheck(error)) {
          throw YoutubeBotCheckException(
            error is AppException ? error.message : 'YouTube pide iniciar sesión para este vídeo.',
          );
        }
        // Tope DIARIO del conversor: no se arregla reintentando hoy, así que se corta la tanda (lo capta importTracks).
        if (_isDailyLimit(error)) {
          throw YoutubeDailyLimitException(error is AppException ? error.message : 'Límite diario del conversor (40/día).');
        }
        final retryable = error is YoutubeHttpException
            ? const {408, 425, 429, 503, 504}.contains(error.statusCode)
            : error is AppException;
        if (!retryable || attempt == kYoutubeConvertCreateAttempts) {
          rethrow;
        }
        final delay = _retryDelay(error, attempt);
        if (_clock().add(delay).isAfter(deadline)) {
          throw const AppException(
            'Se agotó el tiempo de espera al crear la conversión.',
          );
        }
        final retryInSeconds = (delay.inMilliseconds / 1000).ceil();
        onProgress?.call(
          YoutubeImportProgress(
            index: index,
            total: total,
            title: track.title,
            phase:
                'yttowav está saturado; reintento '
                '${attempt + 1}/$kYoutubeConvertCreateAttempts en '
                '$retryInSeconds s'
                '${error is AppException ? ': ${error.message}' : ''}',
          ),
        );
        developer.log(
          'Traza $traceId; rechazo temporal al crear el trabajo; intento ${attempt + 1}/'
          '$kYoutubeConvertCreateAttempts en ${retryInSeconds}s'
          '${error is YoutubeHttpException ? '; HTTP ${error.statusCode}' : ''}',
          name: 'Homeostasia',
          level: 900,
        );
        await _waitCancellable(delay, cancellation);
        continue;
      }

      final jobId = _jobIdFrom(converted);
      if (jobId == null) {
        throw const AppException('El conversor no devolvió un trabajo válido.');
      }
      return jobId;
    }
    throw const AppException('No se pudo crear el trabajo de conversión.');
  }

  Future<_PendingYoutubeJob?> _readPendingJob(String videoId) async {
    final preferences = await SharedPreferences.getInstance();
    final raw = preferences.getString(_pendingJobKey(videoId));
    if (raw == null) return null;
    try {
      final data = jsonDecode(raw);
      if (data is Map && data['jobId'] is String && data['traceId'] is String) {
        final savedAt = data['savedAt'] is int ? data['savedAt'] as int : 0;
        // TTL: records anteriores al fix no traen `savedAt`; se tratan como caducados y se recrea el job
        // (yttowav los purga igualmente). Espejo de la web (ADR-0044 ampliado 2026-11-25).
        final ageMs = _clock().millisecondsSinceEpoch - savedAt;
        if (savedAt == 0 || ageMs > kYoutubePendingJobTtl.inMilliseconds) {
          await _removePendingJob(videoId);
          return null;
        }
        return _PendingYoutubeJob(
          jobId: data['jobId'] as String,
          traceId: data['traceId'] as String,
          savedAt: savedAt,
        );
      }
    } on FormatException catch (error) {
      throw AppException('No se pudo leer el seguimiento guardado: $error');
    }
    throw const AppException(
      'El seguimiento guardado de YouTube no es válido.',
    );
  }

  Future<void> _savePendingJob(String videoId, _PendingYoutubeJob job) async {
    final preferences = await SharedPreferences.getInstance();
    final saved = await preferences.setString(
      _pendingJobKey(videoId),
      jsonEncode({
        'jobId': job.jobId,
        'traceId': job.traceId,
        'savedAt': job.savedAt,
      }),
    );
    if (!saved) {
      throw const AppException(
        'La conversión ya se creó, pero no se pudo guardar su seguimiento. No la reintentes ahora.',
      );
    }
  }

  Future<void> _removePendingJob(String videoId) async {
    final preferences = await SharedPreferences.getInstance();
    await preferences.remove(_pendingJobKey(videoId));
  }

  String _pendingJobKey(String videoId) => 'homeostasia.youtube.job.$videoId';

  Future<void> _waitCancellable(
    Duration duration,
    YoutubeImportCancellation? cancellation,
  ) async {
    cancellation?.throwIfCancelled();
    if (cancellation == null) {
      await _wait(duration);
      return;
    }
    await Future.any<void>([_wait(duration), cancellation.whenCancelled]);
    cancellation.throwIfCancelled();
  }

  Future<void> _waitForCreateTurn(DateTime deadline) async {
    final now = _clock();
    final scheduledAt =
        _nextConvertCreateAt == null || _nextConvertCreateAt!.isBefore(now)
        ? now
        : _nextConvertCreateAt!;
    if (!scheduledAt.isBefore(deadline)) {
      throw const AppException(
        'Se agotó el tiempo de espera al crear la conversión.',
      );
    }
    _nextConvertCreateAt = scheduledAt.add(kYoutubeConvertCreateGap);
    final delay = scheduledAt.difference(now);
    if (delay > Duration.zero) await _wait(delay);
  }

  Duration _retryDelay(Object error, int attempt) {
    if (error is YoutubeHttpException && error.retryAfter != null) {
      final seconds = num.tryParse(error.retryAfter!.trim());
      final serverDelay = seconds != null
          ? Duration(milliseconds: (seconds * 1000).round())
          : _httpDateDelay(error.retryAfter!);
      if (serverDelay != null) {
        final milliseconds = serverDelay.inMilliseconds
            .clamp(0, 300000)
            .toInt();
        final jitter = milliseconds == 0
            ? 0
            : _random.nextInt(min(3000, max(500, milliseconds ~/ 10)) + 1);
        return Duration(milliseconds: milliseconds + jitter);
      }
    }
    final baseMs = min(10000 * (1 << (attempt - 1)), 90000);
    final jitter = _random.nextInt(min(3000, max(500, baseMs ~/ 10)) + 1);
    return Duration(milliseconds: baseMs + jitter);
  }

  Duration? _httpDateDelay(String value) {
    try {
      final until = HttpDate.parse(value).difference(_clock());
      return until.isNegative ? Duration.zero : until;
    } on FormatException {
      return null;
    }
  }

  /// Busca [query] en YouTube con el proxy de la web. Lanza AppException si falla.
  Future<List<YoutubeSearchResult>> search(
    String query, {
    YoutubeImportCancellation? cancellation,
  }) async {
    final text = youtubeSearchQuery(query);
    if (text == null) {
      throw const AppException(
        'Escribe al menos tres letras para buscar en YouTube.',
      );
    }
    final response = await _get(
      _endpoint('api/youtube/search').replace(queryParameters: {'q': text}),
      cancellation: cancellation,
    );
    try {
      return parseYoutubeSearch(jsonDecode(utf8.decode(response.bodyBytes)));
    } on FormatException {
      throw const AppException('La respuesta de la búsqueda no es válida.');
    }
  }

  Future<http.Response> _get(
    Uri uri, {
    Map<String, String> headers = const {},
    YoutubeImportCancellation? cancellation,
  }) async {
    try {
      final request = http.AbortableRequest(
        'GET',
        uri,
        abortTrigger: cancellation?.whenCancelled,
      )..headers.addAll({'Accept': 'application/json', ...headers});
      final response = await client
          .send(request)
          .then(http.Response.fromStream)
          .timeout(kYoutubeRequestTimeout);
      return _check(response);
    } on TimeoutException {
      throw const AppException('La web tardó demasiado en responder.');
    } on SocketException {
      throw const AppException('No hay conexión con la web.');
    } on http.ClientException {
      throw const AppException('No hay conexión con la web.');
    }
  }

  Future<http.Response> _post(
    Uri uri,
    Map<String, String> body, {
    Map<String, String> headers = const {},
    YoutubeImportCancellation? cancellation,
  }) async {
    try {
      final request =
          http.AbortableRequest(
              'POST',
              uri,
              abortTrigger: cancellation?.whenCancelled,
            )
            ..headers.addAll({
              'Accept': 'application/json',
              'Content-Type': 'application/json',
              ...headers,
            })
            ..body = jsonEncode(body);
      final response = await client
          .send(request)
          .then(http.Response.fromStream)
          .timeout(kYoutubeRequestTimeout);
      return _check(response);
    } on TimeoutException {
      throw const AppException('La web tardó demasiado en responder.');
    } on SocketException {
      throw const AppException('No hay conexión con la web.');
    } on http.ClientException {
      throw const AppException('No hay conexión con la web.');
    }
  }

  http.Response _check(http.Response response) {
    if (response.statusCode >= 200 && response.statusCode < 300) {
      return response;
    }
    try {
      final data = jsonDecode(response.body);
      if (data is Map) {
        final message = _firstString([
          data['error'],
          data['errorText'],
          data['message'],
        ]);
        if (message != null) {
          throw YoutubeHttpException(
            message,
            statusCode: response.statusCode,
            retryAfter: response.headers['retry-after'],
          );
        }
      }
    } on FormatException {
      // Se usa el mensaje genérico de abajo.
    }
    throw YoutubeHttpException(
      'La web respondió con el código ${response.statusCode}.',
      statusCode: response.statusCode,
      retryAfter: response.headers['retry-after'],
    );
  }

  String _newTraceId() {
    String hex(int length) => List.generate(
      length,
      (_) => _random.nextInt(16).toRadixString(16),
    ).join();
    return '${hex(8)}-${hex(4)}-4${hex(3)}-'
        '${(8 + _random.nextInt(4)).toRadixString(16)}${hex(3)}-${hex(12)}';
  }

  /// Primer valor que sea una cadena no vacía, recortada; null si no hay ninguno.
  static String? _firstString(List<Object?> values) {
    for (final value in values) {
      if (value is String && value.trim().isNotEmpty) return value.trim();
    }
    return null;
  }

  // Admite también `#` porque cuando el Worker opera con `CONVERT_UPSTREAMS` (pool de conversores con failover,
  // ADR-0054) devuelve el jobId prefijado como `"<índice>#<id-del-upstream>"` — p.ej. `"0#abc123"`. Sin `#` en el
  // regex la APK rechazaba todos los trabajos del pool con «El conversor no devolvió un trabajo válido» (bug
  // reportado 2026-12-22 tras arreglar el fallback al Worker). yttowav directo sigue devolviendo jobIds sin
  // prefijo y también pasan.
  static final RegExp _jobIdPattern = RegExp(r'^[A-Za-z0-9#_-]{1,200}$');

  /// Id de trabajo que devuelve yttowav: `jobId`, o `id`, o `job.id`; validado.
  static String? _jobIdFrom(Map<String, dynamic> data) {
    final job = data['job'];
    final candidates = <Object?>[
      data['jobId'],
      data['id'],
      job is Map ? job['id'] : null,
    ];
    for (final value in candidates) {
      final text = value is String
          ? value
          : (value is num ? value.toString() : null);
      if (text != null && _jobIdPattern.hasMatch(text)) return text;
    }
    return null;
  }

  static int? _safeInteger(Object? value) =>
      value is int && value >= 0 && value <= 1000000 ? value : null;

  static double? _safeProgress(Object? value) =>
      value is num && value.isFinite && value >= 0 && value <= 100
      ? value.toDouble()
      : null;

  static String _statusPhase(
    String state, {
    int? queuePosition,
    int? queueLength,
    double? progress,
  }) {
    if (state == 'queued') {
      final position = queuePosition != null && queueLength != null
          ? ' (posición $queuePosition de $queueLength)'
          : '';
      return 'en cola$position';
    }
    if (state == 'processing' || state == 'downloading') {
      final percent = progress == null ? '' : ' (${progress.round()} %)';
      return 'procesándose$percent';
    }
    if (state == 'completed' || state == 'done') {
      return 'preparando la descarga WAV';
    }
    return state;
  }

  /// Descarga el WAV de forma REANUDABLE (ADR-0045). El WAV «original» de yttowav es enorme (~10 MB/min → una canción
  /// de 4 min ≈ 48 MB) y en móvil la conexión se corta a mitad; si se guardaba el trozo, ffprobe no lo podía leer al
  /// subir. Ahora: se sigue la redirección 302 a R2 (que admite `Range`), y si la descarga se queda corta se pide el
  /// resto con `Range: bytes=<ya>-` hasta completar el tamaño anunciado (Content-Length o la cabecera RIFF).
  Future<void> _downloadWav(
    Uri uri,
    File output, {
    Map<String, String> headers = const {},
    YoutubeImportCancellation? cancellation,
    _WavBytesCallback? onBytes,
    void Function(ArrivingAudio audio)? onArriving,
  }) async {
    const maxAttempts = 6;
    var have = 0;
    var lastHave = -1;
    int? expected;
    final prefix = <int>[];
    ArrivingAudio? arriving;
    WavLayout? layout;
    var consecutiveTimeouts = 0;
    // Mediciones para velocidad y ETA (ventana móvil de 2 s).
    final speedStopwatch = Stopwatch()..start();
    var bytesAtWindowStart = 0;
    var lastEmitMs = 0;
    const emitEveryMs = 500; // throttle del onBytes
    const windowMs = 2000; // ventana para calcular velocidad media
    for (var attempt = 0; attempt < maxAttempts; attempt++) {
      cancellation?.throwIfCancelled();
      final reqHeaders = <String, String>{'Accept': 'audio/wav', ...headers};
      if (have > 0) reqHeaders['Range'] = 'bytes=$have-';
      http.StreamedResponse response;
      try {
        response = await client
            .send(
              http.AbortableRequest(
                'GET',
                uri,
                abortTrigger: cancellation?.whenCancelled,
              )
                ..followRedirects = true
                ..maxRedirects = 5
                ..headers.addAll(reqHeaders),
            )
            .timeout(kYoutubeDownloadTimeout);
        consecutiveTimeouts = 0; // request completó sin timeout
      } on TimeoutException {
        consecutiveTimeouts++;
        // Circuito: 2 timeouts seguidos (= 6 min) y cortamos sin agotar los 6 intentos (= 18 min). ADR-0049.
        if (consecutiveTimeouts >= kYoutubeMaxConsecutiveTimeouts || attempt == maxAttempts - 1) {
          throw const AppException('La descarga del WAV tardó demasiado.');
        }
        await _waitCancellable(kYoutubePollInterval, cancellation);
        continue;
      } on SocketException {
        if (attempt == maxAttempts - 1) {
          throw const AppException('No hay conexión con la web.');
        }
        await _waitCancellable(kYoutubePollInterval, cancellation);
        continue;
      } on http.ClientException {
        if (attempt == maxAttempts - 1) {
          throw const AppException('No hay conexión con la web.');
        }
        await _waitCancellable(kYoutubePollInterval, cancellation);
        continue;
      }

      final status = response.statusCode;
      final fresh = status == 200;
      if (fresh) {
        have = 0; // respuesta completa: se (re)empieza desde cero
        prefix.clear();
        final cl = response.contentLength;
        expected = (cl != null && cl > 0) ? cl : null;
      } else if (status == 206) {
        expected = _rangeTotal(response.headers['content-range']) ?? expected;
      } else {
        final body = await response.stream.bytesToString();
        try {
          final data = jsonDecode(body);
          final msg = data is Map
              ? _firstString([data['error'], data['errorText'], data['message']])
              : null;
          if (msg != null) throw AppException(msg);
        } on FormatException {
          // mensaje genérico de abajo
        }
        throw AppException('No se pudo descargar el WAV (código $status).');
      }
      if (expected != null && expected > kYoutubeMaxWavBytes) {
        throw const AppException('El WAV descargado no tiene un tamaño válido.');
      }

      var timedOut = false;
      final sink = output.openWrite(
        mode: fresh ? FileMode.write : FileMode.writeOnlyAppend,
      );
      try {
        try {
          await for (final chunk in response.stream.timeout(
            kYoutubeDownloadTimeout,
          )) {
            cancellation?.throwIfCancelled();
            if (prefix.length < _wavHeadBytes) {
              prefix.addAll(chunk.take(_wavHeadBytes - prefix.length));
            }
            sink.add(chunk);
            have += chunk.length;
            if (have > kYoutubeMaxWavBytes) {
              throw const AppException(
                'El WAV supera el tamaño máximo permitido.',
              );
            }
            var playable = false;
            if (arriving != null) {
              arriving.arrived();
            } else if (onArriving != null && expected != null) {
              layout ??= WavLayout.parse(prefix);
              if (layout != null &&
                  enoughToPlay(
                    received: have - layout.dataStart,
                    total: expected - layout.dataStart,
                    byteRate: layout.byteRate,
                    elapsed: speedStopwatch.elapsed,
                  )) {
                arriving = ArrivingAudio(
                  file: output,
                  total: expected,
                  duration: Duration(
                    milliseconds: (layout.secondsIn(expected) * 1000).round(),
                  ),
                );
                onArriving(arriving);
                playable = true;
              }
            }
            // Throttled: emite bytes recibidos + velocidad + ETA cada ~500 ms. Calcula velocidad
            // con una ventana móvil de ~2 s. Sin este callback, antes se veía solo "Descargando…"
            // fijo hasta terminar (2026-12-20).
            final nowMs = speedStopwatch.elapsedMilliseconds;
            if (playable || nowMs - lastEmitMs >= emitEveryMs) {
              int? bps;
              int? eta;
              final windowElapsed = nowMs - (lastEmitMs == 0 ? 0 : lastEmitMs);
              if (lastEmitMs > 0 && windowElapsed > 0) {
                bps = ((have - bytesAtWindowStart) * 1000 / windowElapsed).round();
                if (expected != null && bps > 0) {
                  eta = ((expected - have) / bps).round();
                  if (eta < 0) eta = 0;
                }
              }
              if (nowMs - lastEmitMs > windowMs) {
                bytesAtWindowStart = have;
              }
              lastEmitMs = nowMs;
              onBytes?.call(have, expected, bps, eta);
            }
          }
        } on TimeoutException {
          timedOut = true; // corte: se guarda lo recibido y se reanuda
        }
        await sink.flush();
      } finally {
        await sink.close();
      }
      cancellation?.throwIfCancelled();

      final target = expected ?? _riffTotal(prefix);
      final validStart = have > 44 && _validWavPrefix(prefix);
      if (validStart && target != null && have >= target) return; // completo
      // Sin tamaño conocido y la respuesta terminó limpia: se acepta.
      if (validStart && target == null && !timedOut && fresh) return;
      // Sin avance entre intentos: no insistir más.
      if (have <= lastHave) break;
      lastHave = have;
    }
    await _deleteQuietly(output);
    throw AppException(
      'La descarga del WAV quedó incompleta ($have bytes'
      '${expected != null ? ' de $expected' : ''}).',
    );
  }

  /// Tamaño total de una cabecera `Content-Range: bytes X-Y/TOTAL`, o null.
  static int? _rangeTotal(String? header) {
    if (header == null) return null;
    final slash = header.lastIndexOf('/');
    if (slash < 0) return null;
    return int.tryParse(header.substring(slash + 1).trim());
  }

  /// Lo que se lee del principio de un WAV: la cabecera cabe de sobra.
  static const int _wavHeadBytes = 65536;

  /// Duración REAL del WAV en segundos: los bytes de audio que hay de verdad en el fichero, no los que declara la cabecera (yttowav
  /// los falsea a veces), entre los que ocupa un segundo. Null si no se puede leer: lo que no se puede medir no se rechaza
  /// (ADR-0046).
  static Future<double?> _wavDurationS(File file) async {
    try {
      final length = await file.length();
      final head = await file
          .openRead(0, _wavHeadBytes)
          .fold(<int>[], (all, bytes) => all..addAll(bytes));
      final seconds = WavLayout.parse(head)?.secondsIn(length) ?? 0;
      return seconds > 0 ? seconds : null;
    } catch (_) {
      return null;
    }
  }

  /// Tamaño total que declara la cabecera RIFF del WAV (bytes 4-7, little-endian, + 8), o null si no es fiable.
  static int? _riffTotal(List<int> prefix) {
    if (prefix.length < 8 ||
        String.fromCharCodes(prefix.sublist(0, 4)) != 'RIFF') {
      return null;
    }
    final size = prefix[4] |
        (prefix[5] << 8) |
        (prefix[6] << 16) |
        (prefix[7] << 24);
    return size > 0 ? size + 8 : null;
  }

  Uri _endpoint(String path) => base.resolve(path);

  /// Ruta del conversor yttowav (convert/status/download), directa desde el teléfono (ADR-0045).
  /// Construye un endpoint del converter. Por defecto usa `converterBase` (yttowav directo). El
  /// caller pasa `base` para sobreescribirlo durante un fallback al Worker.
  Uri _converterEndpoint(String path, {Uri? base}) => (base ?? converterBase).resolve(path);

  /// Endpoint de operación (convert/status/download) sabiendo si la base es yttowav o el Worker.
  ///
  /// yttowav expone `/api/convert`, `/api/status`, `/api/download/`. Nuestro Worker expone en cambio
  /// `/api/youtube/convert`, `/api/youtube/status`, `/api/youtube/download`. Una llamada ingenua a
  /// `base.resolve('api/convert')` cuando `base = ${kLibraryBase}api/youtube/` producía antes
  /// `${kLibraryBase}api/youtube/api/convert` — ruta inexistente que caía a `forwardYoutube` y
  /// devolvía el 502 «El servicio de YouTube no responde ahora mismo» (bug del fallback 1.4.59).
  /// Detectamos el Worker por el prefijo `/api/youtube/` en la ruta de la base y omitimos el `api/`
  /// cuando ya forma parte de ella.
  Uri _opEndpoint(String op, {required Uri base, Map<String, String>? query}) {
    final isWorker = base.path.endsWith('/api/youtube/');
    // yttowav mantiene el trailing slash histórico en /api/download/; el Worker usa /download limpio.
    final relative = isWorker ? op : (op == 'download' ? 'api/download/' : 'api/$op');
    final resolved = base.resolve(relative);
    if (query == null || query.isEmpty) return resolved;
    return resolved.replace(
      queryParameters: {...resolved.queryParameters, ...query},
    );
  }

  /// Cabeceras con las que la APK se identifica ante yttowav como su cliente web (igual que hacía el Worker). No eluden
  /// el cupo: cada teléfono sigue contando como una IP con su 40/día; solo hacen que la API acepte la petición.
  /// Headers del converter. Para yttowav (host externo) imita el Origin/Referer de su propia web,
  /// que es lo que exige su backend. Para el Worker nuestro (fallback 2026-12-22) NO se envía
  /// Origin: el Worker rechaza cualquier origen que no sea su propia web
  /// (worker/src/index.js:isAllowedOrigin), y yttowav.org no está en la allow-list → devolvía 403
  /// "Origen no permitido". Sin header Origin el Worker lo trata como petición desde app nativa
  /// (línea 531: `if (origin !== null && ...)`) y la acepta.
  Map<String, String> _converterHeaders({Uri? base}) {
    final isOurWorker = base != null && base.host == Uri.parse(kLibraryBase).host;
    if (isOurWorker) {
      return const {'User-Agent': 'reminiscencia-youtube-importer'};
    }
    return const {
      'Origin': 'https://www.yttowav.org',
      'Referer': 'https://www.yttowav.org/',
      'User-Agent': 'reminiscencia-youtube-importer',
    };
  }

  static String _canonicalVideoUrl(String id) =>
      'https://www.youtube.com/watch?v=$id';

  /// URL de descarga del WAV: la que devuelva el estado, o el endpoint canónico de `download` con
  /// `jobId=…` si no la da. Debe quedarse en el mismo origen que el conversor (no se sigue una
  /// redirección a otro host). `candidate` puede venir del server como ruta absoluta
  /// (`/api/youtube/download?jobId=…`) o como ruta relativa — en ambos casos `base.resolve` da la URL
  /// correcta; solo cuando no hay candidate construimos la ruta nosotros con `_opEndpoint`.
  Uri _resolveDownload(String? candidate, String jobId, {Uri? base}) {
    final effectiveBase = base ?? converterBase;
    final Uri uri;
    if (candidate == null || candidate.trim().isEmpty) {
      uri = _opEndpoint(
        'download',
        base: effectiveBase,
        query: {'jobId': jobId},
      );
    } else {
      uri = _converterEndpoint(candidate.trim(), base: effectiveBase);
    }
    if (uri.origin != effectiveBase.resolve('/').origin) {
      throw const AppException(
        'El conversor devolvió una dirección de descarga no válida.',
      );
    }
    return uri;
  }

  static Map<String, dynamic> _json(http.Response response) {
    try {
      final data = jsonDecode(response.body);
      if (data is Map<String, dynamic>) return data;
    } on FormatException {
      // Mensaje común para respuestas no JSON.
    }
    throw const AppException('La web devolvió una respuesta inválida.');
  }

  static Uri? _youtubeImportUrl(String value) {
    final uri = Uri.tryParse(value);
    if (uri == null || uri.scheme != 'https' || uri.userInfo.isNotEmpty) {
      return null;
    }
    const hosts = {
      'youtube.com',
      'www.youtube.com',
      'm.youtube.com',
      'music.youtube.com',
    };
    final host = uri.host.toLowerCase();
    if (host == 'youtu.be') {
      final id = uri.pathSegments.isEmpty ? '' : uri.pathSegments.first;
      return _validId(id) ? uri : null;
    }
    if (!hosts.contains(host)) {
      return null;
    }
    final list = uri.queryParameters['list'];
    if (list != null && RegExp(r'^[A-Za-z0-9_-]{1,200}$').hasMatch(list)) {
      return uri;
    }
    if (uri.path == '/watch' && _validId(uri.queryParameters['v'] ?? '')) {
      return uri;
    }
    if (uri.pathSegments.length == 2 &&
        (uri.pathSegments.first == 'shorts' ||
            uri.pathSegments.first == 'embed') &&
        _validId(uri.pathSegments.last)) {
      return uri;
    }
    return null;
  }

  static String? _videoId(String value) {
    final uri = Uri.tryParse(value);
    if (uri == null || uri.scheme != 'https') return null;
    final host = uri.host.toLowerCase();
    if (host == 'youtu.be') {
      final id = uri.pathSegments.isEmpty ? '' : uri.pathSegments.first;
      return _validId(id) ? id : null;
    }
    if (!{
      'youtube.com',
      'www.youtube.com',
      'm.youtube.com',
      'music.youtube.com',
    }.contains(host)) {
      return null;
    }
    final id = uri.path == '/watch'
        ? uri.queryParameters['v']
        : (uri.pathSegments.length == 2 &&
                  (uri.pathSegments.first == 'shorts' ||
                      uri.pathSegments.first == 'embed')
              ? uri.pathSegments.last
              : null);
    return id != null && _validId(id) ? id : null;
  }

  static bool _validId(String id) =>
      RegExp(r'^[A-Za-z0-9_-]{11}$').hasMatch(id);

  static String _safeTitle(String title) {
    final clean = title
        .replaceAll(RegExp(r'[\\/:*?"<>|]+'), ' ')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
    final cut = String.fromCharCodes(
      (clean.isEmpty ? 'audio' : clean).runes.take(kYoutubeMaxTitleRunes),
    ).trim();
    return cut.isEmpty ? 'audio' : cut;
  }

  static bool _validWavPrefix(List<int> prefix) =>
      prefix.length >= 12 &&
      String.fromCharCodes(prefix.sublist(0, 4)) == 'RIFF' &&
      String.fromCharCodes(prefix.sublist(8, 12)) == 'WAVE';

  static Future<void> _deleteQuietly(FileSystemEntity entity) async {
    try {
      if (await entity.exists()) await entity.delete(recursive: true);
    } catch (_) {
      // El directorio temporal puede ser limpiado por Android.
    }
  }
}
