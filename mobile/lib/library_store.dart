import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'api_config.dart';
import 'auth_store.dart';
import 'cover_index.dart';
import 'local_audio.dart';
import 'offline_downloads.dart';
import 'opus_file.dart';
import 'shared_http.dart';
import 'song.dart';
import 'worker_catalog_client.dart';

/// Clave de SharedPreferences donde se guarda el ETag del catálogo entre arranques (ADR-0052).
const String kCatalogEtagPreferenceKey = 'reminiscencia.catalog.etag';

/// Origen de la biblioteca. La web es la fuente (desde ADR-0034, en Cloudflare: el mismo Worker sirve la web y el API);
/// la app guarda copias para usarla sin conexión.
const String kLibraryBase = 'https://reminiscencia.cometia.es/';

/// Bucket público de R2 por r2.dev (ADR-0020): las portadas y, desde ADR-0031, el primer respaldo del audio. El audio
/// se pide antes al Worker (`ApiRoutes.audioBase`, derivado de kWorkerApiBase en lib/api_config.dart) y, si también
/// falla r2.dev, a la web (kLibraryBase), donde también lo sirve el Worker.
const String kR2AudioBase =
    'https://pub-8a005187082e401abad47cdee4ec88ab.r2.dev/';

class LibraryData {
  const LibraryData({
    required this.songs,
    required this.folders,
    required this.fromNetwork,
    this.version = 0,
  });

  final List<Song> songs;
  final List<Folder> folders;
  final bool fromNetwork;

  /// Versión del catálogo del Worker cuando se leyó (ADR-0052). 0 si viene del flujo antiguo
  /// (`data/songs.json` + `data/folders.json`) o de la copia guardada antes de la migración.
  final int version;
}

/// Acceso a la biblioteca. La implementación real usa la web y la copia local; en pruebas se usa una falsa.
abstract interface class LibrarySource {
  /// Lee la biblioteca. Si no hay red, usa la copia guardada; si tampoco hay copia, lanza excepción.
  Future<LibraryData> load();

  /// Descarga las canciones que falten para escucharlas sin conexión. Devuelve cuántas se han descargado.
  /// [onProgress] recibe (hechas + fallidas, que faltaban); [onDetail], el progreso de todas las canciones con los
  /// bytes («Guardando 3 de 8 · 2,4 MB», ADR-0033). Con [cancel] se puede cortar: lo ya guardado se queda.
  Future<int> downloadAll(
    List<Song> songs,
    void Function(int done, int total) onProgress, {
    void Function(OfflineProgress progress)? onDetail,
    OfflineCancel? cancel,
  });

  /// Ids de las canciones cuyo audio está guardado en la copia de la web (nunca las locales).
  Future<Set<String>> cachedAudioIds();

  /// Borra el audio guardado de una canción de la web. No toca la lista ni las canciones locales.
  Future<void> deleteCachedAudio(String id);

  /// Guarda una copia de [audio] como audio de la canción de la web [id], igual que si se hubiera descargado (ADR-0059): lo
  /// que se sube desde este teléfono suena sin pedir nada a la red. [audio] no se toca. Si ya estaba guardado, no hace nada.
  Future<void> keepAudio(String id, File audio);

  /// Ids de las canciones que fallaron en la última ronda de descarga offline y que, de momento, [downloadAll] salta
  /// para no hacer bucle (ADR 2026-12-22). Mapa id → última razón conocida; se consulta para enseñar al usuario qué
  /// canciones no se bajaron. Las claves no son pistas de qué canción es en sí, solo su id en el catálogo.
  Future<Map<String, String>> failedDownloadIds();

  /// Olvida el cooldown de las descargas fallidas: la próxima [downloadAll] las volverá a intentar. Se llama cuando
  /// el usuario pulsa «reintentar descargas fallidas» o cambia algo que invalida el cooldown (nuevo catálogo, etc.).
  Future<void> clearFailedDownloads();
}

class LibraryStore implements LibrarySource {
  LibraryStore({
    Future<Directory> Function()? root,
    http.Client? client,
    ApiRoutes? routes,
    this.concurrency = kOfflineConcurrency,
    WorkerCatalogClient? catalogClient,
    Future<SharedPreferences> Function()? prefs,
    AuthStore? authStore,
  }) : _resolveRoot = root ?? _documentsRoot,
       _client = client ?? sharedHttpClient,
       // ignore: prefer_initializing_formals
       _routes = routes,
       _authStore = authStore ?? SharedPreferencesAuthStore(prefs),
       _prefsLoader = prefs ?? SharedPreferences.getInstance,
       // ignore: prefer_initializing_formals
       _catalogClient = catalogClient;

  /// Canciones que se descargan a la vez (ADR-0033).
  final int concurrency;

  /// Un «.part» que no se toca desde antes de este momento es de una sesión anterior y sobra; uno posterior puede estar
  /// escribiéndose. Con margen, porque la fecha de un fichero solo tiene precisión de segundos.
  final DateTime _leftoverBefore = DateTime.now().subtract(
    const Duration(seconds: 2),
  );

  /// Número de cada descarga en curso, para el nombre de su «.part».
  static int _partSeq = 0;

  final Future<Directory> Function() _resolveRoot;
  final http.Client _client;
  final ApiRoutes? _routes;
  final Future<SharedPreferences> Function() _prefsLoader;
  final AuthStore _authStore;
  WorkerCatalogClient? _catalogClient;
  Directory? _root;

