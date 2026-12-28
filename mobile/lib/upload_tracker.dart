import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';

import 'api_config.dart';
import 'app_error.dart';
import 'auth_store.dart';
import 'library_store.dart';
import 'local_audio.dart';
import 'shared_upload.dart';
import 'song.dart';
import 'upload_fingerprint.dart';
import 'worker_catalog_client.dart';
import 'zip_audio.dart';

/// Seguimiento de cada canción subida para todos, de principio a fin (ADR-0059): conversión, envío al bucket privado
/// de R2 (directo con URL firmada o por trozos) y publicación en el catálogo con `POST /api/buzon/publish`.
///
/// En cuanto termina la conversión, la canción aparece en la biblioteca con «Publicándose…» y suena desde su copia
/// Opus local. Al publicarse, esa copia se queda como audio guardado de la canción pública: no hay ningún momento en
/// el que haya que ir a la red para oír lo que se acaba de subir.
///
/// Lo enviado y no publicado (sin red, servidor ocupado, app cerrada) se guarda con su Opus y se vuelve a publicar solo:
/// al volver a la app, al abrirla y cada [kPublishPollInterval] con la app en primer plano. Con la app en segundo plano o
/// sin nada pendiente no hay temporizadores ni peticiones. Repetir una publicación es seguro: el Worker reconoce la
/// canción por su contenido.

/// Cada cuánto se vuelve a intentar lo que no se pudo publicar (o, sin Worker, cada cuánto se mira si ya aparece).
const Duration kPublishPollInterval = Duration(seconds: 60);

/// Tras este tiempo desde que se guarda en R2, la canción pasa a «pendiente de aparecer». Se sigue intentando igual.
const Duration kPublishPollLimit = Duration(minutes: 10);

/// Lo que siguen a la vista las subidas ya publicadas cuando no queda ninguna en marcha.
const Duration kPublishedLinger = Duration(seconds: 30);

const String kPublishingLabel = 'Publicándose…';
const String kUploadErrorLabel = 'Error';
const String kSlowPublishMessage =
    'Aún no aparece en la biblioteca; seguiremos comprobando';
const String kAlreadyPublishedLabel = 'Ya estaba en la biblioteca';

/// Prefijo de las canciones provisionales: no coincide con «S» (catálogo) ni con «L» (solo en este teléfono).
const String kProvisionalIdPrefix = 'P';

bool isProvisionalSongId(String id) => id.startsWith(kProvisionalIdPrefix);

String newProvisionalId(Random random) =>
    kProvisionalIdPrefix + _randomHex(random);

/// Prefijo de los grupos de un ZIP. No es id de canción.
const String kZipGroupPrefix = 'Z';

String _randomHex(Random random) => List<String>.generate(
  8,
  (_) => random.nextInt(256).toRadixString(16).padLeft(2, '0'),
).join();

enum UploadStage {
  queued,
  converting,
  sending,
  saved,
  publishing,
  published,
  slow,
  failed,
}

/// Revisa las canciones de una tanda antes de ponerlas en la cola y devuelve las posiciones que no se suben.
typedef UploadReview = Future<Set<int>> Function(List<PickedAudioFile> songs);

/// Temporizador periódico. Se sustituye en pruebas.
typedef PeriodicTimerFactory =
    Timer Function(Duration period, void Function() onTick);

Timer _periodic(Duration period, void Function() onTick) =>
    Timer.periodic(period, (_) => onTick());

/// Canción publicada (solo lo que hace falta para reconocerla).
@immutable
class PublishedSong {
  const PublishedSong(
    this.id,
    this.title, {
    this.artist = '',
    this.folderId,
    this.sha256 = '',
  });

  final String id;
  final String title;
  final String artist;
  final String? folderId;

  /// SHA-256 hex del audio publicado, o vacío si el catálogo no lo tiene (canciones anteriores a ADR-0052). Es como se
  /// reconoce una subida ya publicada. El id no sirve para eso: suele salir del contenido (`S` + 16 hex), pero manda el que
  /// ponga el Worker.
  final String sha256;
}

/// Id estable del álbum de una playlist de YouTube (el mismo que calcula `sonidos.catalog`).
String youtubeFolderId(String playlistId) =>
    'F${sha256.convert(utf8.encode('youtube:$playlistId')).toString().substring(0, 16)}';

/// Lee las canciones publicadas en la web.
abstract interface class PublishedSongsSource {
  Future<List<PublishedSong>> fetch();
}

/// `data/songs.json` de la web, sin caché intermedia. Solo lee id, título, artista y álbum.
class HttpPublishedSongs implements PublishedSongsSource {
  HttpPublishedSongs({required this.client, Uri? uri})
    : uri = uri ?? Uri.parse('${kLibraryBase}data/songs.json');

  final http.Client client;
  final Uri uri;

  @override
  Future<List<PublishedSong>> fetch() async {
    final response = await client
        .get(uri, headers: const {'Cache-Control': 'no-cache'})
        .timeout(const Duration(seconds: 20));
    if (response.statusCode != 200) {
      throw HttpException('HTTP ${response.statusCode}', uri: uri);
    }
    return parsePublishedSongs(utf8.decode(response.bodyBytes));
  }
}

/// Id, título, artista y álbum de cada canción de un `songs.json`. Las entradas raras se omiten.
List<PublishedSong> parsePublishedSongs(String body) {
  final decoded = jsonDecode(body);
  if (decoded is! List) {
    throw const FormatException('songs.json no es una lista.');
  }
  return [
    for (final entry in decoded)
      if (entry is Map && entry['id'] is String && entry['title'] is String)
        PublishedSong(
          entry['id'] as String,
          entry['title'] as String,
          artist: entry['artist'] is String ? entry['artist'] as String : '',
          folderId: entry['folder_id'] is String
              ? entry['folder_id'] as String
              : null,
          sha256: _normalizeSha256(entry['sha256']),
        ),
  ];
}

/// Primer `id` de `event.added` de la respuesta de `/api/buzon/publish`, o null si no lo trae.
String? _extractAddedId(Map<String, Object?>? event) {
  if (event == null) return null;
  final added = event['added'];
  if (added is! List || added.isEmpty) return null;
  final first = added.first;
  if (first is! Map) return null;
  final id = first['id'];
  return id is String && id.isNotEmpty ? id : null;
}

/// SHA-256 válido (64 hex en minúsculas) o cadena vacía. Defensivo: canciones antiguas del catálogo
/// (importadas de Internet Archive antes de ADR-0052) no traen `sha256`.
String _normalizeSha256(Object? value) {
  if (value is! String) return '';
  final trimmed = value.trim().toLowerCase();
  if (trimmed.length != 64) return '';
  for (final rune in trimmed.runes) {
    final ok = (rune >= 0x30 && rune <= 0x39) || (rune >= 0x61 && rune <= 0x66);
    if (!ok) return '';
  }
  return trimmed;
}

/// Títulos comparables: minúsculas, sin tildes (compuestas o descompuestas) y sin espacios repetidos.
String foldTitle(String text) {
  const from = 'áàäâãéèëêíìïîóòöôõúùüûñç';
  const to = 'aaaaaeeeeiiiiooooouuuunc';
  final buffer = StringBuffer();
  for (final rune in text.toLowerCase().runes) {
    if (rune >= 0x300 && rune <= 0x36f) continue;
    final char = String.fromCharCode(rune);
    final index = from.indexOf(char);
    buffer.write(index < 0 ? char : to[index]);
  }
  return buffer.toString().trim().replaceAll(RegExp(r'\s+'), ' ');
}

/// Lo que hace falta para publicar una subida que ya está en el almacén, y para repetirlo si no se pudo a la primera,
/// sin volver a enviar el audio.
@immutable
class UploadReceipt {
  const UploadReceipt({
    required this.sha256,
    this.uploadId,
    this.r2Key,
    this.sizeBytes,
  });

  /// SHA-256 hex del Opus enviado: el Worker comprueba que el audio que publica es ese.
  final String sha256;

  /// Dónde quedó: `entrada/<uploadId>/` y, si fue directo a R2, la clave completa.
  final String? uploadId;
  final String? r2Key;
  final int? sizeBytes;

