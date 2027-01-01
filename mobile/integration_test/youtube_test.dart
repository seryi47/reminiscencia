// «Escuchar» e importar con YouTube de verdad, en un Android y sin ningún conversor: como con el ordenador apagado (ADR-0063). No
// publica nada en la biblioteca de todos, porque el Worker es el local. Depende de YouTube, así que se lanza a mano: antes de
// publicar una APK que toque esto, o si deja de funcionar.
//
//   node scripts/servidor_local.mjs --puerto=8787          (desde la raíz del repositorio; se deja en marcha)
//   adb reverse tcp:8787 tcp:8787
//   flutter test integration_test/youtube_test.dart -d <dispositivo>

import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:reminiscencia/collections_controller.dart';
import 'package:reminiscencia/local_audio.dart';
import 'package:reminiscencia/playback.dart';
import 'package:reminiscencia/services.dart';
import 'package:reminiscencia/settings_store.dart';
import 'package:reminiscencia/ui/youtube_results.dart';
import 'package:reminiscencia/youtube_direct.dart';
import 'package:reminiscencia/youtube_foreground.dart';
import 'package:reminiscencia/youtube_importer.dart';
import 'package:reminiscencia/youtube_imports_store.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../test/support/fakes.dart' show MemoryCollectionsRepository;
import 'support/prueba_en_telefono.dart';
import 'support/telefono.dart';

YoutubeSearchResult _video(String id, String title, String artist, int seconds) => YoutubeSearchResult(
  id: id,
  url: 'https://www.youtube.com/watch?v=$id',
  title: title,
  artist: artist,
  durationS: seconds,
);

// Llevan años en YouTube. De las cuatro, el servidor solo conseguía bajar una.
final _first = _video('kJQP7kiw5Fk', 'Luis Fonsi - Despacito ft. Daddy Yankee', 'Luis Fonsi', 282);
final _others = [
  _video('fJ9rUzIMcZQ', 'Queen – Bohemian Rhapsody (Official Video Remastered)', 'Queen Official', 360),
  _video('9bZkp7q19f0', 'PSY - GANGNAM STYLE(강남스타일) M/V', 'officialpsy', 253),
  _video('hT_nvWreIhg', 'OneRepublic - Counting Stars', 'OneRepublic', 284),
];

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  initYoutubeForegroundTask();

  late Directory home;
  late Phone phone;
  late AppServices services;
  late YoutubeDownloads downloads;
  late YoutubeImporter importer;

  void onPhone(String name, Future<void> Function() body) => phoneTest(name, () async {
    SharedPreferences.setMockInitialValues({});
    home = await (await getTemporaryDirectory()).createTemp('youtube');
    phone = await Phone.open(home);
    importer = YoutubeImporter(
      client: phone.network,
      base: Uri.parse('$kLocalWorker/'),
      converterBase: Uri.parse('$kLocalWorker/api/youtube/'),
      tempDir: () async => home,
      direct: YoutubeDirect(client: phone.network, published: Uri.parse('$kLocalWorker/youtube-app.json')),
    );
    services = AppServices(
      library: phone.library,
      playback: phone.player,
      collections: CollectionsController(repository: MemoryCollectionsRepository()),
      settings: SettingsController(),
      youtube: importer,
    );
    downloads = YoutubeDownloads(store: YoutubeImportsStore(root: () async => home));
    try {
      await body();
      expect(phone.network.log.where((line) => line.contains('/api/youtube/convert')), isEmpty, reason: 'al servidor no se le pide que la baje');
    } finally {
      await phone.close();
      await home.delete(recursive: true);
    }
  }, timeout: const Duration(minutes: 4));

  /// El título con el que se publica, sin adornos (ADR-0056).
  bool published(String title) => phone.library.songs.any((song) => !song.provisional && song.title.contains(title));

  onPhone('«Escuchar»: suena en unos segundos, entera, y queda publicada', () async {
    final watch = Stopwatch()..start();
    await downloads.listen(services, _first);
    bool sounding(Duration from) =>
        phone.player.nowPlaying.value.songId == youtubeSongId(_first.id) &&
        phone.player.player.playing &&
        phone.player.player.position > from;
    await phone.until('suena', () => sounding(Duration.zero));
    debugPrint('PRUEBA · del toque a que suena: ${watch.elapsedMilliseconds} ms');
    await phone.until('avanza', () => sounding(const Duration(seconds: 3)));
    await phone.until('publicada', () => published('Despacito'), within: const Duration(seconds: 90));
    debugPrint('PRUEBA · del toque a que está publicada: ${watch.elapsedMilliseconds} ms');
    // Sigue sonando el mismo fichero: se puede ir al final y pasa sola a la biblioteca.
    await phone.player.seek(const Duration(seconds: 276));
    await phone.until('suena el final', () => sounding(const Duration(seconds: 277)));
    await phone.until('sigue con la biblioteca', () => phone.player.nowPlaying.value.songId != youtubeSongId(_first.id), within: const Duration(seconds: 20));
    expect(phone.player.playbackError.value, isNull);
    final song = phone.library.songs.firstWhere((song) => song.title.contains('Despacito'));
    expect(song.durationS, closeTo(281, 2));
  });

  onPhone('«Escuchar» cuando YouTube solo da el primer minuto: cambia de visitante y no se nota', () async {
    // Le pasa a 4 de cada 10. Aquí, a los tres primeros, aunque YouTube se lo diera todo.
    var visitors = 0;
    phone.network.refuses = (request) {
      if (request.url.path.endsWith('/visitor_id')) visitors++;
      final last = int.tryParse(request.headers['Range']?.split('-').last ?? '') ?? 0;
      return visitors <= 3 && last > 1000000;
    };
    final video = _others.last;
    await downloads.listen(services, video);
    bool sounding(Duration from) =>
        phone.player.nowPlaying.value.songId == youtubeSongId(video.id) &&
        phone.player.player.playing &&
        phone.player.player.position > from;
    await phone.until('suena', () => sounding(Duration.zero));
    await phone.player.seek(const Duration(seconds: 26)); // el primer trozo llega hasta el 32, más o menos
    await phone.until('suena desde el 26', () => sounding(const Duration(seconds: 26)));
    final watch = Stopwatch()..start();
    final from = phone.player.player.position;
    await phone.until('pasa del primer trozo', () => sounding(const Duration(seconds: 38)));
    expect(watch.elapsed - (phone.player.player.position - from), lessThan(const Duration(seconds: 1)), reason: 'sin pararse');
    expect(visitors, greaterThan(3));
    await phone.until('publicada', () => published('Counting Stars'), within: const Duration(seconds: 60));
    expect(phone.player.playbackError.value, isNull);
  });

  onPhone('importar varias de una vez: entran todas', () async {
    final watch = Stopwatch()..start();
    final audios = await importer.importTracks([
      for (final video in _others)
        YoutubeTrack(url: video.url, title: video.title, artist: video.artist, expectedDurationS: video.durationS.toDouble()),
    ]);
    debugPrint('PRUEBA · bajar ${audios.length} canciones: ${watch.elapsedMilliseconds} ms');
    expect(audios, hasLength(_others.length));
    await phone.library.uploadShared([
      for (final audio in audios) PickedAudioFile(name: audio.name, path: audio.path, artist: audio.track.artist),
    ]);
    await phone.library.uploads.idle();
    await phone.until(
      'publicadas',
      () => published('Bohemian Rhapsody') && published('GANGNAM STYLE') && published('Counting Stars'),
      within: const Duration(seconds: 60),
    );
  });

  tearDownAll(() => expect(strayErrors, isEmpty));
}