  /// Cliente del Worker para el catálogo (ADR-0052). Se crea perezoso para que las pruebas
  /// que no lo inyectan no fallen por no tener SharedPreferences cargado.
  WorkerCatalogClient get _catalog => _catalogClient ??= WorkerCatalogClient(
    auth: _authStore,
    client: _client,
    routes: _routes,
  );

  /// Rutas del API y del audio: las inyectadas o las comunes (que las pruebas cambian por unas sin Worker).
  ApiRoutes get _api => _routes ?? apiRoutes;

  static Future<Directory> _documentsRoot() async {
    final docs = await getApplicationDocumentsDirectory();
    return Directory('${docs.path}/biblioteca');
  }

  Future<Directory> _dir() async {
    if (_root != null) return _root!;
    final root = await _resolveRoot();
    await root.create(recursive: true);
    _root = root;
    return root;
  }

  /// Lee la biblioteca. Desde ADR-0052 el camino principal es `/api/catalogo/latest` del Worker (fuente de
  /// verdad en R2, con ETag persistido entre arranques para ahorrar tráfico con `If-None-Match → 304`). Si el
  /// Worker no responde o aún no está migrado (503), cae al flujo antiguo (`data/songs.json` + `data/folders.json`
  /// + índice de portadas de R2) para seguir funcionando. La copia local solo se reemplaza cuando la respuesta
  /// es válida.
  @override
  Future<LibraryData> load() async {
    final dir = await _dir();
    // Camino nuevo (Worker/R2): si funciona, devolvemos su resultado y actualizamos la copia local.
    try {
      final fromWorker = await _loadFromWorker(dir);
      if (fromWorker != null) return fromWorker;
    } catch (error) {
      debugPrint('catalogo: Worker falló, pruebo copia local antes del flujo antiguo: $error');
    }
    // Fix 2026-12-25: si existe un catalog.json local del último Worker exitoso, úsalo ANTES de ir al fallback
    // `data/*.json`. Antes, un fallo transitorio del Worker (timeout, 5xx, SSL hiccup) hacía que la APK bajara
    // los JSON estáticos de la web (que dependen del bot sync-data y pueden ir detrás) y los persistiera como
    // "últimos buenos", sustituyendo datos frescos por stale. Ahora el catálogo bueno más reciente del Worker
    // tiene prioridad; `data/*.json` queda como respaldo solo para primera instalación sin catalog.json local.
    final catalogFile = File('${dir.path}/catalog.json');
    if (await catalogFile.exists()) {
      try {
        return _parseCatalog(await catalogFile.readAsString(), fromNetwork: false);
      } catch (error) {
        debugPrint('catalogo: copia local corrupta, voy al flujo antiguo: $error');
      }
    }
    // Fallback: el flujo antiguo con songs.json + folders.json + portadas.
    final songsFile = File('${dir.path}/songs.json');
    final foldersFile = File('${dir.path}/folders.json');
    final indexFile = File('${dir.path}/portadas.json');
    Future<String?> savedIndex() async =>
        await indexFile.exists() ? await indexFile.readAsString() : null;
    try {
      final songsBody = await _get('data/songs.json');
      final foldersBody = await _get('data/folders.json');
      String? indexBody;
      var indexFresh = false;
      try {
        indexBody = await fetchCoverIndexBody(
          _client,
          bucketBase: kR2AudioBase,
          routes: _routes,
        );
        indexFresh = indexBody != null;
      } catch (error) {
        debugPrint('portadas: índice no disponible, uso el guardado: $error');
        indexBody = await savedIndex();
      }
      final data = _parse(songsBody, foldersBody, indexBody, fromNetwork: true);
      // ADR-0053: invalidar también el audio cacheado en el flujo antiguo (songs.json) si cambió `audio`
      // de alguna canción (p. ej. tras un recorte). Mismo criterio que en el flujo Worker/R2.
      await _invalidateStaleAudioFromSongs(dir, songsFile, songsBody);
      await songsFile.writeAsString(songsBody, flush: true);
      await foldersFile.writeAsString(foldersBody, flush: true);
      if (indexFresh) await indexFile.writeAsString(indexBody!, flush: true);
      return data;
    } catch (error) {
      debugPrint('biblioteca: descarga fallida, uso la copia guardada: $error');
      if (!await songsFile.exists()) rethrow;
      final foldersBody = await foldersFile.exists()
          ? await foldersFile.readAsString()
          : '[]';
      return _parse(
        await songsFile.readAsString(),
        foldersBody,
        await savedIndex(),
        fromNetwork: false,
      );
    }
  }

