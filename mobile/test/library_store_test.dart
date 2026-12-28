import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/api_config.dart';
import 'package:reminiscencia/auth_store.dart';
import 'package:reminiscencia/library_store.dart';
import 'package:reminiscencia/song.dart';
import 'package:reminiscencia/worker_catalog_client.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Comprueba que [LibraryStore.load] usa el nuevo flujo del Worker (ADR-0052) y, si hay ETag, puede recibir 304.

final ApiRoutes _fakeRoutes = ApiRoutes(base: 'https://worker.test');

Directory _tempRoot(Directory base) {
  final root = Directory('${base.path}/biblioteca');
  root.createSync(recursive: true);
  return root;
}

void main() {
  late Directory tmp;

  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    tmp = Directory.systemTemp.createTempSync('reminiscencia-library-test-');
  });
  tearDown(() {
    if (tmp.existsSync()) tmp.deleteSync(recursive: true);
  });

  test('load lee /api/catalogo/latest del Worker y expone la versión', () async {
    final client = MockClient((request) async {
      expect(request.url.path, '/api/catalogo/latest');
      return http.Response(
        jsonEncode({
          'version': 3,
          'updated_at': '2026-11-26T00:00:00Z',
          'folders': [
            {'id': 'F1', 'name': 'Álbum 1', 'parent_id': null},
          ],
          'songs': [
            {
              'id': 'S1',
              'title': 'Canción 1',
              'artist': 'Artista',
              'year': 1925,
              'tags': ['jazz'],
              'folder_id': 'F1',
              'duration_s': 100.0,
              'license': 'PD',
              'audio': 'audio/S1.opus',
            },
          ],
        }),
        200,
        headers: {
          'content-type': 'application/json',
          'etag': 'W/"v3"',
        },
      );
    });
    final store = LibraryStore(
      root: () async => _tempRoot(tmp),
      client: client,
      catalogClient: WorkerCatalogClient(
        auth: SharedPreferencesAuthStore(),
        client: client,
        routes: _fakeRoutes,
      ),
    );
    final data = await store.load();
    expect(data.version, 3);
    expect(data.fromNetwork, isTrue);
    expect(data.songs.single.id, 'S1');
    expect(data.folders.single.name, 'Álbum 1');
    // Guardó la copia local.
    final cached = File('${tmp.path}/biblioteca/catalog.json');
    expect(await cached.exists(), isTrue);
  });

  test('304 reusa la copia local persistida entre llamadas', () async {
    var calls = 0;
    final client = MockClient((request) async {
      calls++;
      if (calls == 1) {
        return http.Response(
          jsonEncode({
            'version': 5,
            'updated_at': 'x',
            'folders': [],
            'songs': [
              {
                'id': 'S2',
                'title': 'Otra',
                'artist': '',
                'year': null,
                'tags': [],
                'folder_id': null,
                'duration_s': 10.0,
                'license': 'PD',
                'audio': 'audio/S2.opus',
              },
            ],
          }),
          200,
          headers: {
            'content-type': 'application/json',
            'etag': 'W/"v5"',
          },
        );
      }
      expect(request.headers['If-None-Match'], 'W/"v5"');
      return http.Response('', 304);
    });
    final storeOne = LibraryStore(
      root: () async => _tempRoot(tmp),
      client: client,
      catalogClient: WorkerCatalogClient(
        auth: SharedPreferencesAuthStore(),
        client: client,
        routes: _fakeRoutes,
      ),
    );
    final first = await storeOne.load();
    expect(first.version, 5);
    expect(first.songs.length, 1);

    // Segundo arranque: nueva instancia reusa la copia local (ETag persistido).
    final storeTwo = LibraryStore(
      root: () async => _tempRoot(tmp),
      client: client,
      catalogClient: WorkerCatalogClient(
        auth: SharedPreferencesAuthStore(),
        client: client,
        routes: _fakeRoutes,
      ),
    );
    final second = await storeTwo.load();
    expect(second.version, 5);
    expect(second.songs.length, 1);
    expect(calls, 2);
  });

  test('si el Worker da 503, cae al flujo antiguo con data/songs.json', () async {
    var step = 0;
    final client = MockClient((request) async {
      step++;
      final path = request.url.path;
      if (path == '/api/catalogo/latest') {
        return http.Response(
          jsonEncode({'ok': false}),
          503,
          headers: {'content-type': 'application/json'},
        );
      }
      if (path.endsWith('/data/songs.json')) {
        return http.Response(
          jsonEncode([
            {
              'id': 'S9',
              'title': 'Antiguo',
              'artist': '',
              'year': null,
              'tags': [],
              'folder_id': null,
              'duration_s': 42.0,
              'license': 'PD',
              'audio': 'audio/S9.opus',
            },
          ]),
          200,
          headers: {'content-type': 'application/json'},
        );
      }
      if (path.endsWith('/data/folders.json')) {
        return http.Response('[]', 200);
      }
      if (path.endsWith('/portadas.json') || path.endsWith('/portadas/index.json')) {
        return http.Response('{}', 404);
      }
      return http.Response('no', 404);
    });
    final store = LibraryStore(
      root: () async => _tempRoot(tmp),
      client: client,
      catalogClient: WorkerCatalogClient(
        auth: SharedPreferencesAuthStore(),
        client: client,
        routes: _fakeRoutes,
      ),
    );
    final data = await store.load();
    // Vino del flujo antiguo → versión 0.
    expect(data.version, 0);
    expect(data.songs.single.id, 'S9');
    expect(step, greaterThan(1));
  });

  test('loadSaved prefiere catalog.json si ya existe', () async {
    final root = _tempRoot(tmp);
    await File('${root.path}/catalog.json').writeAsString(jsonEncode({
      'version': 11,
      'folders': [],
      'songs': [
        {
          'id': 'S11',
          'title': 'Guardada',
          'artist': '',
          'year': null,
          'tags': [],
          'folder_id': null,
          'duration_s': 60.0,
          'license': 'PD',
          'audio': 'audio/S11.opus',
        },
      ],
    }));
    final store = LibraryStore(
      root: () async => root,
      client: MockClient((_) async => http.Response('no', 500)),
      catalogClient: WorkerCatalogClient(
        auth: SharedPreferencesAuthStore(),
        client: MockClient((_) async => http.Response('no', 500)),
        routes: _fakeRoutes,
      ),
    );
    final saved = await store.loadSaved();
    expect(saved, isNotNull);
    expect(saved!.version, 11);
    expect(saved.fromNetwork, isFalse);
    expect(saved.songs.single.title, 'Guardada');
  });

  // ADR-0053: cuando el recortador de audio reemplaza el .opus en R2 y cambia la URL de `song.audio`
  // (`audio/<id>.opus` → `audio/<id>.opus?v=<sha256[:8]>`), la APK debe borrar el .opus local cacheado
  // para esa canción. Si no, el reproductor servirá el audio viejo del disco y el recorte no llegará
  // al usuario hasta reinstalar la app.
  test('al sincronizar un catálogo nuevo, invalida el audio cacheado de las canciones cuyo audio cambió', () async {
    final root = _tempRoot(tmp);
    // Catálogo anterior y audio local cacheado previamente.
    final oldCatalog = {
      'version': 10,
      'folders': [],
      'songs': [
        {'id': 'S1', 'title': 'Intacta', 'artist': '', 'year': null, 'tags': [], 'folder_id': null,
         'duration_s': 100.0, 'license': 'PD', 'audio': 'audio/S1.opus'},
        {'id': 'S2', 'title': 'Recortada', 'artist': '', 'year': null, 'tags': [], 'folder_id': null,
         'duration_s': 100.0, 'license': 'PD', 'audio': 'audio/S2.opus'},
      ],
    };
    await File('${root.path}/catalog.json').writeAsString(jsonEncode(oldCatalog));
    final audioDir = Directory('${root.path}/audio')..createSync(recursive: true);
    final s1Opus = File('${audioDir.path}/S1.opus')..writeAsStringSync('viejo-s1');
    final s2Opus = File('${audioDir.path}/S2.opus')..writeAsStringSync('viejo-s2');
    expect(await s1Opus.exists(), isTrue);
    expect(await s2Opus.exists(), isTrue);

    // Catálogo nuevo: S1 no cambia, S2 tiene `?v=` nuevo (recortada).
    final newCatalog = {
      'version': 11,
      'updated_at': 'x',
      'folders': [],
      'songs': [
        {'id': 'S1', 'title': 'Intacta', 'artist': '', 'year': null, 'tags': [], 'folder_id': null,
         'duration_s': 100.0, 'license': 'PD', 'audio': 'audio/S1.opus'},
        {'id': 'S2', 'title': 'Recortada', 'artist': '', 'year': null, 'tags': [], 'folder_id': null,
         'duration_s': 85.0, 'license': 'PD', 'audio': 'audio/S2.opus?v=abc12345'},
      ],
    };
    final client = MockClient((request) async {
      expect(request.url.path, '/api/catalogo/latest');
      return http.Response(
        jsonEncode(newCatalog),
        200,
        headers: {'content-type': 'application/json', 'etag': 'W/"v11"'},
      );
    });
    final store = LibraryStore(
      root: () async => root,
      client: client,
      catalogClient: WorkerCatalogClient(
        auth: SharedPreferencesAuthStore(),
        client: client,
        routes: _fakeRoutes,
      ),
    );
    await store.load();

    // S1 intacta en disco (no ha cambiado su audio), S2 borrada (debe re-descargarse).
    expect(await s1Opus.exists(), isTrue, reason: 'canción no modificada: su audio local se preserva');
    expect(await s2Opus.exists(), isFalse, reason: 'canción recortada: el audio local se invalida');
  });

  // ADR-0053: el flujo antiguo (data/songs.json) también debe invalidar audio cacheado al cambiar la URL.
  // Edge case: solo se activa cuando el Worker da 503 y se cae al fallback antiguo; cubrirlo evita que una
  // canción recortada siga sonando desactualizada si el Worker está caído justo durante el sync.
  test('flujo antiguo (songs.json): invalida audio cacheado cuando cambia la URL (fallback 503)', () async {
    final root = _tempRoot(tmp);
    // Estado anterior: songs.json con S1 intacta y S2 con URL original, audios cacheados.
    final oldSongs = [
      {'id': 'S1', 'title': 'Intacta', 'artist': '', 'year': null, 'tags': [], 'folder_id': null,
       'duration_s': 100.0, 'license': 'PD', 'audio': 'audio/S1.opus'},
      {'id': 'S2', 'title': 'Recortada', 'artist': '', 'year': null, 'tags': [], 'folder_id': null,
       'duration_s': 100.0, 'license': 'PD', 'audio': 'audio/S2.opus'},
    ];
    await File('${root.path}/songs.json').writeAsString(jsonEncode(oldSongs));
    final audioDir = Directory('${root.path}/audio')..createSync(recursive: true);
    final s1Opus = File('${audioDir.path}/S1.opus')..writeAsStringSync('viejo-s1');
    final s2Opus = File('${audioDir.path}/S2.opus')..writeAsStringSync('viejo-s2');

    // Worker da 503 → cae al flujo antiguo. Nuevo songs.json con S2 recortada.
    final newSongs = [
      {'id': 'S1', 'title': 'Intacta', 'artist': '', 'year': null, 'tags': [], 'folder_id': null,
       'duration_s': 100.0, 'license': 'PD', 'audio': 'audio/S1.opus'},
      {'id': 'S2', 'title': 'Recortada', 'artist': '', 'year': null, 'tags': [], 'folder_id': null,
       'duration_s': 85.0, 'license': 'PD', 'audio': 'audio/S2.opus?v=abc12345'},
    ];
    final client = MockClient((request) async {
      final path = request.url.path;
      if (path == '/api/catalogo/latest') {
        return http.Response(jsonEncode({'ok': false}), 503);
      }
      if (path.endsWith('/data/songs.json')) {
        return http.Response(jsonEncode(newSongs), 200);
      }
      if (path.endsWith('/data/folders.json')) {
        return http.Response('[]', 200);
      }
      return http.Response('no', 404);
    });
    final store = LibraryStore(
      root: () async => root,
      client: client,
      catalogClient: WorkerCatalogClient(
        auth: SharedPreferencesAuthStore(),
        client: client,
        routes: _fakeRoutes,
      ),
    );
    await store.load();

    expect(await s1Opus.exists(), isTrue, reason: 'S1 sin cambio: se preserva');
    expect(await s2Opus.exists(), isFalse, reason: 'S2 recortada (URL cambió): se invalida también en el flujo antiguo');
  });

  Map<String, Object?> songJson(String id, {String title = 'Canción', num durationS = 10}) => {
    'id': id,
    'title': title,
    'artist': '',
    'year': null,
    'tags': const <String>[],
    'folder_id': null,
    'duration_s': durationS,
    'license': 'PD',
    'audio': 'audio/$id.opus',
  };

  CatalogLatest catalogOf(int version, List<Map<String, Object?>> songs) => CatalogLatest(
    body: {'version': version, 'folders': const <Object>[], 'songs': songs},
    etag: 'W/"v$version"',
  );

  LibraryStore storeWith(http.Client client) => LibraryStore(
    root: () async => _tempRoot(tmp),
    client: client,
    routes: _fakeRoutes,
    catalogClient: WorkerCatalogClient(
      auth: SharedPreferencesAuthStore(),
      client: client,
      routes: _fakeRoutes,
    ),
  );

  final noNetwork = MockClient((_) async => throw const SocketException('sin red'));

  group('la copia del catálogo (ADR-0059)', () {
    test('una lectura lenta no pisa con el catálogo de antes al que llegó en tiempo real', () async {
      final reply = Completer<http.Response>();
      final store = storeWith(MockClient((_) => reply.future));
      final reading = store.load();
      await store.applyRemote(catalogOf(6, [songJson('Sa'), songJson('Sb')]));
      reply.complete(
        http.Response.bytes(
          utf8.encode(jsonEncode(catalogOf(5, [songJson('Sa')]).body)),
          200,
          headers: {'etag': 'W/"v5"'},
        ),
      );
      final read = await reading;
      expect(read.fromNetwork, isTrue, reason: 'la lectura llegó bien: no es la copia de cuando falla la red');
      expect(read.version, 6);
      expect(read.songs.map((song) => song.id), ['Sa', 'Sb']);

      final reopened = await storeWith(noNetwork).load();
      expect(reopened.version, 6, reason: 'al abrir la app sin conexión sigue estando la nueva');
      expect(reopened.fromNetwork, isFalse);
    });

    test('dos que llegan a la vez se guardan de uno en uno: queda el más nuevo, sea cual sea el orden', () async {
      for (final order in [[5, 6], [6, 5]]) {
        final store = storeWith(noNetwork);
        final results = await Future.wait([
          for (final version in order)
            store.applyRemote(catalogOf(version, [songJson('S$version')])),
        ]);
        expect(results.last.version, 6, reason: 'orden $order');
        final saved = await storeWith(noNetwork).loadSaved();
        expect(saved!.version, 6, reason: 'orden $order');
        expect(saved.songs.single.id, 'S6');
      }
    });

    test('uno que la app no entiende no sustituye al último bueno', () async {
      final store = storeWith(noNetwork);
      await store.applyRemote(catalogOf(5, [songJson('Sa')]));
      final broken = songJson('Sb')..['title'] = 42;
      await expectLater(store.applyRemote(catalogOf(6, [broken])), throwsA(anything));
      final saved = await storeWith(noNetwork).loadSaved();
      expect(saved!.version, 5);
      // Y el fallo no deja atascadas las siguientes escrituras.
      expect((await store.applyRemote(catalogOf(7, [songJson('Sc')]))).version, 7);
    });

    test('se escribe aparte: un cierre a medias deja la copia de antes', () async {
      final store = storeWith(noNetwork);
      await store.applyRemote(catalogOf(5, [songJson('Sa')]));
      final root = _tempRoot(tmp);
      // Lo que queda si el sistema cierra la app mientras se escribe la versión 6.
      await File('${root.path}/catalog.json.tmp').writeAsString('{"version":6,"son');
      expect((await storeWith(noNetwork).loadSaved())!.version, 5);
      await store.applyRemote(catalogOf(6, [songJson('Sb')]));
      expect((await storeWith(noNetwork).loadSaved())!.version, 6);
      expect(await File('${root.path}/catalog.json.tmp').exists(), isFalse);
    });
  });

  group('el audio de lo que se sube desde este teléfono (ADR-0059)', () {
    late File mine;
    Future<List<String>> files() async => [
      await for (final entity in Directory('${_tempRoot(tmp).path}/audio').list())
        entity.uri.pathSegments.last,
    ]..sort();

    setUp(() async => mine = await File('${tmp.path}/mia.opus').writeAsString('mi audio'));

    test('queda guardado como si se hubiera descargado, y el original no se toca', () async {
      final store = storeWith(noNetwork);
      await store.keepAudio('Sa', mine);
      expect(await store.cachedAudioIds(), {'Sa'});
      expect(await files(), ['Sa.opus'], reason: 'sin restos a medias');
      expect(await File('${_tempRoot(tmp).path}/audio/Sa.opus').readAsString(), 'mi audio');
      expect(await mine.readAsString(), 'mi audio');
    });

    test('si ya estaba guardado, se deja el que hay', () async {
      final store = storeWith(noNetwork);
      await store.keepAudio('Sa', mine);
      await mine.writeAsString('otro');
      await store.keepAudio('Sa', mine);
      expect(await File('${_tempRoot(tmp).path}/audio/Sa.opus').readAsString(), 'mi audio');
    });

    test('las canciones que solo están en este teléfono no van con las de la web', () async {
      final store = storeWith(noNetwork);
      await store.keepAudio('L0123456789abcdef', mine);
      expect(await store.cachedAudioIds(), isEmpty);
    });

    test('si no se puede copiar, falla sin dejar un fichero a medias', () async {
      final store = storeWith(noNetwork);
      await expectLater(
        store.keepAudio('Sa', File('${tmp.path}/no-existe.opus')),
        throwsA(isA<FileSystemException>()),
      );
      expect(await files(), isEmpty);
    });
  });

  test('sincronizar no borra la canción que se está guardando mientras suena; lo de otra sesión, sí', () async {
    final audio = Directory('${_tempRoot(tmp).path}/audio')..createSync(recursive: true);
    final old = File('${audio.path}/Sviejo.opus.part')..writeAsStringSync('a medias');
    old.setLastModifiedSync(DateTime.now().subtract(const Duration(minutes: 5)));
    final store = storeWith(noNetwork);
    // El reproductor empieza a guardar la que suena con la app ya abierta.
    final current = File('${audio.path}/Sa.opus.part')..writeAsStringSync('lo que va llegando');
    await store.downloadAll(const [], (_, _) {});
    expect(await current.exists(), isTrue);
    expect(await old.exists(), isFalse);
  });

  group('preguntar por qué no suena una canción', () {
    final song = Song.fromJson(songJson('Sa').cast<String, dynamic>());

    test('da el código de la biblioteca, sin bajar el audio', () async {
      final asked = <String>[];
      var status = 404;
      final store = storeWith(
        MockClient((request) async {
          asked.add('${request.method} ${request.url}');
          return http.Response('', status);
        }),
      );
      expect(await store.probeAudio(song), 404);
      status = 200;
      expect(await store.probeAudio(song), 200);
      expect(asked, [
        'HEAD https://worker.test/audio/Sa.opus',
        'HEAD https://worker.test/audio/Sa.opus',
      ]);
    });

    test('sin respuesta no se inventa nada', () async {
      expect(await storeWith(noNetwork).probeAudio(song), isNull);
    });
  });
}
