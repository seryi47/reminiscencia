// De punta a punta en un Android (ADR-0059): subir una canción, verla publicada y oírla, con el conversor, el almacén, el
// reproductor y el Worker de verdad; y abrir una carta (ADR-0062). El Worker es el de la copia local, nunca el de producción:
//
//   node scripts/servidor_local.mjs --puerto=8787          (desde la raíz del repositorio; se deja en marcha)
//   adb reverse tcp:8787 tcp:8787
//   flutter test integration_test/subida_test.dart -d <dispositivo>

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:integration_test/integration_test.dart';
import 'package:just_audio/just_audio.dart';
import 'package:path_provider/path_provider.dart';
import 'package:reminiscencia/api_config.dart';
import 'package:reminiscencia/letters.dart';
import 'package:reminiscencia/library_controller.dart';
import 'package:reminiscencia/library_store.dart';
import 'package:reminiscencia/local_audio.dart';
import 'package:reminiscencia/local_audio_convert.dart';
import 'package:reminiscencia/offline_choice.dart';
import 'package:reminiscencia/opus_file.dart';
import 'package:reminiscencia/presigned_upload.dart';
import 'package:reminiscencia/shared_upload.dart';
import 'package:reminiscencia/song.dart';
import 'package:reminiscencia/sonidos_audio_handler.dart';
import 'package:reminiscencia/upload_tracker.dart';
import 'package:reminiscencia/worker_catalog_client.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../test/support/fake_worker.dart' show MemoryAuth;
import 'support/audio_de_prueba.dart';
import 'support/prueba_en_telefono.dart';

/// El Worker local y su contraseña (LOCAL_AUTH de scripts/servidor_local.mjs; no abre nada más).
const String kLocalWorker = 'http://127.0.0.1:8787';
const String kLocalAuth = 'clave-solo-para-pruebas-en-local';

/// La biblioteca de la app sin más direcciones de audio que el Worker local. Con [reachable] a false no se llega ni a ese:
/// lo que suena entonces ya estaba en el teléfono.
class _Store extends LibraryStore {
  _Store(Directory root, http.Client client, ApiRoutes routes, MemoryAuth auth)
    : super(root: () async => root, client: client, routes: routes, authStore: auth);

  bool reachable = true;

  @override
  List<Uri> audioUris(Song song) => [
    Uri.parse('${reachable ? kLocalWorker : 'http://127.0.0.1:9'}/${song.audio}'),
  ];
}

/// Red de verdad con los fallos que quiera la prueba.
class _Network extends http.BaseClient {
  final http.Client _inner = http.Client();

  /// Publicar no llega al servidor.
  bool cannotPublish = false;

  /// La próxima publicación se hace, pero su respuesta se pierde.
  bool loseReply = false;

  /// Peticiones hechas: «MÉTODO ruta código».
  final List<String> log = [];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final publishing = request.url.path == '/api/buzon/publish';
    if (publishing && cannotPublish) throw const SocketException('sin red (prueba)');
    final response = await _inner.send(request);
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

class _Offline implements OfflineChoice {
  _Offline(this.value);
  bool value;
  @override
  Future<bool> read() async => value;
  @override
  Future<void> write(bool value) async => this.value = value;
}

/// La app montada como en main.dart, sin pantallas.
class _Phone {
  _Phone._(this.home, this.network, this.store, this.player, this.library, this.watcher);

