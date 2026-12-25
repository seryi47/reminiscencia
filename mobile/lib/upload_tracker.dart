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
import 'library_store.dart';
import 'local_audio.dart';
import 'shared_upload.dart';
import 'song.dart';
import 'upload_fingerprint.dart';
import 'worker_catalog_client.dart';
import 'zip_audio.dart';

/// Seguimiento de cada canción subida para todos, de principio a fin: conversión, subida por trozos
/// o por URL firmada (ADR-0052 ampliado 2026-11-26) al bucket privado de R2, y publicación en el
/// catálogo del Worker vía `/api/buzon/publish`. Ya no pasa por GitHub (biblioteca.yml/buzon.yml
/// quedaron retirados por ADR-0052); «data/songs.json» y «data/catalog.json» son solo fallback
/// offline que regenera un cron desde el R2.
///
/// En cuanto termina la conversión, la canción aparece en la biblioteca con «Publicándose…» y suena desde su
/// copia Opus local. Batería: la publicación se comprueba cada 20 s, como mucho 10 minutos y SOLO con la app
/// en primer plano. Fuera de eso no hay temporizadores ni peticiones. Lo que queda por publicar se guarda
/// (con su Opus) y se sigue comprobando al volver.

/// Cada cuánto se mira si ya está publicada. 60 s en vez de los 20 s originales (ADR-0036
/// ampliado 2026-12-20): el flujo nuevo ADR-0052 publica por `POST /api/buzon/publish`
/// SINCRÓNICAMENTE tras subir cada canción — la publicación ya sale confirmada, así que este
/// polling es una red de seguridad para configuraciones sin Worker. Con la red arriba casi
/// nadie lo ve; antes eran 30 chequeos en 10 min, ahora 10. Reduce CPU/batería 3× en la cola.
const Duration kPublishPollInterval = Duration(seconds: 60);

/// Tras este tiempo desde que se guarda en R2, la canción pasa a «pendiente de aparecer».
/// Sigue comprobándose con la app en primer plano hasta reconocerla.
const Duration kPublishPollLimit = Duration(minutes: 10);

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

  /// SHA-256 hex del audio publicado, o vacío si el catálogo no lo expone (canciones antiguas de
  /// Internet Archive). Lo usa `_matchByContent` para reconocer una subida local como ya publicada
  /// comparando sha256 directo. Antes se derivaba un id (`S` + sha[:16]) que NUNCA coincidía con el
  /// id aleatorio que `nextId('S')` genera en el Worker (bug del fantasma «Publicándose…», 2026-12-25).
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