  Map<String, Object?> toJson() => {
    'sha256': sha256,
    if (uploadId != null) 'upload_id': uploadId,
    if (r2Key != null) 'r2_key': r2Key,
    if (sizeBytes != null) 'size_bytes': sizeBytes,
  };

  /// Null si no hay o no vale: entonces la subida se reconoce mirando el catálogo.
  static UploadReceipt? tryParse(Object? json) {
    if (json is! Map) return null;
    final sha = _normalizeSha256(json['sha256']);
    if (sha.isEmpty) return null;
    String? text(Object? value) =>
        value is String && value.isNotEmpty ? value : null;
    final size = json['size_bytes'];
    return UploadReceipt(
      sha256: sha,
      uploadId: text(json['upload_id']),
      r2Key: text(json['r2_key']),
      sizeBytes: size is int ? size : null,
    );
  }
}

/// Un archivo subido y su estado.
class UploadEntry {
  UploadEntry({
    required this.key,
    required this.name,
    required this.title,
    this.source,
    this.stage = UploadStage.queued,
    this.opusPath,
    this.durationS = 0,
    this.baseline,
    this.savedAt,
    this.error,
    this.groupKey,
    this.groupName,
    this.youtubePlaylistId,
    this.youtubePlaylistName,
    this.artist = '',
    this.receipt,
  }) : contentSha256 = receipt?.sha256;

  /// Id de la canción provisional (`P` + 16 hexadecimales).
  final String key;

  /// Nombre del archivo elegido y título (el nombre sin extensión).
  final String name;
  final String title;

  /// Archivo original, para reintentar si no llegó a convertirse. Null tras reabrir la app.
  PickedAudioFile? source;
  UploadStage stage;

  /// Trozo que se envía y número de trozos.
  int part = 0;
  int parts = 0;

  /// Convertida, esperando hueco para enviarse (ADR-0030): «Esperando para subir», sin barra (ADR-0033).
  bool waitingToSend = false;

  /// Copia Opus local: suena mientras se publica y sirve para reintentar sin convertir otra vez.
  String? opusPath;
  double durationS;

  /// Ids publicados antes de subir: la canción nueva es la que no estaba.
  Set<String>? baseline;
  DateTime? savedAt;
  String? error;

  /// Id de la canción publicada: el que da el Worker.
  String? publishedId;

  /// La canción ya estaba en la biblioteca antes de subirla.
  bool alreadyPresent = false;

  /// Ya se ha visto en el catálogo. Desde entonces no vuelve a ser provisional: si alguien la elimina de la biblioteca, no
  /// reaparece como «Publicándose…».
  bool seenInCatalog = false;

  /// SHA-256 hex (64 caracteres, minúsculas) del Opus de esta subida. Lo da el envío; si no, se calcula la primera vez
  /// que haga falta reconocerla por contenido.
  String? contentSha256;

  /// Ya está en el almacén y con esto se publica. Null si aún no se ha enviado o si, ya publicada, el servidor ha contestado:
  /// no queda nada que decirle.
  UploadReceipt? receipt;

  /// Vuelta en la que el servidor no pudo publicarla (ver [UploadTracker.checkNow]); 0 si no le ha pasado.
  int failedRound = 0;

  /// Huella acústica ya calculada, para no decodificar la canción otra vez al repetir la publicación. Ocupa unos 300 KB: se
  /// suelta al publicarse.
  Map<String, Object?>? fingerprint;
  bool fingerprintDone = false;

  /// El Worker no encontró su audio y ya se ha vuelto a enviar una vez sola.
  bool sentAgain = false;

  /// Grupo del ZIP del que salió (clave `Z…` y nombre del ZIP). Null si se eligió suelta.
  final String? groupKey;
  final String? groupName;
  final String? youtubePlaylistId;
  final String? youtubePlaylistName;
  final String artist;

  /// Porcentaje enviado, por trozos.
  int get percent => parts <= 0 ? 0 : (part * 100 / parts).round();

  bool get awaitingPublication =>
      stage == UploadStage.saved || stage == UploadStage.publishing;

  /// Ya se guardó (o se publicó) y se puede buscar en la web.
  bool get matchable => awaitingPublication || stage == UploadStage.slow;

  bool get canRetry => stage == UploadStage.failed;

  /// Texto del estado para la interfaz.
  String get statusText => switch (stage) {
    UploadStage.queued => 'En espera',
    UploadStage.converting => 'Convirtiendo a Opus…',
    // Sin ningún trozo confirmado (un archivo de un trozo pasa así casi todo el envío) no se dice «0 %»: la barra se
    // mueve sin porcentaje y no parece parada (ADR-0033, igual que la web).
    UploadStage.sending =>
      waitingToSend
          ? 'Esperando para subir'
          : percent > 0
          ? 'Subiendo… $percent %'
          : 'Subiendo…',
    UploadStage.saved => 'Guardada en la nube',
    UploadStage.publishing => 'Publicándose…',
    UploadStage.published =>
      alreadyPresent ? kAlreadyPublishedLabel : 'Publicada',
    UploadStage.slow => kSlowPublishMessage,
    UploadStage.failed => 'Error: ${error ?? 'no se pudo subir.'}',
  };

  /// Valor de la barra: null es indeterminada (convirtiendo, enviando sin ningún trozo confirmado o publicándose).
  /// Si [showsBar] es false, la barra no se ve (pero guarda su hueco).
  double? get progress => switch (stage) {
    UploadStage.queued => 0,
    UploadStage.converting => null,
    UploadStage.sending => parts <= 0 || part <= 0 ? null : part / parts,
    UploadStage.saved => 1,
    UploadStage.publishing => null,
    UploadStage.published => 1,
    UploadStage.slow => 1,
    UploadStage.failed => 0,
  };

  /// ¿Hay algo que medir? En espera, esperando para subir, con error o pendiente de aparecer, no (como la web).
  bool get showsBar => switch (stage) {
    UploadStage.queued || UploadStage.failed || UploadStage.slow => false,
    UploadStage.sending => !waitingToSend,
    _ => true,
  };

  /// Canción provisional para la biblioteca: suena desde la copia Opus local.
  Song? toSong() {
    final path = opusPath;
    if (path == null) return null;
    return Song(
      id: key,
      title: title,
      artist: artist,
      year: null,
      tags: const [],
      folderId: null,
      durationS: durationS,
      license: '',
      audio: path,
      local: true,
      uploadStatus: stage == UploadStage.failed
          ? kUploadErrorLabel
          : kPublishingLabel,
    );
  }

  Map<String, Object?> toJson() => {
    'key': key,
    'name': name,
    'title': title,
    'stage': stage.name,
    'opus': opusPath,
    'duration_s': durationS,
    'baseline': baseline?.toList(),
    'saved_at': savedAt?.millisecondsSinceEpoch,
    'error': error,
    if (groupKey != null) 'group': groupKey,
    if (groupName != null) 'group_name': groupName,
    if (youtubePlaylistId != null) 'youtube_playlist_id': youtubePlaylistId,
    if (youtubePlaylistName != null)
      'youtube_playlist_name': youtubePlaylistName,
    if (artist.isNotEmpty) 'artist': artist,
    if (receipt != null) 'receipt': receipt!.toJson(),
  };

  /// Lanza FormatException si la entrada no es válida.
  factory UploadEntry.fromJson(Map<String, dynamic> json) {
    final key = json['key'];
    final name = json['name'];
    final title = json['title'];
    final stage = UploadStage.values.asNameMap()[json['stage']];
    final opus = json['opus'];
    if (key is! String ||
        !isProvisionalSongId(key) ||
        name is! String ||
        title is! String ||
        stage == null ||
        opus is! String) {
      throw const FormatException('Entrada de subida no válida.');
    }
    final baseline = json['baseline'];
    final savedAt = json['saved_at'];
    final error = json['error'];
    final duration = json['duration_s'];
    final group = json['group'];
    final groupName = json['group_name'];
    final playlistId = json['youtube_playlist_id'];
    final playlistName = json['youtube_playlist_name'];
    final artist = json['artist'];
    final grouped = group is String && groupName is String;
    final hasPlaylist = playlistId is String && playlistName is String;
    return UploadEntry(
      key: key,
      name: name,
      title: title,
      stage: stage,
      opusPath: opus,
      durationS: duration is num ? duration.toDouble() : 0,
      baseline: baseline is List ? baseline.whereType<String>().toSet() : null,
      savedAt: savedAt is int
          ? DateTime.fromMillisecondsSinceEpoch(savedAt)
          : null,
      error: error is String ? error : null,
      groupKey: grouped ? group : null,
      groupName: grouped ? groupName : null,
      youtubePlaylistId: hasPlaylist ? playlistId : null,
      youtubePlaylistName: hasPlaylist ? playlistName : null,
      artist: artist is String ? artist : '',
      receipt: UploadReceipt.tryParse(json['receipt']),
    );
  }
}

