import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:reminiscencia/api_config.dart';
import 'package:reminiscencia/app_error.dart';
import 'package:reminiscencia/collections.dart';
import 'package:reminiscencia/collections_controller.dart';
import 'package:reminiscencia/library_controller.dart';
import 'package:reminiscencia/library_store.dart';
import 'package:reminiscencia/local_audio.dart';
import 'package:reminiscencia/offline_choice.dart';
import 'package:reminiscencia/offline_downloads.dart';
import 'package:reminiscencia/shared_upload.dart';
import 'package:reminiscencia/song.dart';
import 'package:reminiscencia/upload_tracker.dart';
import 'package:reminiscencia/worker_catalog_client.dart';

import 'support/fake_worker.dart';
import 'support/fakes.dart';

/// Biblioteca con versiones, como la del Worker, y una lectura que se puede dejar a medias.
class _VersionedSource extends FakeLibrarySource {
  _VersionedSource(List<Song> songs, this.version) : super(songs: songs);

  int version;

  /// Si no es null, lo leído (tal como estaba al empezar) no llega hasta que se completa.
  Completer<void>? hold;

  /// Las próximas descargas fallan con esto, una vez cada una.
  final List<Object> downloadErrors = [];

  @override
  Future<int> downloadAll(
    List<Song> songs,
    void Function(int done, int total) onProgress, {
    void Function(OfflineProgress progress)? onDetail,
    OfflineCancel? cancel,
  }) async {
    final done = await super.downloadAll(songs, onProgress, onDetail: onDetail, cancel: cancel);
    if (downloadErrors.isNotEmpty) throw downloadErrors.removeAt(0);
    return done;
  }

  @override
  Future<LibraryData> load() async {
    loads++;
    final data = LibraryData(
      songs: songs,
      folders: folders,
      fromNetwork: fromNetwork,
      version: version,
    );
    await hold?.future;
    return data;
  }
}

/// Canciones que solo están en este teléfono. Con [broken], no se pueden leer.
class _Phone extends LocalAudioLibrary {
  _Phone(this._songs) : super(store: LocalAudioStore(), converter: TitleConverter());

  final List<Song> _songs;
  bool broken = false;

  @override
  Future<List<Song>> songs() async {
    if (broken) throw const FileSystemException('no se puede leer');
    return _songs;
  }
}

class _Offline implements OfflineChoice {
  _Offline(this.value);

  bool value;

  @override
  Future<bool> read() async => value;

  @override
  Future<void> write(bool value) async => this.value = value;
}