  /// Lee el catálogo del Worker (ADR-0052): manda `If-None-Match` con el ETag persistido y, si el servidor
  /// devuelve 304, reusa la copia local sin bajar nada; si devuelve 200 guarda la copia y el ETag nuevos. Null
  /// cuando no hay copia local y el servidor dice 304 (no debería pasar; el caller cae al flujo antiguo).
  ///
  /// Fix 2026-12-25: cuando el 304 llega con un ETag persistido cuya versión NO coincide con la versión del
  /// catalog.json local (p. ej. tras una escritura parcial, un crash entre `writeAsString` y `setString`, o un
  /// catálogo editado desde otro origen que dejó el local obsoleto), limpiamos el ETag y repetimos sin
  /// `If-None-Match` para forzar un 200 real. Sin este fix, el loop quedaba encallado en 304 → local stale →
  /// próxima lectura 304 → stale otra vez.
  Future<LibraryData?> _loadFromWorker(Directory dir) async {
    final catalogFile = File('${dir.path}/catalog.json');
    final prefs = await _prefsLoader();
    final storedEtag = prefs.getString(kCatalogEtagPreferenceKey) ?? '';
    var latest = await _catalog.getLatest(ifNoneMatch: storedEtag);
    if (latest == null) {
      // 304: validar coherencia ETag ↔ versión del catalog.json local antes de confiar.
      if (await catalogFile.exists()) {
        final jsonText = await catalogFile.readAsString();
        if (_etagMatchesLocal(storedEtag, jsonText)) {
          return _parseCatalog(jsonText, fromNetwork: true);
        }
        debugPrint(
          'catalogo: ETag $storedEtag no coincide con versión del catalog.json local, reintento sin If-None-Match',
        );
      }
      // Local inexistente o incoherente: borramos ETag y pedimos sin cabecera condicional.
      await prefs.remove(kCatalogEtagPreferenceKey);
      latest = await _catalog.getLatest(ifNoneMatch: '');
      if (latest == null) return null;
    }
    return _saveCatalog(latest);
  }

  /// Versión más nueva guardada en esta sesión, y la fila de escrituras del catálogo.
  int _newestSaved = 0;
  Future<void> _saving = Future<void>.value();

  /// Guarda un catálogo del Worker como copia local y devuelve el que queda. De uno en uno, porque puede llegar por dos
  /// caminos a la vez (la lectura normal y el tiempo real): una lectura lenta no pisa con el de antes al que acaba de llegar.
  Future<LibraryData> _saveCatalog(CatalogLatest catalog) {
    final saved = _saving.then((_) => _saveCatalogNow(catalog));
    _saving = saved.then<void>((_) {}, onError: (Object _) {});
    return saved;
  }

  Future<LibraryData> _saveCatalogNow(CatalogLatest catalog) async {
    final dir = await _dir();
    final file = File('${dir.path}/catalog.json');
    if (catalog.version < _newestSaved && await file.exists()) {
      return _parseCatalog(await file.readAsString(), fromNetwork: true);
    }
    final jsonText = jsonEncode(catalog.body);
    // Antes de guardar nada: uno que esta versión de la app no entiende no sustituye al último bueno.
    final data = _parseCatalog(jsonText, fromNetwork: true);
    await _invalidateStaleAudio(dir, jsonText);
    // Aparte y renombrado: si el sistema cierra la app a media escritura, sigue estando la copia de antes. Sin esto, la
    // biblioteca no se podía abrir sin conexión hasta volver a tener red.
    final temp = File('${file.path}.tmp');
    await temp.writeAsString(jsonText, flush: true);
    await temp.rename(file.path);
    _newestSaved = catalog.version;
    if (catalog.etag.isNotEmpty) {
      final prefs = await _prefsLoader();
      await prefs.setString(kCatalogEtagPreferenceKey, catalog.etag);
    }
    return data;
  }

  /// Extrae la versión numérica del ETag `W/"vN"` o `"vN"` y la compara con la del JSON local.
  /// Devuelve false si cualquiera de las dos no se puede leer — "mejor forzar refetch que quedar atrapado".
  static bool _etagMatchesLocal(String etag, String jsonText) {
    final etagMatch = RegExp(r'v(\d+)').firstMatch(etag);
    if (etagMatch == null) return false;
    final etagVersion = int.tryParse(etagMatch.group(1)!);
    if (etagVersion == null) return false;
    try {
      final body = jsonDecode(jsonText);
      if (body is! Map) return false;
      final localVersion = body['version'];
      if (localVersion is! int) return false;
      return localVersion == etagVersion;
    } catch (_) {
      return false;
    }
  }

  /// Aplica un catálogo recibido del Worker (p.ej. del watcher long-poll, ADR-0052): guarda el JSON como
  /// copia local y persiste el ETag de la versión nueva para que la próxima lectura sea 304 si no cambia.
  /// Devuelve `LibraryData` listo para publicar por el stream del controller.
  Future<LibraryData> applyRemote(CatalogLatest catalog) => _saveCatalog(catalog);

  /// Compara el catálogo NUEVO que estamos a punto de persistir con el ANTIGUO en disco y borra el audio
  /// cacheado de las canciones cuyo campo `audio` cambió (p. ej. tras recortar una canción por ADR-0053,
  /// que añade `?v=<sha256[:8]>`). Las canciones cuyo `audio` no ha variado mantienen su .opus local.
  /// Silencioso ante cualquier error de lectura/parsing: en el peor caso la APK sigue sirviendo el audio
  /// viejo (el mismo comportamiento previo a esta función).
  Future<void> _invalidateStaleAudio(Directory dir, String newJsonText) async {
    final catalogFile = File('${dir.path}/catalog.json');
    if (!await catalogFile.exists()) return;
    final Map<String, String> oldAudios;
    final Map<String, String> newAudios;
    try {
      oldAudios = _audioMap(jsonDecode(await catalogFile.readAsString()));
      newAudios = _audioMap(jsonDecode(newJsonText));
    } catch (_) {
      return;
    }
    if (oldAudios.isEmpty || newAudios.isEmpty) return;
    final audioDir = Directory('${dir.path}/audio');
    if (!await audioDir.exists()) return;
    for (final entry in newAudios.entries) {
      final id = entry.key;
      final oldAudio = oldAudios[id];
      if (oldAudio == null || oldAudio == entry.value) continue;
      try {
        final f = File('${audioDir.path}/$id.opus');
        if (await f.exists()) await f.delete();
      } catch (_) {
        // ignorar: si no se puede borrar, la próxima reproducción seguirá con el audio viejo.
      }
    }
  }