/// Un ZIP elegido: su nombre, cuántos archivos se ignoraron y, si no se pudo abrir, el motivo.
class UploadGroup {
  UploadGroup({
    required this.key,
    required this.name,
    required this.songs,
    this.ignored = 0,
    this.error,
  });

  final String key;

  /// Nombre del ZIP («Álbum.zip»).
  final String name;

  /// Canciones que se sacaron del ZIP.
  final int songs;

  /// Archivos que no se subieron: carpetas del sistema, ocultos o que no son audio.
  final int ignored;

  /// Motivo si el ZIP no se pudo abrir (dañado o cifrado).
  final String? error;

  /// «Álbum.zip: 12 canciones».
  String get headline {
    if (error != null) return name;
    if (songs == 0) return '$name: no tiene canciones';
    return '$name: $songs ${songs == 1 ? 'canción' : 'canciones'}';
  }

  /// «Se ignoraron 3 archivos que no son canciones.» Null si no se ignoró ninguno.
  String? get ignoredText {
    if (ignored <= 0) return null;
    return ignored == 1
        ? 'Se ignoró 1 archivo que no es una canción.'
        : 'Se ignoraron $ignored archivos que no son canciones.';
  }
}

/// Lo que se ve en la lista de subidas: una canción suelta o un ZIP con sus canciones.
class UploadSection {
  UploadSection.single(UploadEntry entry) : group = null, entries = [entry];
  const UploadSection.zip(UploadGroup this.group, this.entries);

  final UploadGroup? group;
  final List<UploadEntry> entries;
}

/// Aviso para la persona (por ejemplo, «ya está publicada»).
@immutable
class UploadNotice {
  const UploadNotice({required this.key, required this.message});

  final String key;
  final String message;
}

/// Guarda en el teléfono las subidas por publicar y sus copias Opus, dentro de `biblioteca-local/subidas`
/// (fuera de la copia de seguridad del sistema, como el resto de `biblioteca-local`).
class UploadsStore {
  UploadsStore({Future<Directory> Function()? root})
    : _resolveRoot = root ?? _documentsRoot;

  final Future<Directory> Function() _resolveRoot;
  Directory? _root;
  Future<void> _serial = Future<void>.value();

  static Future<Directory> _documentsRoot() async {
    final docs = await getApplicationDocumentsDirectory();
    return Directory('${docs.path}/$kLocalDirName/subidas');
  }

  Future<Directory> _dir() async {
    final cached = _root;
    if (cached != null) return cached;
    final root = await _resolveRoot();
    await root.create(recursive: true);
    _root = root;
    return root;
  }

  Future<File> opusFile(String key) async =>
      File('${(await _dir()).path}/$key.opus');

  Future<List<UploadEntry>> read() async {
    final index = File('${(await _dir()).path}/subidas.json');
    if (!await index.exists()) return [];
    final decoded = jsonDecode(await index.readAsString());
    final list = decoded is Map<String, dynamic> ? decoded['subidas'] : null;
    if (list is! List) return [];
    final entries = <UploadEntry>[];
    for (final item in list) {
      if (item is! Map<String, dynamic>) continue;
      try {
        entries.add(UploadEntry.fromJson(item));
      } on FormatException {
        // Entrada dañada: se ignora.
      }
    }
    return entries;
  }

  /// Escrituras una detrás de otra; cada una reemplaza el índice entero.
  Future<void> write(List<UploadEntry> entries) {
    final body = jsonEncode({
      'version': 1,
      'subidas': [for (final entry in entries) entry.toJson()],
    });
    final run = _serial.then((_) async {
      final dir = await _dir();
      final temp = File('${dir.path}/subidas.json.tmp');
      await temp.writeAsString(body, flush: true);
      await temp.rename('${dir.path}/subidas.json');
    });
    _serial = run.then<void>((_) {}, onError: (Object _) {});
    return run;
  }

  /// Borra las copias Opus que no son de ninguna de las subidas [keepKeys] (ni de las que se están convirtiendo).
  Future<void> deleteOrphans(Set<String> keepKeys) async {
    final dir = await _dir();
    await for (final entity in dir.list()) {
      if (entity is! File) continue;
      final name = entity.uri.pathSegments.last;
      if (!name.endsWith('.opus')) continue;
      if (keepKeys.contains(name.substring(0, name.length - 5))) continue;
      await entity.delete();
    }
  }
}

/// Estado de todas las subidas de esta sesión (y de las que quedaron por publicar).
class UploadTracker extends ChangeNotifier {
  UploadTracker({
    this.uploader,
    this.published,
    this.store,
    DateTime Function()? clock,
    PeriodicTimerFactory? timer,
    Random? random,
    Set<String> Function()? knownIds,
    this.onPublished,
    this.keepAudio,
    ApiRoutes? routes,
    this.workerCatalog,
    OpusFingerprinter? fingerprinter,
  }) : _routes = routes ?? apiRoutes,
       _clock = clock ?? DateTime.now,
       _timerFactory = timer ?? _periodic,
       _random = random ?? Random.secure(),
       _knownIds = knownIds ?? (() => <String>{}),
       _fingerprinter = fingerprinter ?? computeOpusFingerprint;

  /// Cliente del catálogo en el Worker (ADR-0052): con él, cada canción se publica en cuanto se termina de enviar. Sin él
  /// solo se mira si ha aparecido en el catálogo.
  final WorkerCatalogClient? workerCatalog;

  final SharedUploader? uploader;

  /// Decide antes de cada tanda si se sube por el Worker o por Vercel (ADR-0029).
  final ApiRoutes _routes;

  /// Fija el destino de la tanda que empieza (solo con el subidor libre: nunca cambia a mitad de un archivo).
  Future<void> _chooseRoute(SharedUploader shared) async {
    shared.route = await _routes.uploadRoute(shared.client);
  }

  /// Sin él no se comprueba la publicación (solo al sincronizar la biblioteca).
  final PublishedSongsSource? published;

  /// Sin él las copias Opus son temporales: no hay canción provisional ni se recuerda nada.
  final UploadsStore? store;

  /// Se llama al detectar una canción publicada (la biblioteca se sincroniza).
  final void Function(UploadEntry entry)? onPublished;

  /// Guarda una copia de [audio] como audio de la canción pública [id]. Se llama antes de darla por publicada y solo si es
  /// el mismo audio.
  final Future<void> Function(String id, File audio)? keepAudio;

  final DateTime Function() _clock;
  final PeriodicTimerFactory _timerFactory;
  final Random _random;

  /// Ids del catálogo conocidos, si no se puede leer `songs.json` antes de subir.
  final Set<String> Function() _knownIds;

  /// Función que calcula la huella acústica del Opus que se va a publicar (ADR-0048 Fase B, 2026-12-23).
  /// Por defecto decodifica con FFmpeg a 16 kHz mono y llama a `fingerprint()`; en pruebas se inyecta una
  /// que devuelve el payload fijo (y no necesita audio real).
  final OpusFingerprinter _fingerprinter;

  final List<UploadEntry> _entries = [];

  /// ZIPs elegidos, por clave.
  final Map<String, UploadGroup> _groups = {};

  /// Orden de la lista: claves de canciones sueltas y de grupos.
  final List<String> _layout = [];
  final StreamController<UploadNotice> _notices =
      StreamController<UploadNotice>.broadcast();