/// Primer `id` de `event.added` tal como lo devuelve `/api/buzon/publish` (ADR-0052). Null si el
/// payload no lo trae con la forma esperada. 1.4.84 (2026-12-25).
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
  });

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

  /// Id de la canción publicada.
  String? publishedId;

  /// La canción ya estaba publicada (el buzón la deduplicó) y se reconoció por álbum, título y artista.
  bool alreadyPresent = false;

  /// SHA-256 hex (64 caracteres, minúsculas) del fichero Opus de esta subida. Se calcula la primera
  /// vez que haga falta reconocer la canción por contenido y se cachea. 1.4.84 (2026-12-25): antes
  /// se guardaba un id derivado (`S` + sha[:16]) para intentar matchearlo con el id del catálogo,
  /// pero `nextId('S')` del Worker es aleatorio; el nuevo matcher compara el sha256 crudo con el
  /// campo `sha256` que el catálogo expone por canción.
  String? contentSha256;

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
    ApiRoutes? routes,
    this.workerCatalog,
    OpusFingerprinter? fingerprinter,
  }) : _routes = routes ?? apiRoutes,
       _clock = clock ?? DateTime.now,
       _timerFactory = timer ?? _periodic,
       _random = random ?? Random.secure(),
       _knownIds = knownIds ?? (() => <String>{}),
       _fingerprinter = fingerprinter ?? computeOpusFingerprint;

  /// Cliente del catálogo en el Worker (ADR-0052). Si está, la publicación del buzón es síncrona (POST
  /// /api/buzon/publish tras subir cada canción). Si es null, se cae al flujo antiguo (polling del catálogo
  /// hasta que buzon.yml lo publique).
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

  /// ADR-0052 cierre de causa raíz (2026-11-27): cola FIFO de publicaciones al catálogo. Solo 1 POST
  /// /api/buzon/publish en vuelo a la vez para evitar que la ráfaga choque con 412 por if_match stale.
  Future<void> _publishChain = Future<void>.value();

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

  /// Canciones provisionales: lo convertido que aún no está publicado.
  List<Song> provisionalSongs({Set<String> catalogIds = const {}}) => [
    for (final entry in _entries)
      if (!(entry.stage == UploadStage.published &&
          catalogIds.contains(entry.publishedId)))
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
      // «En espera» al momento; el envío, cuando le toque (puede haber otra tanda subiéndose; ADR-0033).
      entry
        ..stage = UploadStage.queued
        ..error = null
        ..part = 0
        ..parts = 0;
      _changed();
      await _serial([entry], () => _resend(shared, entry, opus), () {});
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
    if (item.outcome == UploadOutcome.uploaded) {
      entry
        ..stage = UploadStage.saved
        ..error = null
        ..savedAt = _clock();
      _changed();
      // Si hay Worker catalog y la canción trae metadatos: publicación síncrona (ADR-0052). Si no,
      // se cae al polling del catálogo antiguo (compat con configuraciones sin Worker).
      final catalog = workerCatalog;
      if (catalog != null && item.sha256 != null) {
        // Serializar la publicación: solo 1 POST /api/buzon/publish en vuelo. Entre publicaciones
        // hay un pequeño respiro (100 ms) para no saturar al Worker con ráfagas.
        _publishChain = _publishChain.then((_) async {
          await _publishToWorker(catalog, entry, item);
          await Future<void>.delayed(const Duration(milliseconds: 100));
        });
        _inBackground(_publishChain);
      } else {
        _inBackground(
          baseline.then((ids) {
            entry.baseline = ids;
            _ensurePolling();
            return _persist();
          }),
        );
        _ensurePolling();
      }
      return;
    }
    entry
      ..stage = UploadStage.failed
      ..error = failureReason(item.message);
    _changed();
    _inBackground(_persist());
  }

  /// Publica una canción recién subida a R2 contra el Worker (ADR-0052). 200 → `published` al instante;
  /// 409 → duplicada; otro error → se cae al polling como red de seguridad.
  Future<void> _publishToWorker(
    WorkerCatalogClient catalog,
    UploadEntry entry,
    UploadItemResult item,
  ) async {
    try {
      final latest = await catalog.getLatest();
      final version = latest?.version ?? 0;
      // Huella acústica (ADR-0048 Fase B, 2026-12-23). Opcional: si falla, se publica sin ella y el
      // filtro queda inerte para esta canción, pero NUNCA bloquea la publicación.
      Map<String, Object?>? fp;
      final opusPath = entry.opusPath;
      if (opusPath != null) {
        try {
          fp = await _fingerprinter(opusPath);
        } catch (error, stack) {
          debugPrint('buzón: no se pudo calcular la huella acústica: $error\n$stack');
          fp = null;
        }
      }
      final song = <String, Object?>{
        'sha256': item.sha256,
        'title': item.title,
        'codec': 'opus',
        'source': 'apk-buzon',
        // ADR-0052: las subidas por el buzón son públicas por defecto. Sin esta línea entraban como public:false
        // y no aparecían en la biblioteca hasta editarlas a mano (2026-11-27).
        'public': true,
        if (item.artist != null && item.artist!.isNotEmpty) 'artist': item.artist,
        if (item.durationS != null) 'duration_s': item.durationS,
        if (item.sizeBytes != null) 'size_bytes': item.sizeBytes,
        if (item.albumId != null) 'folder_id': item.albumId,
        // 2026-12-14: paridad con la web (app.js:1479). Si el Worker auto-crea la carpeta a partir del
        // folder_id del payload (import de playlist YouTube/Spotify sin create_folder previo), usará
        // este campo como nombre; sin él la carpeta queda con el id crudo (PL... o similar).
        if (item.albumName != null && item.albumName!.isNotEmpty) 'folder_name': item.albumName,
        // ADR-0052 fix 2026-12-25 p.m.: el id bajo el que el audio quedó en el bucket privado
        // (`entrada/<upload_id>/`). Con él, el Worker hace el move privado→público en O(1) sin escanear el
        // bucket entero (el barrido por sha256 reventaba por CPU timeout cuando había 30+ huérfanas y hacía
        // que las canciones subidas desde la APK quedaran publicadas pero con /audio/<id>.opus en 404).
        // r2_key = key completa (entrada/<uploadId>/<filename>). El Worker la usa con `get` directo
        // (R2 strongly-consistent), evitando `list` que es eventually consistent y puede fallar
        // justo tras el PUT presigned.
        if (item.uploadId != null && item.uploadId!.isNotEmpty) 'upload_id': item.uploadId,
        if (item.r2Key != null && item.r2Key!.isNotEmpty) 'r2_key': item.r2Key,
        'fingerprint': ?fp,
      };
      final result = await catalog.buzonPublish(songs: [song], ifMatch: version);
      entry.stage = UploadStage.published;
      // 1.4.84 (2026-12-25): capturamos el id real que el Worker devuelve en `event.added[0].id`.
      // Sin esto, `entry.publishedId` quedaba null y `provisionalSongs` (upload_tracker.dart:717)
      // no podía filtrar la entrada contra el catálogo (`catalogIds.contains(null) == false`),
      // así que la fila «Publicada» o «Publicándose…» se quedaba hasta reabrir la app. Ahora
      // desaparece al instante tras el long-poll que trae la canción al catálogo local.
      final addedId = _extractAddedId(result.event);
      if (addedId != null) entry.publishedId = addedId;
      _changed();
      onPublished?.call(entry);
      await _persist();
    } on BuzonDuplicateException catch (_) {
      // 2026-12-14: antes se marcaba como failed, pero un sha256 duplicado significa que la canción YA está en
      // el catálogo (no es un fallo). Alinear con el web (app.js:1486) y marcar como published. El audio local
      // se limpia igual porque la canción pública ya existe.
      // 1.4.84: el publishedId se resolverá en el siguiente tick de `_matchByContent` por sha256.
      entry.stage = UploadStage.published;
      _changed();
      onPublished?.call(entry);
      await _persist();
    } catch (error) {
      // 2026-12-14: antes caía silenciosamente al polling. Resultado: entradas R2 huérfanas sin publicar al
      // catálogo (caso del import de playlist YouTube que creó 191 entradas sin publicar hoy). Ahora
      // marcamos la entry como failed con error real para que el user pueda pulsar "Reintentar" desde la UI,
      // que vuelve a llamar al publish (tras arreglar el server-side del folder auto-create, los reintentos
      // ahora sí pasan).
      debugPrint('buzón: publicación por Worker falló: $error');
      entry
        ..stage = UploadStage.failed
        ..error = failureReason(error.toString());
      _changed();
      await _persist();
    }
  }

  /// Ids publicados antes de subir. Si la web no responde, los del catálogo que ya conoce la app.
  Future<Set<String>> _fetchBaseline() async {
    final source = published;
    if (source != null) {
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
    if (foreground && _entries.any((e) => e.matchable)) {
      _inBackground(checkNow());
    }
    _ensurePolling();
  }

  /// Al salir de la app: para la conversión en curso (no sigue en segundo plano) y deja de comprobar.
  Future<void> pause() async {
    _pauses += 1;
    setForeground(false);
    if (_jobs > 0) await uploader?.cancel();
  }

  void _ensurePolling() {
    if (_disposed) return;
    final needed =
        _foreground && published != null && _entries.any((e) => e.matchable);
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

  /// Mira una vez si ya están publicadas. Lo que pase de 10 minutos queda pendiente de aparecer y se sigue comprobando.
  Future<void> checkNow() async {
    final source = published;
    if (source == null || _checking || !_foreground) return;
    final waiting = _entries.where((e) => e.matchable).toList();
    if (waiting.isEmpty) {
      _ensurePolling();
      return;
    }
    _checking = true;
    for (final entry in waiting) {
      if (entry.stage == UploadStage.saved) {
        entry.stage = UploadStage.publishing;
      }
    }
    _changed();
    try {
      final remote = await source.fetch();
      await _matchByContent(remote);
      _match(remote);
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

  /// Con la biblioteca recién sincronizada (sin peticiones nuevas): reconoce lo que ya se publicó.
  //
  // 2026-12-25 (1.4.84): `_matchByContent` compara el sha256 del fichero Opus local con el campo
  // `sha256` que cada canción del catálogo expone. Antes derivaba un id (`S` + sha[:16]) y buscaba
  // por él, pero `nextId('S')` del Worker es aleatorio — jamás coincidía — y la fila «Publicándose…»
  // se quedaba eterna hasta que el usuario cerraba y volvía a abrir la app. Ahora se resuelve en el
  // siguiente tick del long-poll.
  Future<void> reconcile(List<Song> catalog) async {
    if (!_entries.any((e) => e.matchable)) return;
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
    _match(remote);
    _changed();
    _ensurePolling();
    _inBackground(_persist());
  }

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
    // Indexamos por sha256 crudo (64 hex). Las canciones antiguas de Internet Archive no traen sha256
    // y se saltan en el match por contenido — para esas vale `_match` por título.
    final bySha = <String, PublishedSong>{
      for (final song in remote)
        if (song.sha256.isNotEmpty) song.sha256: song,
    };
    for (final entry in List.of(_entries)) {
      if (!entry.matchable && entry.stage != UploadStage.failed) continue;
      final sha = await _contentSha256(entry);
      final song = sha == null ? null : bySha[sha];
      if (song == null) continue;
      entry
        ..stage = UploadStage.published
        ..publishedId = song.id
        ..alreadyPresent = entry.baseline?.contains(song.id) ?? true
        ..error = null;
      if (!_notices.isClosed) {
        _notices.add(
          UploadNotice(
            key: entry.key,
            message: entry.alreadyPresent
                ? '«${entry.title}» ya estaba en la biblioteca.'
                : '«${entry.title}» ya está publicada.',
          ),
        );
      }
      onPublished?.call(entry);
    }
  }

  /// Al abrir la app: una subida con error cuyo Opus ya está publicado se da por resuelta.
  Future<void> _resolveFailed() async {
    final source = published;
    if (source == null || !_entries.any((e) => e.stage == UploadStage.failed)) {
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

  void _match(List<PublishedSong> remote) {
    final claimed = {
      for (final entry in _entries)
        if (entry.publishedId != null) entry.publishedId!,
    };
    for (final entry in _entries) {
      final baseline = entry.baseline;
      if (!entry.matchable || baseline == null) continue;
      final wanted = foldTitle(entry.title);
      for (final song in remote) {
        if (baseline.contains(song.id) || claimed.contains(song.id)) continue;
        if (foldTitle(song.title) != wanted) continue;
        claimed.add(song.id);
        entry
          ..stage = UploadStage.published
          ..publishedId = song.id;
        if (!_notices.isClosed) {
          _notices.add(
            UploadNotice(
              key: entry.key,
              message: '«${entry.title}» ya está publicada.',
            ),
          );
        }
        onPublished?.call(entry);
        break;
      }
      if (entry.stage == UploadStage.published) continue;
      final duplicate = _existingPlaylistSong(entry, remote, claimed);
      if (duplicate == null) continue;
      claimed.add(duplicate.id);
      entry
        ..stage = UploadStage.published
        ..publishedId = duplicate.id
        ..alreadyPresent = true;
      if (!_notices.isClosed) {
        _notices.add(
          UploadNotice(
            key: entry.key,
            message: '«${entry.title}» ya estaba en la biblioteca.',
          ),
        );
      }
      onPublished?.call(entry);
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

  /// Quita de la lista las ya publicadas cuya copia local ya se borró.
  void clearPublished() {
    _entries.removeWhere(
      (e) => e.stage == UploadStage.published && e.opusPath == null,
    );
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
      // 2026-12-22: entries publishing/saved cuya edad supere el doble de `kPublishPollLimit` (20
      // min) ya no se van a publicar — la ventana de polling en primer plano acabó hace rato y el
      // Worker ya habría escrito en el catálogo si el upload hubiera funcionado. Antes el user
      // veía una lista eterna de "Publicándose…" al reabrir la app, con canciones de días atrás
      // que nunca completaron (probablemente por un error server-side transitorio). Ahora, si la
      // entry es vieja, se marca `slow` para poder descartarla sin dejar polling activo.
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
          // Si la entry es muy vieja → no se va a publicar ya; márcala slow (ya existe el estado).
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
    if (_foreground && _entries.any((e) => e.awaitingPublication)) {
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
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _timer?.cancel();
    _timer = null;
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