  /// Extrae un `{id → audio}` de un JSON de catálogo. Acepta tanto el formato nuevo (`{songs: [...]}`,
  /// catalog.json del Worker) como el antiguo (`[...]`, songs.json de data/). Solo entradas con ambos
  /// campos string no vacíos.
  Map<String, String> _audioMap(dynamic json) {
    final List<dynamic> songs;
    if (json is Map) {
      songs = (json['songs'] as List?) ?? const [];
    } else if (json is List) {
      songs = json;
    } else {
      return const {};
    }
    final out = <String, String>{};
    for (final entry in songs) {
      if (entry is! Map) continue;
      final id = entry['id'];
      final audio = entry['audio'];
      if (id is String && id.isNotEmpty && audio is String && audio.isNotEmpty) {
        out[id] = audio;
      }
    }
    return out;
  }

  /// Variante de [_invalidateStaleAudio] para el flujo antiguo (data/songs.json): compara el songs.json
  /// nuevo que estamos a punto de guardar con el guardado en disco, y borra el audio local de las
  /// canciones cuyo campo `audio` cambió (ADR-0053: recorte en la web añade `?v=<sha256[:8]>`).
  Future<void> _invalidateStaleAudioFromSongs(
    Directory dir,
    File songsFile,
    String newSongsBody,
  ) async {
    if (!await songsFile.exists()) return;
    final Map<String, String> oldAudios;
    final Map<String, String> newAudios;
    try {
      oldAudios = _audioMap(jsonDecode(await songsFile.readAsString()));
      newAudios = _audioMap(jsonDecode(newSongsBody));
    } catch (_) {
      return;
    }
    if (oldAudios.isEmpty || newAudios.isEmpty) return;
    final audioDir = Directory('${dir.path}/audio');
    if (!await audioDir.exists()) return;
    for (final entry in newAudios.entries) {
      final id = entry.key;
      final oldAudio = oldAudios[id];
      if (oldAudio == null || oldAudio == entry.value) continue;
      try {
        final f = File('${audioDir.path}/$id.opus');
        if (await f.exists()) await f.delete();
      } catch (_) {
        // ignorar: la próxima reproducción usará el audio viejo del disco.
      }
    }
  }

  LibraryData _parseCatalog(String body, {required bool fromNetwork}) {
    final json = jsonDecode(body);
    if (json is! Map) {
      throw const FormatException('catálogo con formato inesperado');
    }
    final versionRaw = json['version'];
    final version = versionRaw is num ? versionRaw.toInt() : 0;
    final songsJson = (json['songs'] as List?) ?? const [];
    final foldersJson = (json['folders'] as List?) ?? const [];
    final songs = [
      for (final entry in songsJson)
        if (entry is Map)
          Song.fromJson(_withDefaultAudio(entry.cast<String, dynamic>())),
    ];
    final folders = [
      for (final entry in foldersJson)
        if (entry is Map) Folder.fromJson(entry.cast<String, dynamic>()),
    ];
    return LibraryData(
      songs: songs,
      folders: folders,
      fromNetwork: fromNetwork,
      version: version,
    );
  }

  /// El catálogo del Worker no siempre trae `audio` (la canción vive en R2 bajo `audio/<id>.opus`);
  /// completarlo aquí evita tocar `Song.fromJson`.
  Map<String, dynamic> _withDefaultAudio(Map<String, dynamic> raw) {
    if (raw['audio'] is String && (raw['audio'] as String).isNotEmpty) return raw;
    final id = raw['id'];
    if (id is String && id.isNotEmpty) {
      return {...raw, 'audio': 'audio/$id.opus'};
    }
    return raw;
  }

  /// Copia guardada en el teléfono, sin tocar la red, para mostrarla AL INSTANTE al abrir la app (arranque cache-first,
  /// ADR-0036/0046): así no se "piensa" unos segundos esperando a la red. Devuelve null si aún no hay nada guardado
  /// (primera vez). Luego [load] refresca desde la web en segundo plano.
  Future<LibraryData?> loadSaved() async {
    try {
      final dir = await _dir();
      // Primero la copia del catálogo nuevo (ADR-0052), que trae versión.
      final catalogFile = File('${dir.path}/catalog.json');
      if (await catalogFile.exists()) {
        return _parseCatalog(
          await catalogFile.readAsString(),
          fromNetwork: false,
        );
      }
      // Si no, la copia del flujo antiguo.
      final songsFile = File('${dir.path}/songs.json');
      if (!await songsFile.exists()) return null;
      final foldersFile = File('${dir.path}/folders.json');
      final indexFile = File('${dir.path}/portadas.json');
      final foldersBody =
          await foldersFile.exists() ? await foldersFile.readAsString() : '[]';
      final indexBody =
          await indexFile.exists() ? await indexFile.readAsString() : null;
      return _parse(
        await songsFile.readAsString(),
        foldersBody,
        indexBody,
        fromNetwork: false,
      );
    } catch (error) {
      debugPrint('biblioteca: no se pudo leer la copia guardada: $error');
      return null;
    }
  }