  /// Tandas en cola o en marcha (se hacen de una en una, en orden: ver [_serial]).
  int _jobs = 0;

  /// Selecciones que se están preparando (abrir ZIP, aviso de duplicados).
  int _preparing = 0;
  final List<Future<void> Function()> _queue = [];
  bool _draining = false;

  /// Veces que se ha salido de la app: una tanda que esperaba su turno no empieza si se salió mientras tanto.
  int _pauses = 0;
  bool _foreground = true;
  bool _checking = false;
  bool _restored = false;
  bool _disposed = false;
  Timer? _timer;

  /// En marcha cuando solo falta quitar de la lista lo publicado (ver [_ensureTidy]).
  Timer? _tidyTimer;

  /// Publicaciones de una en una y en orden: el catálogo se escribe de una en una, y así una ráfaga no compite consigo misma.
  Future<void> _publishChain = Future<void>.value();

  /// Claves de las subidas que esperan su turno para publicarse o que se están publicando.
  final Set<String> _publishing = {};

  /// Cambia cuando una publicación no se ha podido hacer: las que esperaban detrás no lo intentan (fallarían igual, y cada
  /// intento sin red tarda) y quedan para la próxima comprobación.
  int _publishRound = 0;

  /// Trabajo lanzado sin esperar (comprobaciones de publicación y escrituras del estado) que no ha terminado.
  final Set<Future<void>> _background = {};

  List<UploadEntry> get entries => List.unmodifiable(_entries);

  /// Solo pruebas: muestra subidas ya en un paso concreto (la hoja a anchos pequeños y sus capturas; ADR-0033). Con
  /// [group], van juntas bajo su ZIP.
  @visibleForTesting
  void debugShow(List<UploadEntry> entries, {UploadGroup? group}) {
    _entries.addAll(entries);
    if (group != null) {
      _groups[group.key] = group;
      _layout.add(group.key);
    } else {
      _layout.addAll(entries.map((entry) => entry.key));
    }
    _changed();
  }

  /// Solo pruebas: avisa de un cambio hecho a mano en una subida (por ejemplo, su porcentaje).
  @visibleForTesting
  void debugChanged() => _changed();

  /// Termina cuando no queda trabajo en segundo plano, también el que lance ese mismo trabajo. Después, el estado
  /// guardado refleja lo que se ve. Las pruebas lo esperan en vez de dormir un tiempo fijo.
  Future<void> idle() async {
    while (_background.isNotEmpty) {
      await Future.wait(
        List.of(_background),
      ).then<void>((_) {}, onError: (Object _) {});
    }
  }

  void _inBackground(Future<void> work) {
    _background.add(work);
    unawaited(work.whenComplete(() => _background.remove(work)));
  }

  /// La lista agrupada: cada ZIP con sus canciones, en el orden en que se eligieron.
  List<UploadSection> get sections {
    final byGroup = <String, List<UploadEntry>>{};
    final single = <String, UploadEntry>{};
    for (final entry in _entries) {
      final group = entry.groupKey;
      if (group != null && _groups.containsKey(group)) {
        (byGroup[group] ??= []).add(entry);
      } else {
        single[entry.key] = entry;
      }
    }
    return [
      for (final key in _layout)
        if (_groups[key] case final group?)
          UploadSection.zip(group, List.unmodifiable(byGroup[key] ?? const []))
        else if (single[key] case final entry?)
          UploadSection.single(entry),
    ];
  }

  /// True mientras se prepara, se convierte o se envía algo, o hay una tanda esperando su turno.
  bool get busy => _jobs > 0 || _preparing > 0;

  /// Pone una tanda (o un reintento) en la cola: se hacen de una en una y en orden, porque el destino (Worker o Vercel)
  /// se fija al empezar cada tanda y nunca cambia a mitad de un archivo. Así se pueden elegir más archivos, o reintentar
  /// uno, mientras otros se suben (como en la web; ADR-0033). Si se sale de la app mientras espera su turno, no empieza
  /// (la conversión no sigue en segundo plano): sus archivos quedan con error y «Reintentar», como los de la tanda que
  /// se estaba subiendo.
  Future<T> _serial<T>(
    List<UploadEntry> entries,
    Future<T> Function() job,
    T Function() skipped,
  ) {
    final pausesAtStart = _pauses;
    final done = Completer<T>();
    _jobs += 1;
    _changed();
    _queue.add(() async {
      try {
        if (_pauses != pausesAtStart || _disposed) {
          for (final entry in entries) {
            if (entry.stage.index >= UploadStage.saved.index) continue;
            entry
              ..stage = UploadStage.failed
              ..waitingToSend = false
              ..error = failureReason(kPausedUploadMessage);
          }
          _changed();
          await _persist();
          done.complete(skipped());
        } else {
          done.complete(await job());
        }
      } catch (error, stack) {
        done.completeError(error, stack);
      } finally {
        _jobs -= 1;
        _changed();
      }
    });
    _drain();
    return done.future;
  }

  /// Hace las tandas de la cola de una en una. La primera empieza ya, en la misma llamada.
  void _drain() {
    if (_draining) return;
    _draining = true;
    unawaited(() async {
      while (_queue.isNotEmpty) {
        await _queue.removeAt(0)();
      }
      _draining = false;
    }());
  }

  /// Avisos para mostrar en la interfaz.
  Stream<UploadNotice> get notices => _notices.stream;

  UploadEntry? entryOrNull(String key) {
    for (final entry in _entries) {
      if (entry.key == key) return entry;
    }
    return null;
  }

  /// «2 de 3 publicadas».
  String get summary {
    final total = _entries.length;
    if (total == 0) return 'Ninguna canción para subir';
    final done = _entries.where((e) => e.stage == UploadStage.published).length;
    return '$done de $total ${total == 1 ? 'publicada' : 'publicadas'}';
  }

  /// Canciones provisionales: lo convertido que aún no se ve en el catálogo.
  List<Song> provisionalSongs({Set<String> catalogIds = const {}}) => [
    for (final entry in _entries)
      if (!(entry.stage == UploadStage.published &&
          (entry.seenInCatalog || catalogIds.contains(entry.publishedId))))
        ?entry.toSong(),
  ];

  /// Convierte [files] de uno en uno y los envía hasta dos a la vez (ADR-0030). Sin red lanza AppException sin crear
  /// nada.
  ///
  /// Un ZIP no se sube: se leen sus canciones (también las de subcarpetas) y cada una se sube como si se hubiera
  /// elegida suelta, con su nombre base como título. Si un ZIP está dañado o cifrado, su grupo lleva el error y
  /// las demás siguen.
  ///
  /// [review] (opcional) recibe las canciones de la tanda, ya sacadas de los ZIP, antes de ponerlas en la cola, y
  /// devuelve las posiciones que no se suben (por ejemplo, las que parecen repetidas y la persona quita; ADR-0026).
  Future<SharedUploadResult> start(
    List<PickedAudioFile> files, {
    UploadReview? review,
  }) async {
    final shared = uploader;
    if (shared == null) {
      throw const AppException(
        'Subir canciones no está disponible en este teléfono.',
      );
    }
    if (files.isEmpty) return const SharedUploadResult([]);
    if (!await shared.hasConnection()) {
      throw const AppException(kOfflineMessage);
    }
    _preparing += 1;
    _changed();
    final batch = <UploadEntry>[];
    final songs = <PickedAudioFile>[];
    final layout = <String>[];
    try {
      for (final file in files) {
        if (file.zip == null && isZipName(file.name)) {
          final (group, zipSongs) = await _openZip(file);
          _groups[group.key] = group;
          layout.add(group.key);
          for (final song in zipSongs) {
            final picked = PickedAudioFile(
              name: song.name,
              path: song.zipPath,
              zip: song,
            );
            batch.add(_newEntry(picked, group: group));
            songs.add(picked);
          }
          continue;
        }
        final entry = _newEntry(file);
        layout.add(entry.key);
        batch.add(entry);
        songs.add(file);
      }
      if (review != null && songs.isNotEmpty) {
        final dropped = await review(List.unmodifiable(songs));
        if (dropped.isNotEmpty) {
          final droppedKeys = {
            for (final index in dropped)
              if (index >= 0 && index < batch.length) batch[index].key,
          };
          final keptGroups = <String>{};
          final emptiedGroups = <String>{};
          for (var i = batch.length - 1; i >= 0; i--) {
            final group = batch[i].groupKey;
            if (droppedKeys.contains(batch[i].key)) {
              if (group != null) emptiedGroups.add(group);
              batch.removeAt(i);
              songs.removeAt(i);
            } else if (group != null) {
              keptGroups.add(group);
            }
          }
          // Un ZIP al que no le queda ninguna canción no deja un grupo vacío en la lista.
          emptiedGroups.removeAll(keptGroups);
          layout.removeWhere(
            (key) => droppedKeys.contains(key) || emptiedGroups.contains(key),
          );
          emptiedGroups.forEach(_groups.remove);
        }
      }
    } finally {
      _preparing -= 1;
    }
    _entries.addAll(batch);
    _layout.addAll(layout);
    if (batch.isEmpty) {
      _changed();
      return const SharedUploadResult([]);
    }
    // Se ven ya «En espera» aunque otra tanda se esté subiendo.
    _changed();
    return _serial(
      batch,
      () => _run(batch, songs),
      () => SharedUploadResult([
        for (final entry in batch)
          UploadItemResult(
            name: entry.name,
            title: entry.title,
            outcome: UploadOutcome.pending,
            message: kPausedUploadMessage,
          ),
      ]),
    );
  }

