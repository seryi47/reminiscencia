import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/song.dart';
import 'package:reminiscencia/ui/youtube_results.dart';
import 'package:reminiscencia/youtube_foreground.dart' as fg;
import 'package:reminiscencia/youtube_importer.dart';
import 'package:reminiscencia/youtube_imports_store.dart';

import 'support/fakes.dart';

const _result = YoutubeSearchResult(
  id: 'abcdefghijk',
  url: 'https://www.youtube.com/watch?v=abcdefghijk',
  title: 'Nuestra canción',
  artist: 'La Raíz',
  durationS: 213,
);

Future<void> _tick() => Future<void>.delayed(const Duration(milliseconds: 20));

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory tmp;
  late YoutubeImportsStore store;

  setUp(() async {
    // 2026-12-20: stub WakeLock + Foreground Service para que no llamen al plugin nativo
    // (MissingPluginException en el binding de pruebas).
    wakelockToggle = (_) async {};
    fg.startYoutubeForegroundTask = () async {};
    fg.stopYoutubeForegroundTask = () async {};
    tmp = await Directory.systemTemp.createTemp('yt-bg-download');
    store = YoutubeImportsStore(root: () async => tmp);
  });

  tearDown(() async {
    // El índice se escribe por detrás: borrar la carpeta con una escritura a medias fallaba de vez en cuando. Esta espera su turno.
    await store.write(const []);
    await tmp.delete(recursive: true);
  });

  test('mientras descarga, la importación queda guardada en disco (sobreviviría a un cierre)', () async {
    final release = Completer<http.Response>();
    final importer = YoutubeImporter(
      client: MockClient((request) {
        // La playlist se cuelga: simula que el sistema cierra la app a media descarga.
        if (request.url.path == '/api/youtube/playlist') return release.future;
        return Future.value(http.Response('{}', 500));
      }),
    );
    final services = buildTestServices(youtube: importer).services;
    final downloads = YoutubeDownloads(store: store);

    unawaited(downloads.start(services, _result));

    // La escritura es best-effort (unawaited): se espera a que termine sondeando, sin depender de un tiempo fijo.
    List<PendingYoutubeImport> saved = const [];
    for (var i = 0; i < 100 && saved.isEmpty; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
      saved = await store.read();
    }

    expect(downloads.of(_result.id).state, YoutubeDownloadState.running);
    expect(saved.map((e) => e.id), [_result.id], reason: 'la importación en curso debe estar en disco');

    // Se libera para que el test no deje trabajo colgado.
    release.complete(http.Response('{"error":"fin"}', 500));
    await _tick();
  });

  test('al abrir la app, restore reanuda las importaciones que quedaron a medias', () async {
    // Como si un cierre anterior hubiera dejado una importación a medias en disco.
    await store.write([PendingYoutubeImport.fromResult(_result)]);

    // Proceso nuevo: instancia nueva (como tras reiniciar la app), importer no disponible para terminar rápido.
    final downloads = YoutubeDownloads(store: store);
    final services = buildTestServices(youtube: null).services;

    await downloads.restore(services);
    await _tick();

    // restore despachó start para la entrada guardada (prueba de que la lee y la reanuda).
    expect(downloads.of(_result.id).state, YoutubeDownloadState.error);
    expect(await store.read(), isEmpty, reason: 'una importación irreanudable se limpia del índice');
  });

  test('restore solo actúa una vez', () async {
    await store.write([PendingYoutubeImport.fromResult(_result)]);
    final downloads = YoutubeDownloads(store: store);
    final services = buildTestServices(youtube: null).services;
    await downloads.restore(services);
    await _tick();
    // Segunda llamada: no vuelve a hacer nada (ya está marcada como reanudada).
    await downloads.restore(services);
    await _tick();
    expect(downloads.of(_result.id).state, YoutubeDownloadState.error);
  });

  test('cuando el proxy falla, la importación deja de estar pendiente (no se reanimaría en bucle)', () async {
    final importer = YoutubeImporter(
      client: MockClient((request) async => http.Response('{"error":"no disponible"}', 500)),
    );
    final services = buildTestServices(youtube: importer).services;
    final downloads = YoutubeDownloads(store: store);

    await downloads.start(services, _result);
    // Margen amplio para runners CI lentos (local pasa en <100 ms).
    for (var i = 0; i < 1500 && downloads.of(_result.id).state != YoutubeDownloadState.error; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }

    expect(downloads.of(_result.id).state, YoutubeDownloadState.error);
    // La limpieza del store es asíncrona tras el error; damos otro margen amplio.
    for (var i = 0; i < 300 && (await store.read()).isNotEmpty; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    expect(await store.read(), isEmpty);
  });

  Future<void> waitState(YoutubeDownloads d, YoutubeDownloadState want) async {
    // Margen amplio para runners CI lentos: 15 s (antes 3 s). Local pasa en <100 ms, sobra.
    for (var i = 0; i < 1500 && d.of(_result.id).state != want; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
  }

  // 2026-12-20: política nueva — `suspend()` ya NO cancela las descargas al pasar la app a segundo
  // plano. El user pidió expresamente que continúen con la pantalla apagada (WakeLock mantiene la
  // CPU despierta). Los dos tests anteriores («suspend pausa», «resume relanza») ya no describen el
  // comportamiento real; se sustituyen por una verificación de que suspend NO interrumpe.
  test('suspend (segundo plano) ya NO pausa la descarga: sigue en curso con WakeLock', () async {
    var gate = Completer<http.Response>();
    final importer = YoutubeImporter(client: MockClient((request) {
      if (request.url.path == '/api/youtube/playlist') return gate.future;
      return Future.value(http.Response('{}', 500));
    }));
    final services = buildTestServices(youtube: importer).services;
    final downloads = YoutubeDownloads(store: store);

    unawaited(downloads.start(services, _result));
    await waitState(downloads, YoutubeDownloadState.running);
    expect(downloads.of(_result.id).state, YoutubeDownloadState.running);

    // Pasar a segundo plano: la descarga NO se cancela; sigue 'running' tras la llamada.
    downloads.suspend();
    await _tick();
    expect(downloads.of(_result.id).state, YoutubeDownloadState.running,
        reason: 'suspend() es no-op desde 2026-12-20; la descarga continúa');

    // Liberar la compuerta: la descarga termina en error (porque el MockClient así lo tiene montado).
    gate.complete(http.Response('{"error":"fin"}', 500));
    await waitState(downloads, YoutubeDownloadState.error);
    await _tick();
  });

  test('restore vuelve a lanzar una descarga que quedó pendiente en disco (sustituye al viejo resume de suspend)', () async {
    var gate = Completer<http.Response>();
    final importer = YoutubeImporter(client: MockClient((request) {
      if (request.url.path == '/api/youtube/playlist') return gate.future;
      return Future.value(http.Response('{}', 500));
    }));
    final services = buildTestServices(youtube: importer).services;
    final downloads = YoutubeDownloads(store: store);

    // Simula estado tras reinicio: índice en disco con una pendiente.
    await store.write([PendingYoutubeImport.fromResult(_result)]);
    await downloads.restore(services);
    await waitState(downloads, YoutubeDownloadState.running);
    expect(downloads.of(_result.id).state, YoutubeDownloadState.running,
        reason: 'restore() desde una pendiente en disco relanza la descarga');

    gate.complete(http.Response('{"error":"fin"}', 500));
    await _tick();
  });

  test(
    'restore descarta la pendiente si la canción ya está en el catálogo (bug 2026-12-22, duplicado al reabrir)',
    () async {
      // Escenario del bug: en una sesión anterior el user pulsó «Descargar» en un resultado YT; la canción se
      // subió y publicó, pero el proceso murió ENTRE `uploadShared` y `_pending.remove`. El índice en disco se
      // quedó con el pending. Al próximo arranque, `restore` NO debe relanzar la descarga porque la canción YA
      // existe en el catálogo cargado — si no, el user vería dos entradas («Pizza Music · 2:43» + «Publicándose…»).
      await store.write([PendingYoutubeImport.fromResult(_result)]);
      final downloads = YoutubeDownloads(store: store);
      // El catálogo trae la misma canción (coincide por título+artista con la pendiente).
      final services = buildTestServices(
        youtube: null,
        songs: const [
          Song(
            id: 'S0000000000000001',
            title: 'Nuestra canción',
            artist: 'La Raíz',
            durationS: 213,
            year: 2010,
            tags: [],
            folderId: null,
            audio: 'audio/S0000000000000001.opus',
            license: 'Creative Commons',
          ),
        ],
      ).services;
      // El controller carga el catálogo de forma perezosa; en el flujo real, home_shell llama
      // ensureLoaded antes de restore. Reproducimos el orden para que `library.songs` esté poblado.
      await services.library.ensureLoaded();

      await downloads.restore(services);
      await _tick();

      expect(
        downloads.of(_result.id).state,
        YoutubeDownloadState.idle,
        reason: 'con la canción ya en el catálogo, restore NO relanza',
      );
      expect(
        await store.read(),
        isEmpty,
        reason: 'y limpia la pendiente del índice para no volver a intentarlo',
      );
    },
  );

  test('cancel detiene la descarga a propósito: idle y fuera de pendientes (no se reanuda)', () async {
    var gate = Completer<http.Response>();
    final importer = YoutubeImporter(client: MockClient((request) {
      if (request.url.path == '/api/youtube/playlist') return gate.future;
      return Future.value(http.Response('{}', 500));
    }));
    final services = buildTestServices(youtube: importer).services;
    final downloads = YoutubeDownloads(store: store);

    unawaited(downloads.start(services, _result));
    await waitState(downloads, YoutubeDownloadState.running);

    downloads.cancel(_result.id);
    gate.complete(http.Response('{"error":"fin"}', 500));
    await waitState(downloads, YoutubeDownloadState.idle);

    expect(downloads.of(_result.id).state, YoutubeDownloadState.idle);
    expect(await store.read(), isEmpty,
        reason: 'cancelada por el usuario: no queda pendiente ni se reanuda');
    await _tick();
  });
}