  LibraryData _parse(
    String songsBody,
    String foldersBody,
    String? indexBody, {
    required bool fromNetwork,
  }) {
    final index = parseCoverIndex(indexBody);
    final songs = applyCoverIndexJson(
      jsonDecode(songsBody) as List,
      index,
    ).map((e) => Song.fromJson((e as Map).cast<String, dynamic>())).toList();
    final folders = applyCoverIndexJson(
      jsonDecode(foldersBody) as List,
      index,
    ).map((e) => Folder.fromJson((e as Map).cast<String, dynamic>())).toList();
    return LibraryData(
      songs: songs,
      folders: folders,
      fromNetwork: fromNetwork,
    );
  }

  Future<String> _get(String path) async {
    // ADR-0049: quitado el `Cache-Control: no-cache` forzado. La cabecera del servidor (stale-while-revalidate,
    // añadida en `frontend/web/_headers`) controla la frescura. El sondeo post-publish (HttpPublishedSongs) sigue
    // haciendo revalidación explícita cuando hace falta ver una canción recién publicada; aquí no la necesitamos y
    // ahorra 189 KB + ~50 ms de revalidación por apertura en frío.
    final response = await _client
        .get(Uri.parse('$kLibraryBase$path'))
        .timeout(const Duration(seconds: 20));
    if (response.statusCode != 200) {
      throw HttpException('HTTP ${response.statusCode}', uri: Uri.parse(path));
    }
    return response.body;
  }

  /// Dónde pedir el audio de una canción, por orden (ADR-0031): el Worker (si hay y no está caído), r2.dev y la web
  /// (Vercel lo redirige al Worker: es otro camino, no una copia aparte). Sin Worker, como antes: r2.dev y la web.
  List<Uri> audioUris(Song song) => [
    if (_api.audioBase.isNotEmpty) Uri.parse('${_api.audioBase}${song.audio}'),
    Uri.parse('$kR2AudioBase${song.audio}'),
    Uri.parse('$kLibraryBase${song.audio}'),
  ];

  /// Primera dirección del audio (la que se transmite al reproducir).
  Uri audioUri(Song song) => audioUris(song).first;

  /// ¿Es [uri] el audio pedido al Worker?
  bool _isWorkerAudio(Uri uri) =>
      _api.base.isNotEmpty && uri.toString().startsWith('${_api.base}/');

  /// Fichero local de una canción de la web (puede no existir todavía).
  Future<File> audioFile(Song song) async {
    final dir = await _dir();
    final audioDir = Directory('${dir.path}/audio');
    await audioDir.create(recursive: true);
    return File('${audioDir.path}/${song.id}.opus');
  }

  /// Hay fichero local y está entero ([isWholeOpus]): si `LockCachingAudioSource` del reproductor dejara un `.opus` parcial, la descarga
  /// offline no lo daría por bueno (bug detectado 2026-12-19). De las canciones sin duración solo se comprueba que existe.
  Future<bool> isCached(Song song) async {
    final file = await audioFile(song);
    return await file.exists() && await isWholeOpus(file, song.durationS);
  }

  @override
  Future<Set<String>> cachedAudioIds() async {
    final dir = await _dir();
    final audioDir = Directory('${dir.path}/audio');
    if (!await audioDir.exists()) return {};
    final ids = <String>{};
    await for (final entity in audioDir.list()) {
      if (entity is! File) continue;
      final name = entity.uri.pathSegments.last;
      if (!name.endsWith('.opus')) continue;
      final id = name.substring(0, name.length - '.opus'.length);
      if (!isLocalSongId(id)) ids.add(id);
    }
    return ids;
  }

  /// Borra los `.part` que quedaron a medias si el sistema cerró la app durante una descarga (en un fallo normal ya se
  /// borran solos). Se llama al empezar [downloadAll]: así no se acumulan en la carpeta de audio. Best-effort.
  ///
  /// Solo los de antes de abrir la app. El reproductor guarda la canción que suena en su propio `<id>.opus.part` y lo
  /// renombra al acabar: hasta la 1.4.84 cada sincronización se lo borraba, y la canción no quedaba guardada aunque se
  /// hubiera oído entera (ADR-0059).
  Future<void> _sweepOrphanParts() async {
    try {
      final dir = await _dir();
      final audioDir = Directory('${dir.path}/audio');
      if (!await audioDir.exists()) return;
      await for (final entity in audioDir.list()) {
        if (entity is File && entity.path.endsWith('.part')) {
          try {
            if ((await entity.lastModified()).isBefore(_leftoverBefore)) {
              await entity.delete();
            }
          } catch (_) {
            // Si está en uso o no se puede borrar, se deja: no debe frenar la descarga.
          }
        }
      }
    } catch (_) {
      // Un fallo del barrido nunca impide descargar.
    }
  }

  @override
  Future<void> deleteCachedAudio(String id) async {
    // Las canciones locales viven en otra carpeta; esta guarda evita borrar nada que no sea de la web.
    if (isLocalSongId(id)) return;
    final dir = await _dir();
    final file = File('${dir.path}/audio/$id.opus');
    if (await file.exists()) await file.delete();
  }