  UploadEntry _newEntry(PickedAudioFile file, {UploadGroup? group}) =>
      UploadEntry(
        key: newProvisionalId(_random),
        name: file.name,
        title: titleFromFileName(file.name),
        source: file,
        groupKey: group?.key,
        groupName: group?.name,
        youtubePlaylistId: file.youtubePlaylistId,
        youtubePlaylistName: file.youtubePlaylistName,
        artist: file.artist,
      );

  /// Lee las canciones de un ZIP. Si no se puede abrir, el grupo lleva el motivo y no tiene canciones.
  Future<(UploadGroup, List<ZipSongRef>)> _openZip(PickedAudioFile file) async {
    final key = kZipGroupPrefix + _randomHex(_random);
    try {
      final listing = await listZipAudio(file.path, file.name);
      return (
        UploadGroup(
          key: key,
          name: file.name,
          songs: listing.songs.length,
          ignored: listing.ignored,
        ),
        listing.songs,
      );
    } catch (error) {
      final reason = error is AppException
          ? error.message
          : '«${file.name}» no se pudo abrir.';
      return (
        UploadGroup(key: key, name: file.name, songs: 0, error: reason),
        const <ZipSongRef>[],
      );
    }
  }

  /// Vuelve a subir un archivo con error. Si ya estaba convertido, reenvía su Opus sin convertir de nuevo.
  Future<void> retry(String key) async {
    final entry = entryOrNull(key);
    final shared = uploader;
    if (entry == null || !entry.canRetry || shared == null) return;
    final opus = entry.opusPath == null ? null : File(entry.opusPath!);
    if (opus != null && await opus.exists()) {
      entry.sentAgain = false;
      await _sendAgain(shared, entry, opus);
      return;
    }
    final source = entry.source;
    if (source == null) {
      entry.error = 'ya no está el archivo original. Vuelve a elegirlo.';
      _changed();
      return;
    }
    entry
      ..stage = UploadStage.queued
      ..error = null
      ..opusPath = null;
    _changed();
    try {
      await _serial(
        [entry],
        () => _run([entry], [source]),
        () => const SharedUploadResult([]),
      );
    } on AppException catch (error) {
      entry
        ..stage = UploadStage.failed
        ..error = error.message;
      _changed();
    }
  }

  /// Pone en la cola el envío de un Opus ya convertido. «En espera» al momento; el envío, cuando le toque (puede haber
  /// otra tanda subiéndose; ADR-0033).
  Future<void> _sendAgain(SharedUploader shared, UploadEntry entry, File opus) {
    entry
      ..stage = UploadStage.queued
      ..receipt = null
      ..error = null
      ..part = 0
      ..parts = 0;
    _changed();
    return _serial([entry], () => _resend(shared, entry, opus), () {});
  }

  /// Reenvía el Opus ya convertido de una subida con error.
  Future<void> _resend(
    SharedUploader shared,
    UploadEntry entry,
    File opus,
  ) async {
    entry.stage = UploadStage.sending;
    _changed();
    final baseline = _fetchBaseline();
    try {
      await _chooseRoute(shared);
      final item = await shared.resend(
        opus,
        entry.name,
        albumId: entry.youtubePlaylistId,
        albumName: entry.youtubePlaylistName,
        artist: entry.artist,
        durationS: entry.durationS > 0 ? entry.durationS : null,
        onPart: (part, parts) {
          entry
            ..part = part
            ..parts = parts;
          _changed();
        },
      );
      _applyResult(entry, item, baseline);
    } catch (error) {
      entry
        ..stage = UploadStage.failed
        ..error = error is AppException
            ? error.message
            : 'error inesperado al subir.';
      _changed();
      _inBackground(_persist());
    }
  }

  Future<SharedUploadResult> _run(
    List<UploadEntry> batch,
    List<PickedAudioFile> files,
  ) async {
    final shared = uploader!;
    final saveTo = store;
    final baseline = _fetchBaseline();
    try {
      await _chooseRoute(shared);
      return await shared.upload(
        files,
        outputFor: saveTo == null
            ? null
            : (index) => saveTo.opusFile(batch[index].key),
        onProgress: (progress) {
          final entry = batch[progress.index];
          final stage = progress.sending
              ? UploadStage.sending
              : UploadStage.converting;
          final part = progress.part ?? 0;
          final parts = progress.parts ?? 0;
          // Un aviso que no cambia nada visible no repinta (ADR-0033).
          if (entry.stage == stage &&
              entry.part == part &&
              entry.parts == parts &&
              !entry.waitingToSend) {
            return;
          }
          entry
            ..stage = stage
            ..waitingToSend = false
            ..part = part
            ..parts = parts;
          _changed();
        },
        onConverted: (index, opus, audio) {
          final entry = batch[index];
          entry
            ..opusPath = opus.path
            ..durationS = audio.durationS;
          // Convertida: hasta que empiece su envío, «Esperando para subir» (no «Convirtiendo»).
          if (entry.stage == UploadStage.converting) {
            entry
              ..stage = UploadStage.sending
              ..waitingToSend = true
              ..part = 0
              ..parts = 0;
          }
          _changed();
          _inBackground(_persist());
        },
        onItemDone: (index, item) => _applyResult(batch[index], item, baseline),
      );
    } catch (error) {
      for (final entry in batch) {
        if (entry.stage.index < UploadStage.saved.index) {
          entry
            ..stage = UploadStage.failed
            ..error = error is AppException
                ? error.message
                : 'error inesperado al subir.';
        }
      }
      rethrow;
    } finally {
      _changed();
      // La subida no se considera terminada hasta que el estado guardado refleja
      // al menos la etapa actual. Si se deja en segundo plano, otra instancia
      // puede restaurar una etapa intermedia y marcarla erróneamente como fallida.
      await _persist();
    }
  }

  void _applyResult(
    UploadEntry entry,
    UploadItemResult item,
    Future<Set<String>> baseline,
  ) {
    if (item.outcome != UploadOutcome.uploaded) {
      _fail(entry, failureReason(item.message));
      return;
    }
    final sha = item.sha256;
    final durationS = item.durationS ?? 0;
    entry
      ..stage = UploadStage.saved
      ..error = null
      ..savedAt = _clock()
      ..receipt = sha == null
          ? null
          : UploadReceipt(
              sha256: sha,
              uploadId: item.uploadId,
              r2Key: item.r2Key,
              sizeBytes: item.sizeBytes,
            );
    if (sha != null) entry.contentSha256 = sha;
    if (durationS > 0) entry.durationS = durationS;
    _changed();
    // Se guarda ya: si el sistema cierra la app ahora mismo, al abrirla se publica sin volver a enviar nada.
    _inBackground(
      baseline.then((ids) {
        entry.baseline = ids;
        _ensurePolling();
        return _persist();
      }),
    );
    _enqueuePublish(entry);
    _ensurePolling();
  }