  /// Con el mismo [home] es el mismo teléfono: la app cerrada y vuelta a abrir.
  static Future<_Phone> open(Directory home, {bool offline = false}) async {
    final network = _Network();
    final auth = MemoryAuth(kLocalAuth);
    final routes = ApiRoutes(base: kLocalWorker);
    final store = _Store(Directory('${home.path}/biblioteca'), network, routes, auth);
    final player = SonidosAudioHandler(store, isOnline: () async => true);
    final catalog = WorkerCatalogClient(auth: auth, client: network, routes: routes);
    final library = LibraryController(
      source: store,
      playback: player,
      offline: _Offline(offline),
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
    return _Phone._(home, network, store, player, library, watcher);
  }

  final Directory home;
  final _Network network;
  final _Store store;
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

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  // El servidor local conserva lo de otras pasadas: títulos y tonos nuevos cada vez, o serían canciones repetidas.
  final run = DateTime.now().millisecondsSinceEpoch.toRadixString(36);
  final random = Random();
  late Directory work;
  final phones = <_Phone>[];

  Future<Directory> newHome() => work.createTemp('telefono');

  Future<_Phone> open(Directory home, {bool offline = false}) async {
    final phone = await _Phone.open(home, offline: offline);
    phones.add(phone);
    return phone;
  }

  /// Un archivo cualquiera de los que elige la persona para subir.
  Future<PickedAudioFile> newFile(String title, {double? frequency}) async {
    final file = File('${work.path}/$title.wav');
    await file.writeAsBytes(
      toneWav(
        frequency: frequency ?? 200 + random.nextDouble() * 1500,
        length: const Duration(seconds: 12),
      ),
    );
    return PickedAudioFile(name: '$title.wav', path: file.path);
  }

  void withPhones(String name, Future<void> Function() body) => phoneTest(name, () async {
    SharedPreferences.setMockInitialValues({});
    work = await (await getTemporaryDirectory()).createTemp('subidas');
    try {
      await body();
    } finally {
      for (final phone in phones) {
        await phone.close();
      }
      phones.clear();
      await work.delete(recursive: true);
    }
  });

  setUpAll(() async {
    final health = await http
        .get(Uri.parse('$kLocalWorker/api/salud'))
        .timeout(const Duration(seconds: 5));
    expect(health.headers, contains(kWorkerHeader), reason: 'falta arrancar scripts/servidor_local.mjs y adb reverse');
  });
  tearDownAll(() => expect(strayErrors, isEmpty));

  withPhones('subir una canción: aparece publicada sin cerrar la app y suena, guardada y también en directo', () async {
    final phone = await open(await newHome());
    final title = 'Vals $run';
    // Un tono grave y muy bajo ocupa poco: la app lo daba por cortado, y «escuchar sin conexión» lo borraba y lo volvía a bajar cada vez.
    await phone.library.uploadShared([await newFile(title, frequency: 220)]);
    await phone.library.uploads.idle();
    await phone.until('está publicada', () => phone.public(title) != null);

    final song = phone.public(title)!;
    expect(phone.named(title), hasLength(1), reason: 'sin la fila «Publicándose…» de antes');
    expect(phone.library.uploads.entries.single.statusText, 'Publicada');
    final kept = await phone.store.audioFile(song);
    expect(await phone.store.isCached(song), isTrue, reason: 'lo que se acaba de subir ya está en el teléfono');
    expect(await kept.length(), lessThan(song.durationS * kMinOpusBytesPerSecond), reason: 'si no, no prueba lo del que ocupa poco');
    expect(await phone.store.downloadAll([song], (_, _) {}), 0, reason: 'no hay nada que bajar');
    expect(await kept.exists(), isTrue);

    phone.store.reachable = false;
    await phone.plays(song);

    // Como en cualquier otro teléfono: sin copia, la pide a la biblioteca.
    await phone.player.stop();
    final mine = await kept.readAsBytes();
    await phone.store.deleteCachedAudio(song.id);
    phone.store.reachable = true;
    await phone.plays(song);
    await phone.until('se guarda al oírla', kept.existsSync);
    expect(listEquals(await kept.readAsBytes(), mine), isTrue, reason: 'es el mismo audio, byte a byte');
  });

  withPhones('lo que publica otro aparece solo y suena a la primera: nunca un 404', () async {
    final other = await open(await newHome());
    final phone = await open(await newHome());
    final titles = [for (var i = 1; i <= 5; i += 1) 'Copla $i $run'];
    final early = <String>[];
    final asked = <String>{};
    // Lo primero que hace un teléfono que la ve: pedir su audio. Es lo que daba 404 durante minutos.
    void ask() {
      for (final title in titles) {
        final song = phone.public(title);
        if (song == null || !asked.add(title)) continue;
        unawaited(phone.store.probeAudio(song).then((status) {
          if (status != 200) early.add('$title: $status');
        }));
      }
    }

    phone.library.addListener(ask);
    await other.library.uploadShared([for (final title in titles) await newFile(title)]);
    await phone.until('llegan las cinco', () => asked.length == titles.length, within: const Duration(seconds: 60));
    await Future<void>.delayed(const Duration(milliseconds: 500));
    phone.library.removeListener(ask);
    expect(early, isEmpty);
    await phone.plays(phone.public(titles.last)!);
  });

  withPhones('con «escuchar sin conexión», lo que publica otro se guarda solo y suena sin red', () async {
    final other = await open(await newHome());
    final phone = await open(await newHome(), offline: true);
    final title = 'Jota $run';
    await other.library.uploadShared([await newFile(title)]);
    await phone.until('llega', () => phone.public(title) != null);
    final song = phone.public(title)!;
    final file = await phone.store.audioFile(song);
    await phone.until('se guarda sin pedirlo', file.existsSync);
    phone.store.reachable = false;
    await phone.plays(song);
  });

  withPhones('se pierde la respuesta al publicar: se repite sola y queda una canción, no dos', () async {
    final phone = await open(await newHome());
    final title = 'Bolero $run';
    phone.network.loseReply = true;
    await phone.library.uploadShared([await newFile(title)]);
    await phone.library.uploads.idle();
    await phone.until('está publicada', () => phone.public(title) != null);
    expect(phone.named(title), hasLength(1));
    expect(phone.network.log.where((line) => line == 'POST /api/buzon/publish 200'), hasLength(2));
    await phone.plays(phone.public(title)!);
  });

  withPhones('se cierra la app con la canción enviada y sin publicar: al abrirla se publica sola', () async {
    final home = await newHome();
    final title = 'Pasodoble $run';
    final before = await open(home);
    before.network.cannotPublish = true;
    await before.library.uploadShared([await newFile(title)]);
    await before.library.uploads.idle();
    expect(before.public(title), isNull);
    expect(before.named(title), hasLength(1), reason: 'mientras tanto suena desde su copia');
    await before.plays(before.named(title).single);
    phones.remove(before);
    await before.close();

    final after = await open(home);
    await after.until('se publica sola', () => after.public(title) != null, within: const Duration(seconds: 40));
    expect(after.named(title), hasLength(1));
    expect(after.network.log.where((line) => line.startsWith('PUT ')), isEmpty, reason: 'sin volver a enviar el audio');
    await after.plays(after.public(title)!);
  });

  withPhones('subir dos veces el mismo archivo: dice que ya estaba y no deja nada a medias', () async {
    final phone = await open(await newHome());
    final title = 'Tango $run';
    final file = await newFile(title);
    await phone.library.uploadShared([file]);
    await phone.library.uploads.idle();
    await phone.until('está publicada', () => phone.public(title) != null);
    await phone.library.uploadShared([file]);
    await phone.library.uploads.idle();
    await phone.until(
      'la segunda se resuelve',
      () => phone.library.uploads.entries.every((entry) => entry.stage == UploadStage.published),
    );
    expect(phone.named(title), hasLength(1));
    final catalog = jsonDecode(
      (await http.get(Uri.parse('$kLocalWorker/api/catalogo/latest'))).body,
    ) as Map;
    expect((catalog['songs'] as List).where((song) => (song as Map)['title'] == title), hasLength(1));
  });

  withPhones('una carta para este modelo de teléfono: se abre una vez y se queda guardada en él', () async {
    final model = await const MethodChannel('reminiscencia/installer').invokeMethod<String>('deviceModel');
    final sobre = Uri.parse('$kLocalWorker/api/sobre');
    const auth = {'X-Auth': kLocalAuth, 'Content-Type': 'application/json'};
    final client = http.Client();
    final file = File('${work.path}/cartas.json');
    LetterBox letterBox() => LetterBox(client: client, base: kLocalWorker, file: () async => file);
    try {
      final saved = await client.put(sobre, headers: auth, body: jsonEncode({
        'id': 'carta-$run', 'to': 'Para alguien', 'from': 'Otra persona', 'models': [model], 'text': 'Carta $run',
      }));
      expect(saved.statusCode, 200, reason: saved.body);

      final letters = letterBox();
      final sealed = await letters.check();
      expect(sealed?.id, 'carta-$run');
      expect((await letters.open(sealed!)).text, 'Carta $run');
      await letters.playSound(); // y su sonido, con el reproductor de verdad

      // La app cerrada y vuelta a abrir: no sale otra vez y se puede releer.
      final again = letterBox();
      expect(await again.check(), isNull);
      expect(again.opened.single.text, 'Carta $run');
      expect(again.unread, 1);
      await again.markRead('carta-$run');
      final read = letterBox();
      await read.check();
      expect([read.unread, read.next?.id], [0, 'carta-$run']);
    } finally {
      await client.delete(sobre.replace(queryParameters: {'id': 'carta-$run'}), headers: auth);
      client.close();
    }
  });
}