  @override
  Future<void> keepAudio(String id, File audio) async {
    if (isLocalSongId(id)) return;
    final dir = await _dir();
    final audioDir = Directory('${dir.path}/audio');
    await audioDir.create(recursive: true);
    final target = File('${audioDir.path}/$id.opus');
    if (await target.exists()) return;
    // Como una descarga: se escribe aparte y se renombra, así nunca se ve un fichero a medias.
    _partSeq += 1;
    final part = File('${target.path}.$_partSeq.part');
    try {
      await audio.copy(part.path);
      await part.rename(target.path);
    } catch (_) {
      if (await part.exists()) await part.delete();
      rethrow;
    }
  }

  /// Pregunta a la biblioteca si tiene el audio de [song], sin bajarlo: el código HTTP (404: no lo tiene), o null si no
  /// responde. Lo usa el reproductor para saber por qué ha fallado una canción: just_audio no lo dice.
  Future<int?> probeAudio(Song song) async {
    try {
      final response = await _client
          .head(audioUri(song))
          .timeout(const Duration(seconds: 5));
      return response.statusCode;
    } catch (error) {
      debugPrint('biblioteca: no se pudo comprobar «${song.title}»: $error');
      return null;
    }
  }

  /// Cooldowns exponenciales de descargas fallidas (2026-12-25, antes: 6 h fijos). El caso típico es un lag entre
  /// publicación de canción en el catálogo y disponibilidad del audio en R2 (bug recurrente de `moveExplicitUploads`
  /// silencioso): la primera vez que una descarga da 404 suele ser transitorio y se cura en <5 min (reconciler del
  /// Worker). Antes, 6 h fijos dejaban la canción aparcada hasta el día siguiente. Ahora progresa 1 min → 5 min →
  /// 30 min → 2 h → 6 h según el número de fallos consecutivos: si es lag transitorio se rescata rápido; si es un
  /// problema estructural (audio nunca llega), acaba en el mismo backoff largo que antes.
  static const List<Duration> _failedDownloadCooldowns = [
    Duration(minutes: 1),
    Duration(minutes: 5),
    Duration(minutes: 30),
    Duration(hours: 2),
    Duration(hours: 6),
  ];
  static Duration _cooldownFor(int attempts) {
    final i = attempts.clamp(1, _failedDownloadCooldowns.length);
    return _failedDownloadCooldowns[i - 1];
  }

  Future<File> _failedDownloadsFile() async {
    final dir = await _dir();
    return File('${dir.path}/failed_downloads.json');
  }

  /// Entrada del tracker: razón del último fallo + hora (milisegundos epoch).
  Future<Map<String, Map<String, dynamic>>> _readFailedDownloads() async {
    try {
      final file = await _failedDownloadsFile();
      if (!await file.exists()) return <String, Map<String, dynamic>>{};
      final raw = await file.readAsString();
      if (raw.isEmpty) return <String, Map<String, dynamic>>{};
      final decoded = jsonDecode(raw);
      if (decoded is! Map) return <String, Map<String, dynamic>>{};
      return decoded.map(
        (key, value) => MapEntry(
          key.toString(),
          value is Map
              ? value.map((k, v) => MapEntry(k.toString(), v))
              : <String, dynamic>{},
        ),
      );
    } catch (error) {
      debugPrint('biblioteca: no se pudo leer failed_downloads.json: $error');
      return <String, Map<String, dynamic>>{};
    }
  }

  Future<void> _writeFailedDownloads(
    Map<String, Map<String, dynamic>> entries,
  ) async {
    try {
      final file = await _failedDownloadsFile();
      if (entries.isEmpty) {
        if (await file.exists()) await file.delete();
        return;
      }
      await file.writeAsString(jsonEncode(entries), flush: true);
    } catch (error) {
      debugPrint('biblioteca: no se pudo guardar failed_downloads.json: $error');
    }
  }

  @override
  Future<Map<String, String>> failedDownloadIds() async {
    final map = await _readFailedDownloads();
    return map.map(
      (key, value) => MapEntry(key, (value['reason'] ?? '').toString()),
    );
  }

  @override
  Future<void> clearFailedDownloads() async {
    await _writeFailedDownloads(<String, Map<String, dynamic>>{});
  }