  /// Deja una subida con error y lo guarda.
  void _fail(UploadEntry entry, String reason) {
    entry
      ..stage = UploadStage.failed
      ..waitingToSend = false
      ..error = reason;
    _changed();
    _inBackground(_persist());
  }

  /// ¿Hay algo que decirle al servidor de esta subida, sin volver a enviar el audio? Publicarla; o, si se ha reconocido en el
  /// catálogo antes de que él contestara, darle sus datos: la ha podido publicar él solo, con lo que supiera de ella.
  bool _canPublish(UploadEntry entry) =>
      workerCatalog != null &&
      entry.receipt != null &&
      (entry.matchable || entry.stage == UploadStage.published);

  /// Pone una subida en la cola de publicación, si se puede y no está ya. Es segura de repetir.
  void _enqueuePublish(UploadEntry entry) {
    final catalog = workerCatalog;
    if (catalog == null || !_canPublish(entry) || !_publishing.add(entry.key)) {
      return;
    }
    final round = _publishRound;
    _publishChain = _publishChain.then((_) async {
      final skipped =
          _disposed || round != _publishRound || !_canPublish(entry);
      try {
        if (!skipped) await _publishToWorker(catalog, entry);
      } catch (error, stack) {
        debugPrint('subida: la publicación se interrumpió: $error\n$stack');
      } finally {
        _publishing.remove(entry.key);
        _ensurePolling();
      }
      // Un respiro entre una y otra, para no ocupar el catálogo con una ráfaga.
      if (!skipped) await Future<void>.delayed(const Duration(milliseconds: 100));
    });
    _inBackground(_publishChain);
  }

  /// La canción tal como la espera `/api/buzon/publish`.
  Future<Map<String, Object?>> _catalogSong(
    UploadEntry entry,
    UploadReceipt receipt,
  ) async {
    final folderId = entry.youtubePlaylistId;
    final folderName = entry.youtubePlaylistName;
    return <String, Object?>{
      'sha256': receipt.sha256,
      'title': entry.title,
      'codec': 'opus',
      'source': 'apk-buzon',
      // Las subidas son públicas: sin esto entraban ocultas y no se veían hasta editarlas a mano (2026-11-27).
      'public': true,
      if (entry.artist.isNotEmpty) 'artist': entry.artist,
      if (entry.durationS > 0) 'duration_s': entry.durationS,
      'size_bytes': ?receipt.sizeBytes,
      // Con el nombre, el Worker crea el álbum si todavía no existe (importar una playlist).
      'folder_id': ?folderId,
      if (folderName != null && folderName.isNotEmpty) 'folder_name': folderName,
      // Dónde está el audio. Es lo que da el envío, nunca un id de la app (ADR-0059).
      'upload_id': ?receipt.uploadId,
      'r2_key': ?receipt.r2Key,
      // Si ya está en el catálogo, el servidor la reconoce por su suma: no hace falta decodificarla.
      if (entry.stage != UploadStage.published)
        'fingerprint': ?await _fingerprintOf(entry),
    };
  }

  /// Huella acústica del Opus (ADR-0048). Es opcional: si no se puede calcular, la canción se publica sin ella.
  Future<Map<String, Object?>?> _fingerprintOf(UploadEntry entry) async {
    final path = entry.opusPath;
    if (entry.fingerprintDone || path == null) return entry.fingerprint;
    try {
      entry.fingerprint = await _fingerprinter(path);
    } catch (error, stack) {
      debugPrint('subida: no se pudo calcular la huella acústica: $error\n$stack');
    }
    entry.fingerprintDone = true;
    return entry.fingerprint;
  }

  /// Publica una canción que ya está en el almacén. Si el servidor responde bien, está en la biblioteca y suena
  /// (ADR-0059). Si ahora mismo no se puede, sigue pendiente y se repite sola. Con una que ya se ha dado por publicada (ver
  /// [_canPublish]) solo le da sus datos: conteste lo que conteste, aquí no cambia nada.
  Future<void> _publishToWorker(
    WorkerCatalogClient catalog,
    UploadEntry entry,
  ) async {
    if (entry.stage == UploadStage.saved) {
      entry.stage = UploadStage.publishing;
      _changed();
    }
    try {
      final song = await _catalogSong(entry, entry.receipt!);
      final result = await catalog.buzonPublish(songs: [song]);
      final placement = result.songs.isEmpty ? null : result.songs.first;
      await _markPublished(
        entry,
        id: placement?.id ?? _extractAddedId(result.event),
        // Una canción retirada que vuelve a la biblioteca suena con el audio que ya tenía, no con este.
        sameAudio: placement?.status != 'republished',
      );
    } on BuzonDuplicateException catch (duplicate) {
      // Ya estaba en la biblioteca: no es un fallo.
      await _markPublished(
        entry,
        id: duplicate.existingId,
        sameAudio: duplicate.sameContent,
        alreadyPresent: true,
      );
    } on AudioMissingException catch (error) {
      // El audio ya no está en el almacén: solo se arregla volviendo a enviarlo. Sin esperar, para no parar a las demás.
      _inBackground(_recoverMissingAudio(entry, error.message));
    } on WorkerUnavailableException catch (error) {
      debugPrint('subida: «${entry.title}» queda pendiente de publicar: $error');
      _publishRound += 1;
      // Sin red no es cosa de esta canción: no pierde su sitio.
      if (!error.offline) entry.failedRound = _publishRound;
      return;
    } catch (error) {
      debugPrint('subida: el servidor no aceptó «${entry.title}»: $error');
      if (entry.matchable) {
        _fail(
          entry,
          error is AppException || error is AuthRequiredException
              ? failureReason('$error')
              : 'no se pudo publicar.',
        );
      }
    }
    if (entry.stage == UploadStage.published) entry.receipt = null;
  }

  /// El Worker no encuentra el audio de una subida: se vuelve a enviar una vez sin que nadie tenga que pedirlo.
  Future<void> _recoverMissingAudio(UploadEntry entry, String reason) async {
    if (!entry.matchable) return;
    final shared = uploader;
    final path = entry.opusPath;
    final opus = path == null ? null : File(path);
    if (entry.sentAgain ||
        shared == null ||
        opus == null ||
        !await opus.exists()) {
      _fail(entry, failureReason(reason));
      return;
    }
    entry.sentAgain = true;
    await _sendAgain(shared, entry, opus);
  }

  /// Da por publicada una subida. Lo primero es dejar su audio guardado con el id definitivo ([sameAudio]: la canción
  /// pública es este mismo fichero), para que cuando aparezca en la biblioteca ya suene desde el teléfono. Si ya estaba
  /// resuelta, no hace nada: la respuesta del servidor y el catálogo en tiempo real pueden llegar a la vez.
  Future<void> _markPublished(
    UploadEntry entry, {
    required String? id,
    required bool sameAudio,
    bool alreadyPresent = false,
    bool notify = false,
  }) async {
    bool resolved() =>
        entry.stage == UploadStage.published && entry.publishedId != null;
    if (resolved()) return;
    final path = entry.opusPath;
    if (sameAudio && id != null && path != null) {
      try {
        await keepAudio?.call(id, File(path));
      } catch (error) {
        debugPrint('subida: no se pudo guardar el audio de «${entry.title}»: $error');
      }
      if (resolved()) return;
    }
    entry
      ..stage = UploadStage.published
      ..publishedId = id
      ..alreadyPresent = alreadyPresent
      ..fingerprint = null
      ..error = null;
    if (notify && !_notices.isClosed) {
      _notices.add(
        UploadNotice(
          key: entry.key,
          message: alreadyPresent
              ? '«${entry.title}» ya estaba en la biblioteca.'
              : '«${entry.title}» ya está publicada.',
        ),
      );
    }
    _changed();
    onPublished?.call(entry);
    await _persist();
  }

