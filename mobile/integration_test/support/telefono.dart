import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:just_audio/just_audio.dart';
import 'package:reminiscencia/api_config.dart';
import 'package:reminiscencia/library_controller.dart';
import 'package:reminiscencia/library_store.dart';
import 'package:reminiscencia/local_audio_convert.dart';
import 'package:reminiscencia/offline_choice.dart';
import 'package:reminiscencia/presigned_upload.dart';
import 'package:reminiscencia/shared_upload.dart';
import 'package:reminiscencia/song.dart';
import 'package:reminiscencia/sonidos_audio_handler.dart';
import 'package:reminiscencia/upload_tracker.dart';
import 'package:reminiscencia/worker_catalog_client.dart';

import '../../test/support/fake_worker.dart' show MemoryAuth;
import 'prueba_en_telefono.dart';

/// El Worker local y su contraseña (LOCAL_AUTH de scripts/servidor_local.mjs; no abre nada más).
const String kLocalWorker = 'http://127.0.0.1:8787';
const String kLocalAuth = 'clave-solo-para-pruebas-en-local';

/// La biblioteca de la app sin más direcciones de audio que el Worker local. Con [reachable] a false no se llega ni a ese:
/// lo que suena entonces ya estaba en el teléfono.
class PhoneStore extends LibraryStore {
  PhoneStore(Directory root, http.Client client, ApiRoutes routes, MemoryAuth auth)
    : super(root: () async => root, client: client, routes: routes, authStore: auth);

  bool reachable = true;

  @override
  List<Uri> audioUris(Song song) => [
    Uri.parse('${reachable ? kLocalWorker : 'http://127.0.0.1:9'}/${song.audio}'),
  ];
}

/// Red de verdad con los fallos que quiera la prueba.
class PhoneNetwork extends http.BaseClient {
  final http.Client _inner = http.Client();

  /// Publicar no llega al servidor.
  bool cannotPublish = false;

  /// La próxima publicación se hace, pero su respuesta se pierde.
  bool loseReply = false;

  /// Las peticiones que se contestan con un 403 sin llegar a hacerlas.
  bool Function(http.BaseRequest request) refuses = (_) => false;

  /// Peticiones hechas: «MÉTODO ruta código».
  final List<String> log = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final publishing = request.url.path == '/api/buzon/publish';
    if (publishing && cannotPublish) throw const SocketException('sin red (prueba)');
    final response = refuses(request)
        ? http.StreamedResponse(const Stream.empty(), 403, request: request)
        : await _inner.send(request);
    log.add('${request.method} ${request.url.path} ${response.statusCode}');
    if (publishing && loseReply) {
      loseReply = false;
      await response.stream.drain<void>();
      throw const SocketException('conexión cortada (prueba)');
    }
    return response;
  }

  @override
  void close() => _inner.close();
}

class PhoneOffline implements OfflineChoice {
  PhoneOffline(this.value);
  bool value;
  @override
  Future<bool> read() async => value;
  @override
  Future<void> write(bool value) async => this.value = value;
}

/// La app montada como en main.dart, sin pantallas.
class Phone {
  Phone._(this.home, this.network, this.store, this.player, this.library, this.watcher);

  /// Con el mismo [home] es el mismo teléfono: la app cerrada y vuelta a abrir.
  static Future<Phone> open(Directory home, {bool offline = false}) async {
    final network = PhoneNetwork();
    final auth = MemoryAuth(kLocalAuth);
    final routes = ApiRoutes(base: kLocalWorker);
    final store = PhoneStore(Directory('${home.path}/biblioteca'), network, routes, auth);
    final player = SonidosAudioHandler(store, isOnline: () async => true);
    final catalog = WorkerCatalogClient(auth: auth, client: network, routes: routes);
    final library = LibraryController(
      source: store,
      playback: player,
      offline: PhoneOffline(offline),
      uploader: SharedUploader(
        client: network,
        converter: const FfmpegOpusConverter(enforceLimits: false),
        hasConnection: () async => true,
        workDir: () async => Directory('${home.path}/tmp'),
        authStore: auth,
        presignedUploader: PresignedUploader(
          baseUrl: Uri.parse(kLocalWorker),
          authStore: auth,
          httpClient: network,
        ),
      ),
      uploadsStore: UploadsStore(root: () async => Directory('${home.path}/subidas')),
      workerCatalog: catalog,
    );
    final watcher = CatalogWatcher(
      client: catalog,
      getVersion: () => library.catalogVersion,
      onUpdate: (update) async => library.applyRemoteCatalog(await store.applyRemote(update)),
    );
    await library.ensureLoaded();
    watcher.start();
    return Phone._(home, network, store, player, library, watcher);
  }

  final Directory home;
  final PhoneNetwork network;
  final PhoneStore store;
  final SonidosAudioHandler player;
  final LibraryController library;
  final CatalogWatcher watcher;

  Future<void> close() async {
    unawaited(watcher.stop());
    library.dispose();
    await player.stop();
    await player.dispose();
    network.close();
  }

  List<Song> named(String title) =>
      library.songs.where((song) => song.title == title).toList();

  /// La canción pública con ese título, o null si aún no está.
  Song? public(String title) =>
      named(title).where((song) => !song.provisional).firstOrNull;

  String describe() =>
      'versión ${library.catalogVersion} · '
      'subidas ${library.uploads.entries.map((e) => '${e.title}: ${e.statusText}').toList()} · '
      'suena ${player.nowPlaying.value.songId} ${player.player.processingState} '
      'playing=${player.player.playing} pos=${player.player.position} · '
      'aviso ${player.playbackError.value} · red ${network.log.reversed.take(8).toList()}';

  Future<void> until(String what, bool Function() ok, {Duration within = const Duration(seconds: 20)}) =>
      waitUntil(what, ok, within: within, state: describe);

  /// Toca [song] y comprueba que suena de verdad: la posición avanza.
  Future<void> plays(Song song) async {
    await library.playSong(song);
    bool sounding() =>
        player.nowPlaying.value.songId == song.id &&
        player.player.playing &&
        player.player.processingState == ProcessingState.ready;
    await until('«${song.title}» suena', sounding);
    final from = player.player.position;
    await until(
      '«${song.title}» avanza',
      () => sounding() && player.player.position - from >= const Duration(milliseconds: 1500),
    );
    expect(player.playbackError.value, isNull);
  }
}