  @override
  Future<int> downloadAll(
    List<Song> songs,
    void Function(int done, int total) onProgress, {
    void Function(OfflineProgress progress)? onDetail,
    OfflineCancel? cancel,
  }) async {
    // Limpia primero los «.part» huérfanos de un cierre anterior para que no se acumulen (BAJO, auditoría ADR-0046).
    await _sweepOrphanParts();
    // 2026-12-22: antes mirábamos solo existencia del fichero (`cachedAudioIds`), pero un .opus
    // truncado por LockCachingAudioSource (streaming interrumpido) pasaba como "ya cached", así que
    // nunca se re-descargaba offline, y al reproducirse en avión fallaba → el user veía descargas
    // repetidas porque el siguiente ciclo intentaba terminar la canción rota. Ahora validamos cada
    // canción con isCached() (que comprueba que el audio esté entero, como _downloadOne)
    // y borramos los .opus truncados antes de encolarlos como missing para que se descarguen de cero.
    final targets = <String, Song>{
      for (final song in songs)
        if (!song.local) song.id: song,
    };
    // Cooldown de descargas fallidas (ADR 2026-12-22): los ids que fallaron dentro de la ventana se saltan para no
    // re-intentarlos en cada refresco del catálogo. El resto de ids (expirados o nunca vistos) siguen el camino normal.
    final failedMap = await _readFailedDownloads();
    final nowMs = DateTime.now().millisecondsSinceEpoch;
    final skippedByCooldown = <String>[];
    var failedDirty = false;
    final missing = <Song>[];
    for (final song in targets.values) {
      if (await isCached(song)) {
        // Si la canción ha vuelto a estar bien (p. ej. porque se reemplazó el audio en R2), limpiamos el cooldown.
        if (failedMap.remove(song.id) != null) failedDirty = true;
        continue;
      }
      final entry = failedMap[song.id];
      if (entry != null) {
        final lastAt = (entry['at'] as num?)?.toInt() ?? 0;
        final attempts = (entry['attempts'] as num?)?.toInt() ?? 1;
        final cooldownMs = _cooldownFor(attempts).inMilliseconds;
        if (nowMs - lastAt < cooldownMs) {
          skippedByCooldown.add(song.id);
          continue;
        }
      }
      // Si existe pero truncado, lo borramos para que _downloadOne empiece limpio.
      try {
        final f = await audioFile(song);
        if (await f.exists()) await f.delete();
      } catch (_) { /* ignora */ }
      missing.add(song);
    }
    // Total «escuchable» = catálogo menos las que están aparcadas por cooldown; así la UI muestra «X de Y» sobre
    // lo que realmente puede bajar en este ciclo y no cuenta las 7 problemáticas eternamente como pendientes.
    final totalThisRound = targets.length - skippedByCooldown.length;
    final already = totalThisRound - missing.length;
    var done = 0;
    var failed = 0;
    var bytes = 0;
    // ANR fix (1.4.11): throttle del report. En 1.4.10, cada byte descargado disparaba un notifyListeners en el
    // ValueNotifier de progreso; con varias descargas simultáneas (515 canciones a 48k = ~500 MB) la UI se saturaba
    // y el sistema mostraba «System UI isn't responding». Ahora se emite como mucho un update cada 250 ms (lo
    // bastante para una barra fluida) y siempre el último al cerrar.
    DateTime lastReport = DateTime.fromMillisecondsSinceEpoch(0);
    const minInterval = Duration(milliseconds: 250);
    void report({bool force = false}) {
      final now = DateTime.now();
      if (!force && now.difference(lastReport) < minInterval) return;
      lastReport = now;
      onDetail?.call(
        OfflineProgress(
          done: already + done,
          total: totalThisRound,
          bytes: bytes,
          failed: failed,
        ),
      );
    }
    report(force: true);
    // Varias a la vez (ADR-0033); cada una entera o nada, y una rota no frena a las demás.
    final lastErrors = <String, String>{};
    await runLimited(missing, concurrency, (song) async {
      final ok = await _downloadOne(
        song,
        onBytes: (count) {
          bytes = max(0, bytes + count);
          report();
        },
        cancel: cancel,
        onError: (reason) {
          lastErrors[song.id] = reason;
        },
      );
      if (cancel?.cancelled ?? false) {
        if (ok) done += 1;
        return;
      }
      if (ok) {
        done += 1;
        if (failedMap.remove(song.id) != null) failedDirty = true;
      } else {
        failed += 1;
        final reason = lastErrors[song.id] ?? 'desconocido';
        final prev = failedMap[song.id];
        final prevAttempts = (prev?['attempts'] as num?)?.toInt() ?? 0;
        failedMap[song.id] = {
          'at': DateTime.now().millisecondsSinceEpoch,
          'reason': reason,
          'attempts': prevAttempts + 1,
        };
        failedDirty = true;
        debugPrint('biblioteca: descarga fallida persistida id=${song.id} título="${song.title}" intento=${prevAttempts + 1} razón=$reason');
      }
      onProgress(done + failed, missing.length);
      report(force: true);
    }, cancel: cancel);
    if (failedDirty) await _writeFailedDownloads(failedMap);
    report(force: true);
    if (failed > 0 && done == 0 && !(cancel?.cancelled ?? false)) {
      throw HttpException('No se pudo descargar ninguna de $failed canciones');
    }
    return done;
  }