  /// Ids publicados antes de subir: sirven para saber si una canción reconocida es nueva o ya estaba. Con Worker, los del
  /// catálogo que ya tiene la app; sin él se leen de la web, porque son la única forma de reconocer la canción.
  Future<Set<String>> _fetchBaseline() async {
    final source = published;
    if (source != null && workerCatalog == null) {
      try {
        return (await source.fetch()).map((song) => song.id).toSet();
      } catch (error) {
        debugPrint('subida: no se pudo leer songs.json antes de subir: $error');
      }
    }
    return _knownIds();
  }

  /// Primer plano o segundo plano. Fuera de primer plano no hay temporizador; al volver se comprueba enseguida.
  void setForeground(bool foreground) {
    if (_foreground == foreground) return;
    _foreground = foreground;
    if (foreground && _entries.any(_unsettled)) _inBackground(checkNow());
    _ensurePolling();
  }

  /// Al salir de la app: para la conversión en curso (no sigue en segundo plano) y deja de comprobar.
  Future<void> pause() async {
    _pauses += 1;
    setForeground(false);
    if (_jobs > 0) await uploader?.cancel();
  }

  /// ¿Le falta algo por hacer sin que nadie lo pida?
  bool _unsettled(UploadEntry entry) => entry.matchable || _canPublish(entry);

  void _ensurePolling() {
    if (_disposed) return;
    final needed =
        _foreground &&
        (published != null || workerCatalog != null) &&
        _entries.any(_unsettled);
    if (needed && _timer == null) {
      _timer = _timerFactory(
        kPublishPollInterval,
        () => _inBackground(checkNow()),
      );
    } else if (!needed && _timer != null) {
      _timer!.cancel();
      _timer = null;
    }
  }

  /// Vuelve a publicar lo que quedó pendiente y, sin Worker, mira si ya aparece. A los 10 minutos queda como pendiente de
  /// aparecer; se sigue intentando igual.
  Future<void> checkNow() async {
    if (_checking || !_foreground) return;
    if (!_entries.any(_unsettled)) {
      _ensurePolling();
      return;
    }
    final waiting = _entries.where((e) => e.matchable).toList();
    _checking = true;
    for (final entry in waiting) {
      if (entry.stage == UploadStage.saved) {
        entry.stage = UploadStage.publishing;
      }
    }
    _changed();
    final source = published;
    try {
      if (workerCatalog != null) {
        for (final entry in waiting) {
          if (entry.receipt == null) await _rebuildReceipt(entry);
        }
      }
      // Las que el servidor no ha podido publicar van al final, la última la última: cada vuelta se corta en la primera que
      // falla, y así una que falla siempre no deja sin turno a las demás.
      final pending = _entries.where(_canPublish).toList();
      mergeSort(pending, compare: (a, b) => a.failedRound.compareTo(b.failedRound));
      pending.forEach(_enqueuePublish);
      if (source != null && waiting.any((e) => !_canPublish(e))) {
        final remote = await source.fetch();
        await _matchByContent(remote);
        await _match(remote);
      }
    } catch (error) {
      debugPrint('subida: no se pudo comprobar la publicación: $error');
    } finally {
      _checking = false;
    }
    final now = _clock();
    for (final entry in waiting) {
      final saved = entry.savedAt;
      if (entry.awaitingPublication &&
          (saved == null || now.difference(saved) >= kPublishPollLimit)) {
        entry.stage = UploadStage.slow;
      }
    }
    _changed();
    _ensurePolling();
    await _persist();
  }

  /// Lo que dejó a medias la 1.4.84 o una anterior no guarda dónde quedó, y sin eso no se podía ni publicar ni reintentar. Basta
  /// con el propio fichero: el Worker busca el audio por su contenido y, si no lo tiene, contesta 424 y se vuelve a enviar.
  Future<void> _rebuildReceipt(UploadEntry entry) async {
    final sha = await _contentSha256(entry);
    if (!entry.matchable || entry.receipt != null) return;
    if (sha == null) {
      _fail(entry, 'ya no está su audio en este teléfono.');
      return;
    }
    entry.receipt = UploadReceipt(
      sha256: sha,
      sizeBytes: await File(entry.opusPath!).length(),
    );
  }

  /// Con el catálogo recién recibido (sin peticiones nuevas): reconoce lo que ya se publicó. También lo que quedó con error
  /// (la respuesta se perdió, o lo publicó el servidor por su cuenta) y lo publicado cuyo id aún no se sabe.
  Future<void> reconcile(List<Song> catalog) async {
    if (_entries.isEmpty) return;
    final ids = {for (final song in catalog) song.id};
    void markSeen() {
      for (final entry in _entries) {
        if (ids.contains(entry.publishedId)) entry.seenInCatalog = true;
      }
    }

    markSeen();
    if (!_entries.any(_recognisable)) return;
    final remote = [
      for (final song in catalog)
        PublishedSong(
          song.id,
          song.title,
          artist: song.artist,
          folderId: song.folderId,
          sha256: song.sha256,
        ),
    ];
    await _matchByContent(remote);
    await _match(remote);
    markSeen();
    _changed();
    _ensurePolling();
    _inBackground(_persist());
  }

  /// ¿Hay que buscarla en el catálogo por su contenido?
  static bool _recognisable(UploadEntry entry) =>
      entry.matchable ||
      entry.stage == UploadStage.failed ||
      (entry.stage == UploadStage.published && entry.publishedId == null);

  /// SHA-256 hex (64 caracteres, minúsculas) del fichero Opus de esta subida. Null si no hay Opus
  /// o falla la lectura. Cachea el resultado en la entry para no releer el fichero cada tick.
  Future<String?> _contentSha256(UploadEntry entry) async {
    final cached = entry.contentSha256;
    if (cached != null) return cached;
    final path = entry.opusPath;
    if (path == null) return null;
    try {
      final digest = await sha256.bind(File(path).openRead()).first;
      return entry.contentSha256 = digest.toString().toLowerCase();
    } catch (error) {
      debugPrint('subida: no se pudo calcular el sha256 del Opus: $error');
      return null;
    }
  }

  /// Reconoce por contenido lo que el buzón ya tenía (duplicadas) y lo que llegó aunque la respuesta se perdiera
  /// (con error). Es una correspondencia exacta, a diferencia del título.
  Future<void> _matchByContent(List<PublishedSong> remote) async {
    // Las canciones anteriores a ADR-0052 no llevan sha256: para esas vale `_match`, por título.
    final bySha = <String, PublishedSong>{
      for (final song in remote)
        if (song.sha256.isNotEmpty) song.sha256: song,
    };
    if (bySha.isEmpty) return;
    for (final entry in List.of(_entries)) {
      if (!_recognisable(entry)) continue;
      final sha = await _contentSha256(entry);
      final song = sha == null ? null : bySha[sha];
      if (song == null) continue;
      await _markPublished(
        entry,
        id: song.id,
        sameAudio: true,
        // Sin saber qué había antes de subirla, «ya está publicada» es lo que seguro que es verdad.
        alreadyPresent:
            entry.alreadyPresent || (entry.baseline?.contains(song.id) ?? false),
        notify: true,
      );
      _enqueuePublish(entry);
    }
  }

  /// Al abrir la app, sin Worker: una subida con error cuyo Opus ya está publicado se da por resuelta. Con Worker lo hace
  /// [reconcile] con el catálogo que se carga al abrir.
  Future<void> _resolveFailed() async {
    final source = published;
    if (source == null ||
        workerCatalog != null ||
        !_entries.any((e) => e.stage == UploadStage.failed)) {
      return;
    }
    try {
      await _matchByContent(await source.fetch());
      _changed();
      await _persist();
    } catch (error) {
      debugPrint('subida: no se pudo resolver lo fallido: $error');
    }
  }