/// Lo que hace la biblioteca del teléfono cuando el catálogo cambia mientras está ocupada, y qué audio guarda y borra
/// (ADR-0059): una canción recién publicada no puede desaparecer porque llegue un catálogo de justo antes.
void main() {
  final a = fakeSong('Sa');
  final b = fakeSong('Sb');
  late _VersionedSource source;

  Iterable<String> idsOf(LibraryController library) => library.songs.map((song) => song.id);
  Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 20));

  LibraryController build({bool offline = false, FakePlaybackPort? playback}) {
    final library = LibraryController(
      source: source,
      playback: playback ?? FakePlaybackPort(),
      offline: _Offline(offline),
    );
    addTearDown(library.dispose);
    return library;
  }

  setUp(() => source = _VersionedSource([a], 5));

  group('dos catálogos que se cruzan', () {
    test('una lectura que empezó antes no pisa el que llegó en tiempo real', () async {
      final library = build();
      await library.load();
      source.hold = Completer();
      final reading = library.load();
      library.applyRemoteCatalog(
        LibraryData(songs: [a, b], folders: const [], fromNetwork: true, version: 6),
      );
      source.hold!.complete();
      await reading;
      expect(idsOf(library), ['Sa', 'Sb']);
      expect(library.catalogVersion, 6);
      expect(library.loading, isFalse);
    });

    test('uno en tiempo real que llega tarde tampoco', () async {
      source = _VersionedSource([a, b], 6);
      final library = build();
      await library.load();
      library.applyRemoteCatalog(
        LibraryData(songs: [a], folders: const [], fromNetwork: true, version: 5),
      );
      expect(idsOf(library), ['Sa', 'Sb']);
    });
  });

  group('escuchar sin conexión', () {
    test('refrescar mientras se descarga lee el catálogo ya, y lo nuevo se baja en otra ronda', () async {
      final library = build(offline: true);
      source.holdDownload = Completer();
      unawaited(library.load());
      await settle();
      expect(library.downloading, isTrue);

      source
        ..songs = [a, b]
        ..version = 6;
      await library.refresh().timeout(const Duration(seconds: 1));
      expect(idsOf(library), ['Sa', 'Sb'], reason: 'sin esperar a que acabe la descarga');

      final first = source.holdDownload!;
      source.holdDownload = null;
      first.complete();
      await settle();
      expect(source.downloadCalls.map((songs) => songs.length), [1, 2]);
      expect(library.downloading, isFalse);
    });

    test('si esa ronda falla, la otra se hace igual', () async {
      final library = build(offline: true);
      source
        ..holdDownload = Completer()
        ..downloadErrors.add(const AppException('Sin espacio.'));
      unawaited(library.load());
      await settle();
      source
        ..songs = [a, b]
        ..version = 6;
      await library.refresh();
      final first = source.holdDownload!;
      source.holdDownload = null;
      first.complete();
      await settle();
      expect(source.downloadCalls.map((songs) => songs.length), [1, 2]);
      expect(library.downloading, isFalse);
    });

    test('si falla y no ha llegado nada nuevo, se dice', () async {
      final library = build(offline: true);
      await library.load();
      source.downloadErrors.add(const AppException('Sin espacio.'));
      await expectLater(library.downloadForOffline(), throwsA(isA<AppException>()));
      expect(library.downloading, isFalse);
    });

    test('refrescar sin cambios mientras se descarga no la repite', () async {
      final library = build(offline: true);
      await library.load();
      expect(source.downloadCalls, hasLength(1));
      source.holdDownload = Completer();
      unawaited(library.load());
      await settle();
      final first = source.holdDownload!;
      source.holdDownload = null;
      first.complete();
      await settle();
      expect(source.downloadCalls, hasLength(2));
    });

    test('lo que llega en tiempo real también se guarda; un cambio de título no baja nada', () async {
      final library = build(offline: true);
      await library.load();
      source.downloadCalls.clear();
      library.applyRemoteCatalog(
        LibraryData(songs: [a, b], folders: const [], fromNetwork: true, version: 6),
      );
      await settle();
      expect(source.downloadCalls.single.map((song) => song.id), ['Sa', 'Sb']);

      library.applyRemoteCatalog(
        LibraryData(
          songs: [
            Song(
              id: a.id,
              title: 'Otro título',
              artist: a.artist,
              year: null,
              tags: const [],
              folderId: null,
              durationS: a.durationS,
              license: a.license,
              audio: a.audio,
            ),
            b,
          ],
          folders: const [],
          fromNetwork: true,
          version: 7,
        ),
      );
      await settle();
      expect(source.downloadCalls, hasLength(1));
    });

    test('sin pedirlo, no se descarga nada', () async {
      final library = build();
      await library.load();
      library.applyRemoteCatalog(
        LibraryData(songs: [a, b], folders: const [], fromNetwork: true, version: 6),
      );
      await settle();
      expect(source.downloadCalls, isEmpty);
    });
  });

  group('qué audio guardado se borra', () {
    test('el de lo retirado de la biblioteca, solo con el catálogo de la web; con la copia guardada, nada', () async {
      source.kept.addAll({'Sa': [1], 'Sb': [2]});
      source.fromNetwork = false;
      final library = build();
      await library.load();
      expect(source.kept.keys, ['Sa', 'Sb'], reason: 'sin red, el catálogo puede ser viejo');
      source.fromNetwork = true;
      await library.load();
      expect(source.kept.keys, ['Sa']);
    });

    test('sin conexión, pasar a otra canción tampoco borra lo que no sale en la copia guardada', () async {
      source.kept.addAll({'Sa': [1], 'Sb': [2]});
      source.fromNetwork = false;
      final playback = FakePlaybackPort();
      final library = build(playback: playback);
      await library.load();
      playback.cue([a], 0);
      await settle();
      expect(source.kept.keys, ['Sa', 'Sb']);
    });

    test('un catálogo vacío no es que se haya retirado todo: no se borra nada', () async {
      source.kept.addAll({'Sa': [1], 'Sb': [2]});
      source.songs = const [];
      final library = build();
      await library.load();
      expect(source.kept.keys, ['Sa', 'Sb']);
    });
  });

  group('«Me gusta» y listas sueltan solo lo que de verdad se ha retirado, porque no vuelve solo', () {
    final mine = fakeSong('L0123456789abcdef');
    late MemoryCollectionsRepository saved;
    late _Phone phone;

    /// Cableado como en main.dart.
    Future<LibraryController> withFavorites() async {
      phone = _Phone([mine]);
      saved = MemoryCollectionsRepository(Collections(favorites: ['Sa', 'Sb', mine.id]));
      final collections = CollectionsController(repository: saved);
      await collections.load();
      final library = LibraryController(
        source: source,
        playback: FakePlaybackPort(),
        local: phone,
        onCatalogRefreshed: (ids) => unawaited(collections.pruneOrphans(ids)),
      );
      addTearDown(library.dispose);
      return library;
    }

    test('la que han quitado de la biblioteca se suelta, llegue como llegue el catálogo; la de este teléfono, no', () async {
      source.songs = [a, b];
      final library = await withFavorites();
      await library.load();
      expect(saved.stored.favorites, ['Sa', 'Sb', mine.id]);
      library.applyRemoteCatalog(
        LibraryData(songs: [b], folders: const [], fromNetwork: true, version: 6),
      );
      await settle();
      expect(saved.stored.favorites, ['Sb', mine.id]);
      source
        ..songs = [a]
        ..version = 7;
      await library.load();
      await settle();
      expect(saved.stored.favorites, [mine.id]);
    });

    test('si el tiempo real contesta antes de haber leído lo que hay en este teléfono, no se suelta nada', () async {
      source.songs = [a, b];
      final library = await withFavorites();
      library.applyRemoteCatalog(
        LibraryData(songs: [a, b], folders: const [], fromNetwork: true, version: 5),
      );
      await settle();
      expect(saved.stored.favorites, ['Sa', 'Sb', mine.id]);
    });

    test('ni con un catálogo vacío, ni si no se puede leer lo de este teléfono', () async {
      source.songs = const [];
      final library = await withFavorites();
      await library.load();
      await settle();
      expect(saved.stored.favorites, ['Sa', 'Sb', mine.id]);

      final other = await withFavorites();
      phone.broken = true;
      source.songs = [a];
      await other.load();
      await settle();
      expect(saved.stored.favorites, ['Sa', 'Sb', mine.id]);
      phone.broken = false;
      await other.load();
      await settle();
      expect(saved.stored.favorites, ['Sa', mine.id]);
    });

    test('si lo de este teléfono deja de poder leerse, sigue a la vista', () async {
      final library = await withFavorites();
      await library.load();
      phone.broken = true;
      await library.load();
      expect(idsOf(library), ['Sa', mine.id]);
    });
  });

  group('publicar desde este teléfono', () {
    late Directory work;
    late FakeWorker worker;
    late FakePollTimer timers;
    late FakePlaybackPort playback;

    setUp(() async {
      work = await Directory.systemTemp.createTemp('biblioteca_publicar');
      worker = FakeWorker();
      timers = FakePollTimer();
      playback = FakePlaybackPort();
    });
    tearDown(() => work.delete(recursive: true));

    LibraryController phoneLibrary({bool offline = false}) {
      final auth = MemoryAuth();
      return LibraryController(
        source: source,
        playback: playback,
        offline: _Offline(offline),
        uploader: SharedUploader(
          client: worker.client,
          converter: TitleConverter(),
          hasConnection: () async => true,
          workDir: () async => Directory('${work.path}/tmp'),
          retryDelay: Duration.zero,
          random: Random(1),
          authStore: auth,
        ),
        uploadsStore: UploadsStore(root: () async => Directory('${work.path}/subidas')),
        pollTimer: timers.call,
        workerCatalog: WorkerCatalogClient(
          auth: auth,
          client: worker.client,
          routes: ApiRoutes(base: 'https://worker.test'),
          delay: (_) async {},
        ),
      );
    }

    /// Sube «Vals» y espera a que la biblioteca acabe con ella.
    Future<UploadEntry> uploadVals(LibraryController library) async {
      await library.uploadShared([
        const PickedAudioFile(name: 'Vals.mp3', path: '/origen/Vals.mp3'),
      ]);
      await library.uploads.idle();
      await settle();
      return library.uploads.entries.single;
    }

    test('publicada y sin red para leer el catálogo que la trae, «Reproducir» la hace sonar', () async {
      final library = phoneLibrary();
      await library.ensureLoaded();
      final entry = await uploadVals(library);
      expect(entry.stage, UploadStage.published);
      source.fromNetwork = false;
      await library.playUpload(entry.key);
      expect(playback.nowPlaying.value.title, 'Vals');
      library.dispose();
    });

    test('ya estaba, con otra grabación: se baja la de la biblioteca, para que suene aquí también sin conexión', () async {
      worker.onPublish = (_) => FakeWorker.json(409, {
        'ok': false,
        'code': 'duplicate',
        'error': 'Ya existía.',
        'existing': {'id': 'Sb', 'title': 'Vals', 'artist': ''},
        'same_content': false,
      });
      source.songs = [a, b];
      final library = phoneLibrary();
      await library.ensureLoaded();
      await uploadVals(library);
      expect(source.downloadCalls.single.map((song) => song.id), ['Sb']);
      expect(source.kept, isEmpty, reason: 'lo que se subió no es lo que suena en la biblioteca');
      library.dispose();
    });

    test('si no se puede bajar, la canción sigue ahí', () async {
      worker.onPublish = (_) => FakeWorker.json(409, {
        'ok': false,
        'code': 'duplicate',
        'error': 'Ya existía.',
        'existing': {'id': 'Sb', 'title': 'Vals', 'artist': ''},
      });
      source
        ..songs = [a, b]
        ..downloadErrors.add(const SocketException('sin red'));
      final library = phoneLibrary();
      await library.ensureLoaded();
      final entry = await uploadVals(library);
      expect(source.downloadErrors, isEmpty);
      expect(entry.stage, UploadStage.published);
      expect(idsOf(library), ['Sa', 'Sb']);
      library.dispose();
    });

    test('con «escuchar sin conexión», lo de otros que llega con esa lectura también se guarda', () async {
      final library = phoneLibrary(offline: true);
      await library.ensureLoaded();
      await settle();
      source.downloadCalls.clear();
      source.songs = [a, b];
      await uploadVals(library);
      expect(source.downloadCalls.expand((songs) => songs).map((song) => song.id), contains('Sb'));
      library.dispose();
    });

    test('la canción queda guardada y a la vista aunque el catálogo que se lee después sea de justo antes', () async {
      final library = phoneLibrary();
      await library.ensureLoaded();
      final loads = source.loads;
      await uploadVals(library);

      final id = library.uploads.entries.single.publishedId!;
      expect(source.loads, loads + 2, reason: 'el primero no la traía: puede ser de justo antes');
      expect(source.kept[id], utf8.encode('opus de Vals'), reason: 'suena sin pedir nada a la red');
      expect(library.songs.map((song) => song.title), contains('Vals'), reason: 'no desaparece mientras tanto');

      // Llega el catálogo que ya la trae: una sola fila, la pública, y su audio sigue guardado.
      Song published(String title) => Song(
        id: id,
        title: title,
        artist: '',
        year: null,
        tags: const [],
        folderId: null,
        durationS: 7,
        license: '',
        audio: 'audio/$id.opus',
      );
      source
        ..songs = [a, published('Vals')]
        ..version = 6;
      await library.load();
      expect(idsOf(library), ['Sa', id]);
      expect(source.kept.keys, [id]);
      expect(source.downloadCalls, isEmpty, reason: 'es el mismo fichero: no se baja lo que se acaba de subir');

      // Y al medio minuto la fila «Publicada» se va sola de la lista de subidas, sin cerrar la app.
      expect(library.uploads.summary, '1 de 1 publicada');
      expect(timers.active.single.period, kPublishedLinger);
      timers.fire();
      expect(library.uploads.entries, isEmpty);
      expect(idsOf(library), ['Sa', id]);

      // Alguien la elimina de la biblioteca: entonces sí se va del teléfono.
      source
        ..songs = [a]
        ..version = 7;
      await library.load();
      expect(idsOf(library), ['Sa']);
      expect(source.kept, isEmpty);
      library.dispose();
    });
  });
}