  /// Descarga una canción a disco sin cargarla en memoria, con hasta 3 intentos. El fichero solo
  /// existe completo (se escribe en `.part` y se renombra), y una canción rota no frena a las demás.
  /// Con Worker: Worker, r2.dev y la web; sin Worker: r2.dev, la web y r2.dev otra vez (ADR-0031). Si el Worker no
  /// responde (no un 404 suyo), se marca caído y las siguientes canciones empiezan en r2.dev.
  /// [onBytes] recibe lo que llega (y, si un intento falla, lo que se descarta, en negativo). Con [cancel] se corta.
  /// [onError] recibe, en cada intento fallido, la razón legible (HTTP 404, timeout…) para que quien llama la pueda
  /// anotar en el tracker de descargas fallidas y luego enseñarla al usuario.
  Future<bool> _downloadOne(
    Song song, {
    void Function(int count)? onBytes,
    OfflineCancel? cancel,
    void Function(String reason)? onError,
  }) async {
    final file = await audioFile(song);
    // Un nombre propio por descarga: dos descargas a la vez de la misma canción no escriben el mismo «.part».
    _partSeq += 1;
    final part = File('${file.path}.$_partSeq.part');
    // Las direcciones se fijan al empezar la canción: si el Worker cae a mitad, el siguiente intento sigue siendo r2.dev.
    final sources = audioUris(song);
    // Bytes ya escritos en el .part de ESTA sesión (acumula entre intentos para reanudar con Range; ADR 2026-12-19).
    var alreadyOnDisk = 0;
    for (var attempt = 1; attempt <= 3; attempt++) {
      if (cancel?.cancelled ?? false) return false;
      // Backoff exponencial entre reintentos: 1s, 2s. Primer intento sin espera. Da respiro al servidor si está
      // sobrecargado (503) y reduce la ráfaga de 3 intentos en <1s que ocurría antes.
      if (attempt > 1) {
        try {
          await Future.delayed(Duration(seconds: 1 << (attempt - 2)));
        } on Object catch (_) {/* ignorar cancelación aquí: el loop la verifica abajo */}
        if (cancel?.cancelled ?? false) return false;
      }
      final uri = sources[(attempt - 1) % sources.length];
      var received = 0;
      try {
        final http.StreamedResponse response;
        try {
          final request = http.Request('GET', uri);
          // HTTP Range para reanudar si ya tenemos bytes del intento anterior (red inestable, ADR 2026-12-19).
          if (alreadyOnDisk > 0) {
            request.headers['Range'] = 'bytes=$alreadyOnDisk-';
          }
          response = await _client.send(request).timeout(const Duration(seconds: 30));
        } catch (_) {
          if (_isWorkerAudio(uri)) _api.reportWorkerFailure();
          rethrow;
        }
        if (_isWorkerAudio(uri) &&
            !response.headers.containsKey(kWorkerHeader)) {
          _api.reportWorkerFailure();
        }
        // 206 Partial Content → reanudamos; 200 OK → el servidor ignoró el Range, truncamos y empezamos de 0.
        final append = alreadyOnDisk > 0 && response.statusCode == 206;
        if (response.statusCode != 200 && response.statusCode != 206) {
          throw HttpException('HTTP ${response.statusCode}', uri: uri);
        }
        if (!append && alreadyOnDisk > 0) {
          // Servidor no soportó Range: empezamos de cero en el .part.
          if (await part.exists()) await part.delete();
          onBytes?.call(-alreadyOnDisk);
          alreadyOnDisk = 0;
        }
        final sink = part.openWrite(mode: append ? FileMode.append : FileMode.write);
        final finished = Completer<void>();
        final subscription = response.stream
            .timeout(const Duration(seconds: 90))
            .listen(
              (chunk) {
                sink.add(chunk);
                received += chunk.length;
                onBytes?.call(chunk.length);
              },
              onError: (Object error, StackTrace stack) {
                if (!finished.isCompleted) {
                  finished.completeError(error, stack);
                }
              },
              onDone: () {
                if (!finished.isCompleted) finished.complete();
              },
              cancelOnError: true,
            );
        final stopListening = cancel?.onCancel(() {
          unawaited(subscription.cancel());
          if (!finished.isCompleted) {
            finished.completeError(const OfflineCancelled());
          }
        });
        try {
          await finished.future;
        } finally {
          stopListening?.call();
          await sink.close();
        }
        final totalOnDisk = alreadyOnDisk + received;
        // Si el servidor dijo cuánto mide, el fichero tiene que medir eso: nunca se da por guardada una canción
        // cortada (el reproductor la tomaría como completa y sonaría a medias). Para 206 el contentLength es el
        // tamaño del TROZO; para 200 es el tamaño total. Normalizamos con `expectedTotal`.
        final chunkLength = response.contentLength;
        final expectedTotal = append && chunkLength != null && chunkLength >= 0
            ? alreadyOnDisk + chunkLength
            : chunkLength;
        if (expectedTotal != null && expectedTotal >= 0 && totalOnDisk != expectedTotal) {
          throw HttpException(
            'descarga incompleta: $totalOnDisk de $expectedTotal bytes',
            uri: uri,
          );
        }
        // Sin Content-Length no se puede comparar byte a byte: se mira si el audio está entero.
        if ((expectedTotal == null || expectedTotal < 0) &&
            !await isWholeOpus(part, song.durationS)) {
          throw HttpException(
            'descarga incompleta: $totalOnDisk bytes para ${song.durationS.round()} s',
            uri: uri,
          );
        }
        await part.rename(file.path);
        return true;
      } catch (error) {
        // Conservar .part para que el PRÓXIMO intento haga Range y reanude (ADR 2026-12-19). Antes se borraba.
        if (error is OfflineCancelled) {
          if (await part.exists()) await part.delete();
          if (received > 0) onBytes?.call(-received);
          return false;
        }
        alreadyOnDisk += received;
        debugPrint('biblioteca: ${song.title}, intento $attempt: $error · bytes acumulados=$alreadyOnDisk');
        onError?.call('$error (${uri.host})');
      }
    }
    // Tras 3 intentos fallidos limpiamos el .part para no dejar basura residual.
    if (await part.exists()) {
      final leftover = await part.length();
      await part.delete();
      if (leftover > 0) onBytes?.call(-leftover);
    }
    return false;
  }
}