  /// Reconoce por título lo que no se puede publicar desde aquí: la canción nueva es la que no estaba antes de subir. Lo
  /// que sí se puede publicar no se compara por título: el Worker dice cuál es.
  Future<void> _match(List<PublishedSong> remote) async {
    final claimed = {
      for (final entry in _entries)
        if (entry.publishedId != null) entry.publishedId!,
    };
    for (final entry in List.of(_entries)) {
      final baseline = entry.baseline;
      if (!entry.matchable || baseline == null || _canPublish(entry)) continue;
      final wanted = foldTitle(entry.title);
      PublishedSong? found;
      for (final song in remote) {
        if (baseline.contains(song.id) || claimed.contains(song.id)) continue;
        if (foldTitle(song.title) != wanted) continue;
        found = song;
        break;
      }
      final known = found == null;
      found ??= _existingPlaylistSong(entry, remote, claimed);
      if (found == null) continue;
      claimed.add(found.id);
      await _markPublished(
        entry,
        id: found.id,
        // Coincide el título, no el fichero: puede ser otra conversión.
        sameAudio: false,
        alreadyPresent: known,
        notify: true,
      );
    }
  }

  /// Pista ya publicada de la misma playlist (el buzón deduplica por contenido y devuelve el id existente).
  /// Solo vale si coinciden álbum, título y artista.
  PublishedSong? _existingPlaylistSong(
    UploadEntry entry,
    List<PublishedSong> remote,
    Set<String> claimed,
  ) {
    final playlistId = entry.youtubePlaylistId;
    if (playlistId == null || entry.artist.isEmpty) return null;
    final folderId = youtubeFolderId(playlistId);
    final title = foldTitle(entry.title);
    final artist = foldTitle(entry.artist);
    for (final song in remote) {
      if (claimed.contains(song.id) || song.folderId != folderId) continue;
      if (foldTitle(song.title) == title && foldTitle(song.artist) == artist) {
        return song;
      }
    }
    return null;
  }

  /// Borra la copia Opus de una canción ya publicada (cuando no suena ni está en la cola).
  Future<void> discardAudio(String key) async {
    final entry = entryOrNull(key);
    final path = entry?.opusPath;
    if (entry == null || path == null) return;
    entry.opusPath = null;
    _changed();
    try {
      final file = File(path);
      if (await file.exists()) await file.delete();
    } catch (error) {
      debugPrint('subida: no se pudo borrar la copia local: $error');
    }
  }

  /// Olvida entradas publicadas cuyo publishedId ya no está en el catálogo (otra sesión/web la eliminó). Idempotente:
  /// si `validIds` está vacío no hace nada (evita vaciar la lista por un bootstrap sin catálogo). Devuelve cuántas.
  int forgetPublishedNotIn(Set<String> validIds) {
    if (validIds.isEmpty) return 0;
    final before = _entries.length;
    _entries.removeWhere((e) =>
      e.publishedId != null && !validIds.contains(e.publishedId));
    final purged = before - _entries.length;
    if (purged == 0) return 0;
    final keys = {for (final entry in _entries) entry.key};
    final groupsInUse = {for (final entry in _entries) ?entry.groupKey};
    _groups.removeWhere((key, group) => !groupsInUse.contains(key) && group.songs > 0);
    _layout.removeWhere((key) => !keys.contains(key) && !_groups.containsKey(key));
    _changed();
    _inBackground(_persist());
    return purged;
  }

  /// Lo publicado se quita solo de la lista [kPublishedLinger] después de acabar con la última: si se queda hasta cerrar la app,
  /// parece que falta algo. Mientras quede alguna en marcha siguen todas, para que el resumen cuadre («2 de 3 publicadas»), y lo
  /// que ha fallado se queda, con «Reintentar».
  void _ensureTidy() {
    final needed =
        !_disposed && !busy && _entries.any(_removable) && !_entries.any(_unsettled);
    if (needed) {
      _tidyTimer ??= _timerFactory(kPublishedLinger, clearPublished);
    } else {
      _tidyTimer?.cancel();
      _tidyTimer = null;
    }
  }

  /// Publicada y sin su copia local: ya está en el catálogo y no suena desde aquí.
  static bool _removable(UploadEntry entry) =>
      entry.stage == UploadStage.published && entry.opusPath == null;

  /// Quita de la lista las ya publicadas cuya copia local ya se borró.
  void clearPublished() {
    _entries.removeWhere(_removable);
    final keys = {for (final entry in _entries) entry.key};
    final groupsInUse = {for (final entry in _entries) ?entry.groupKey};
    // Un ZIP se quita cuando ya no le queda ninguna canción (los que no se pudieron abrir se quedan).
    _groups.removeWhere(
      (key, group) => !groupsInUse.contains(key) && group.songs > 0,
    );
    _layout.removeWhere(
      (key) => !keys.contains(key) && !_groups.containsKey(key),
    );
    _changed();
  }

  /// Recupera lo que quedó por publicar (y los errores con su Opus) y borra las copias huérfanas.
  Future<void> restore() async {
    final saveTo = store;
    if (saveTo == null || _restored) return;
    _restored = true;
    try {
      final saved = await saveTo.read();
      final known = {for (final entry in _entries) entry.key};
      final restored = <UploadEntry>[];
      // Lo que lleva más de 20 minutos sin publicarse vuelve como pendiente de aparecer, no como «Publicándose…»
      // (2026-12-22: al reabrir la app se veía una lista eterna de canciones de días atrás). Si se puede publicar desde
      // aquí, se publica igual, tenga el tiempo que tenga.
      final now = _clock();
      final staleThreshold = kPublishPollLimit * 2;
      for (final entry in saved) {
        if (known.contains(entry.key)) continue;
        if (!await File(entry.opusPath!).exists()) continue;
        if (entry.stage.index < UploadStage.saved.index) {
          entry
            ..stage = UploadStage.failed
            ..error = 'la subida se paró al cerrar la app.';
        }
        if (entry.stage == UploadStage.saved || entry.stage == UploadStage.publishing) {
          final age = entry.savedAt == null ? Duration.zero : now.difference(entry.savedAt!);
          if (age > staleThreshold) {
            entry.stage = UploadStage.slow;
          } else if (entry.stage == UploadStage.saved) {
            entry.stage = UploadStage.publishing;
          }
        }
        restored.add(entry);
      }
      _entries.insertAll(0, restored);
      final layout = <String>[];
      final counts = <String, int>{};
      for (final entry in restored) {
        final group = entry.groupKey;
        if (group == null) {
          layout.add(entry.key);
          continue;
        }
        if (_groups.containsKey(group)) continue;
        if (!counts.containsKey(group)) layout.add(group);
        counts[group] = (counts[group] ?? 0) + 1;
      }
      for (final entry in restored) {
        final group = entry.groupKey;
        if (group == null || _groups.containsKey(group)) continue;
        _groups[group] = UploadGroup(
          key: group,
          name: entry.groupName!,
          songs: counts[group]!,
        );
      }
      _layout.insertAll(0, layout);
      await saveTo.deleteOrphans({
        for (final entry in _entries)
          if (entry.opusPath != null ||
              entry.stage.index < UploadStage.saved.index)
            entry.key,
      });
    } catch (error) {
      debugPrint('subida: no se pudieron recuperar las subidas: $error');
    }
    _changed();
    if (_foreground &&
        _entries.any(
          (e) => e.awaitingPublication || (workerCatalog != null && e.matchable),
        )) {
      _inBackground(checkNow());
    }
    _inBackground(_resolveFailed());
    _ensurePolling();
  }

  /// Guarda lo que tiene copia Opus y no está publicado.
  Future<void> _persist() async {
    final saveTo = store;
    if (saveTo == null) return;
    try {
      await saveTo.write([
        for (final entry in _entries)
          if (entry.opusPath != null && entry.stage != UploadStage.published)
            entry,
      ]);
    } catch (error) {
      debugPrint('subida: no se pudo guardar el estado: $error');
    }
  }

  void _changed() {
    if (_disposed) return;
    _ensureTidy();
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _timer?.cancel();
    _timer = null;
    _tidyTimer?.cancel();
    _tidyTimer = null;
    _notices.close();
    super.dispose();
  }
}

/// Motivo de un fallo sin «pendiente:» ni la coletilla «Vuelve a subirlo».
String failureReason(String message) {
  var text = message.trim();
  if (text.startsWith('pendiente: ')) text = text.substring(11);
  final cut = text.indexOf(' Vuelve a subirlo');
  if (cut > 0) text = text.substring(0, cut);
  return text;
}
