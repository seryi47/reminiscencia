// El reproductor de verdad (ExoPlayer, just_audio y su servidor local) en un Android, contra una biblioteca que falla como
// quiere la prueba (ADR-0060). `flutter test` a secas corre en el ordenador con un reproductor simulado; esto no:
//
//   flutter test integration_test/reproductor_test.dart -d <dispositivo>
//
// Instala la versión de depuración, que tiene otro identificador (es.orbitalabs.reminiscencia.pruebas), y la quita al acabar.

import 'dart:async';
import 'dart:io';

import 'package:audio_session/audio_session.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:just_audio/just_audio.dart';
import 'package:path_provider/path_provider.dart';
import 'package:reminiscencia/arriving_audio.dart';
import 'package:reminiscencia/library_store.dart';
import 'package:reminiscencia/network.dart';
import 'package:reminiscencia/playback_plan.dart';
import 'package:reminiscencia/song.dart';
import 'package:reminiscencia/sonidos_audio_handler.dart';

import '../test/support/fake_network.dart';
import 'support/audio_de_prueba.dart';
import 'support/prueba_en_telefono.dart';
import 'support/servidor_con_fallos.dart';

/// La biblioteca de la app, pidiendo el audio a los servidores de la prueba en vez de al Worker y a r2.dev.
class _Store extends LibraryStore {
  _Store(Directory root, this.servers) : super(root: () async => root);

  final List<FaultyServer> servers;

  @override
  List<Uri> audioUris(Song song) => [
    for (final server in servers) server.base.resolve(song.audio),
  ];
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  final audio = <String, Uint8List>{};
  late Directory work;
  late Directory root;
  late FaultyServer main;
  late FaultyServer backup;
  late _Store store;
  late SonidosAudioHandler handler;
  late FakeNetwork network;

  Song song(String id, int seconds) => Song(
    id: id,
    title: id,
    artist: 'Pruebas',
    year: null,
    tags: const [],
    folderId: null,
    durationS: seconds.toDouble(),
    license: '',
    audio: 'audio/$id.opus',
  );
  // Más que los 5 s que Android necesita por delante para empezar a sonar.
  final corta = song('corta', 8);
  final media = song('media', 16);
  final larga = song('larga', 60);
  final otra = song('otra', 60);
  final rota = song('rota', 60);

  Future<Duration> until(
    String what,
    bool Function() ok, {
    Duration within = const Duration(seconds: 10),
  }) => waitUntil(
    what,
    ok,
    within: within,
    state: () =>
        'suena ${handler.nowPlaying.value.songId} · '
        '${handler.player.processingState} playing=${handler.player.playing} '
        'pos=${handler.player.position} barra=${handler.progress.value.position} · aviso: ${handler.playbackError.value} · '
        'servidor: ${main.log} / ${backup.log}',
  );

  bool sounding(Song song) =>
      handler.nowPlaying.value.songId == song.id &&
      // Ya ha llegado: con el título nuevo puesto y la lista de camino, sigue sonando la de antes.
      handler.progress.value.playing &&
      handler.player.playing &&
      handler.player.processingState == ProcessingState.ready;

  /// Suena de verdad: la posición avanza [amount] a partir de ahora.
  Future<void> advances(
    Song song, {
    Duration amount = const Duration(seconds: 1),
  }) async {
    await until('«${song.id}» suena', () => sounding(song));
    final from = handler.player.position;
    await until(
      '«${song.id}» avanza',
      () => sounding(song) && handler.player.position - from >= amount,
      within: amount + const Duration(seconds: 5),
    );
  }

  Future<void> save(Song song) async =>
      (await store.audioFile(song)).writeAsBytes(audio[song.id]!);

  void failBoth(Song song, Fault fault) {
    main.faults[song.id] = fault;
    backup.faults[song.id] = fault;
  }

  void repairAll() {
    main.faults.clear();
    backup.faults.clear();
  }

  setUpAll(() async {
    work = await (await getTemporaryDirectory()).createTemp('tonos');
    for (final (index, item) in [corta, media, larga, otra, rota].indexed) {
      final file = await toneOpus(
        work,
        name: item.id,
        frequency: 330 + 110.0 * index,
        length: Duration(milliseconds: (item.durationS * 1000).round()),
      );
      audio[item.id] = await file.readAsBytes();
      debugPrint('PRUEBA · ${item.id}: ${audio[item.id]!.length} bytes');
    }
  });

  tearDownAll(() => work.delete(recursive: true));

  /// Con [phoneNetwork], la conectividad es la del teléfono, como en la app; si no, la de la prueba ([network]).
  Future<void> open({
    required Duration stallTimeout,
    required Duration giveUpAfter,
    required bool phoneNetwork,
  }) async {
    root = await (await getTemporaryDirectory()).createTemp('biblioteca');
    main = await FaultyServer.start();
    backup = await FaultyServer.start();
    main.files.addAll(audio);
    backup.files.addAll(audio);
    network = FakeNetwork();
    store = _Store(root, [main, backup]);
    handler = SonidosAudioHandler(
      store,
      stallTimeout: stallTimeout,
      giveUpAfter: giveUpAfter,
      isOnline: phoneNetwork ? null : network.isOnline,
      connectivityChanges: phoneNetwork ? null : network.changes,
    );
  }

  Future<void> close() async {
    await handler.stop();
    await handler.dispose();
    await main.close();
    await backup.close();
    await root.delete(recursive: true);
  }

  tearDownAll(() => expect(strayErrors, isEmpty));

  void onPhone(
    String name,
    Future<void> Function() body, {
    Duration stallTimeout = const Duration(seconds: 6),
    Duration giveUpAfter = kGiveUpAfter,
    bool phoneNetwork = false,
  }) => phoneTest(name, () async {
    await open(
      stallTimeout: stallTimeout,
      giveUpAfter: giveUpAfter,
      phoneNetwork: phoneNetwork,
    );
    try {
      await body();
    } finally {
      await close();
    }
  });

  onPhone('tocar una canción: suena enseguida y queda guardada entera', () async {
    await handler.playAt([larga, otra], 0);
    await advances(larga);
    final file = await store.audioFile(larga);
    await until('guardada', file.existsSync);
    expect(
      await file.readAsBytes(),
      audio['larga'],
      reason: 'byte a byte igual que en la biblioteca',
    );
    expect(handler.playbackError.value, isNull);
  });

  onPhone('«Escuchar» de YouTube: lo que va bajando el teléfono (WebM) suena entero y después sigue con la biblioteca', () async {
    const length = Duration(seconds: 20);
    final webm = await toneWebm(root, frequency: 990, length: length);
    final file = File('${root.path}/llega.webm');
    final arriving = ArrivingAudio(file: file, total: webm.length, duration: length, type: 'audio/webm');
    final writer = await file.open(mode: FileMode.write);
    await writer.writeFrom(webm, 0, webm.length * 3 ~/ 5);
    bool video(Duration from) =>
        handler.nowPlaying.value.songId == 'yt-video' && handler.player.playing && handler.player.position > from;

    await handler.playStream(
      id: 'video',
      title: 'Vídeo',
      artist: 'Canal',
      uri: await arriving.serve(),
      duration: length,
      next: [corta, otra],
    );
    await until('suena con la mitad', () => video(const Duration(seconds: 1)));
    expect(handler.player.duration!.inMilliseconds, closeTo(length.inMilliseconds, 100), reason: 'ya sabe lo que dura entera');
    await writer.writeFrom(webm, webm.length * 3 ~/ 5);
    await writer.close();
    arriving.finish();
    await until('llega casi al final', () => video(const Duration(seconds: 18)), within: const Duration(seconds: 25));
    await advances(corta);
    await until('la siguiente', () => sounding(otra), within: const Duration(seconds: 15));
    // Y se puede volver a ella, y saltar dentro.
    await handler.skipToQueueItem(0);
    await until('vuelve el vídeo', () => video(const Duration(milliseconds: 500)));
    await handler.seek(const Duration(seconds: 12));
    await until('salta', () => video(const Duration(seconds: 13)));
    expect(handler.playbackError.value, isNull);
    expect(await (await store.audioFile(corta)).exists(), isTrue, reason: 'las de la biblioteca se guardan, como siempre');
    await arriving.close();
  });

  onPhone('«Escuchar» con la canción aún bajando: suena antes de que llegue entera y, si se salta más allá, espera', () async {
    const length = Duration(seconds: 40);
    final wav = toneWav(frequency: 990, length: length);
    final layout = WavLayout.parse(wav)!;
    final file = File('${root.path}/llega.wav');
    final arriving = ArrivingAudio(file: file, total: wav.length, duration: length);
    final sink = file.openWrite();
    var sent = 0;
    Future<void> arrive({required int seconds}) async {
      final to = layout.dataStart + seconds * layout.byteRate;
      sink.add(wav.sublist(sent, to));
      sent = to;
      await sink.flush();
      arriving.arrived();
    }

    bool video(Duration from) =>
        handler.nowPlaying.value.songId == 'yt-video' && handler.player.playing && handler.player.position > from;

    await arrive(seconds: 12);
    await handler.playStream(
      id: 'video',
      title: 'Vídeo',
      artist: 'Canal',
      uri: await arriving.serve(),
      duration: length,
      next: [corta, otra],
    );
    await until('suena con 12 de 40 segundos', () => video(const Duration(seconds: 2)));

    await handler.seek(const Duration(seconds: 34));
    await Future<void>.delayed(const Duration(seconds: 10)); // más de lo que Android espera una respuesta (8 s)
    expect(handler.player.processingState, ProcessingState.buffering);
    expect(handler.playbackError.value, isNull);
    await arrive(seconds: 40);
    await sink.close();
    arriving.finish();
    await until('sigue desde donde se ha saltado', () => video(const Duration(seconds: 35)), within: const Duration(seconds: 15));

    await until('acaba y sigue con la biblioteca', () => sounding(corta), within: const Duration(seconds: 15));
    await handler.skipToQueueItem(0);
    await until('se puede volver a ella', () => video(const Duration(milliseconds: 500)));
    expect(handler.playbackError.value, isNull);
    await arriving.close();
  }, stallTimeout: kStallTimeout);

  onPhone('tocar otra de la misma lista cuyo audio no existe (404): no se bloquea', () async {
    failBoth(rota, Fault.missing);
    await handler.playAt([larga, rota, otra], 0);
    await advances(larga);

    final watch = Stopwatch()..start();
    await handler.playAt([larga, rota, otra], 1);
    await until('pasa a la siguiente', () => sounding(otra), within: const Duration(seconds: 12));
    debugPrint('PRUEBA · del toque a la siguiente: ${watch.elapsedMilliseconds} ms');
    expect(
      handler.playbackError.value,
      'El audio de «rota» no está en la biblioteca. Paso a la siguiente.',
    );
    await advances(otra);
    // Y el reproductor sigue obedeciendo.
    await handler.playAt([larga, rota, otra], 0);
    await advances(larga);
    expect(handler.playbackError.value, isNull);
  });

  onPhone('una canción que todavía no estaba en la biblioteca suena en cuanto está, al volver a tocarla', () async {
    // Lo que pasaba al publicar una canción (1.4.84): la fila llegaba antes que el audio.
    failBoth(rota, Fault.missing);
    await handler.playAt([rota], 0);
    await until('avisa', () => handler.playbackError.value != null);
    expect(
      handler.playbackError.value,
      'El audio de «rota» no está en la biblioteca. No queda ninguna otra que pueda sonar.',
    );
    expect(handler.nowPlaying.value.playing, isFalse);
    repairAll();
    await handler.playAt([rota], 0);
    await advances(rota);
    expect(handler.playbackError.value, isNull);
  });

  onPhone('la lista llega sola a una canción cuyo audio no existe: la salta y culpa a esa, no a la anterior', () async {
    failBoth(rota, Fault.missing);
    await handler.playAt([corta, rota, otra], 0);
    await advances(corta, amount: const Duration(seconds: 5));
    await until('salta la rota', () => sounding(otra), within: const Duration(seconds: 20));
    expect(
      handler.playbackError.value,
      'El audio de «rota» no está en la biblioteca. Paso a la siguiente.',
    );
    await advances(otra);
  });

  onPhone('la barra al final con la siguiente rota: no se queda cargando', () async {
    failBoth(rota, Fault.missing);
    await handler.playAt([larga, rota, otra], 0);
    await advances(larga);
    await until('guardada', (await store.audioFile(larga)).existsSync);
    unawaited(handler.seek(const Duration(seconds: 57)));
    await until('pasa a la que puede sonar', () => sounding(otra), within: const Duration(seconds: 20));
    expect(
      handler.playbackError.value,
      'El audio de «rota» no está en la biblioteca. Paso a la siguiente.',
    );
    await advances(otra);
  });

  onPhone('la biblioteca falla un momento (503): espera cargando y suena sola cuando vuelve', () async {
    failBoth(larga, Fault.unavailable);
    final order = handler.playAt([larga, otra], 0);
    await until('cargando', () => handler.nowPlaying.value.buffering);
    await order;
    await Future<void>.delayed(const Duration(seconds: 9));
    expect(handler.nowPlaying.value.songId, 'larga', reason: 'no la salta');
    expect(handler.nowPlaying.value.playing, isTrue);
    expect(handler.nowPlaying.value.buffering, isTrue, reason: '«Cargando audio…»');
    repairAll();
    await until('suena sola', () => sounding(larga), within: const Duration(seconds: 25));
    await advances(larga);
    expect(handler.playbackError.value, isNull);
  });

  // La conectividad de verdad avisa de cómo está la red en cuanto alguien la escucha: escuchándola entre reintentos, se volvía a
  // probar en el acto, sin espera y sin fin.
  onPhone('la biblioteca no se arregla (503), con la conectividad del teléfono: unos intentos y pasa a la siguiente', () async {
    expect(await hasAnyConnection(), isTrue, reason: 'el teléfono tiene que tener red');
    failBoth(rota, Fault.unavailable);
    unawaited(handler.playAt([rota, otra], 0));
    // La primera vuelta y las de 2, 4 y 8 s, de unos 3 s cada una.
    await until('pasa a la otra', () => sounding(otra), within: const Duration(seconds: 70));
    expect(
      handler.playbackError.value,
      'No se pudo cargar «rota»: la biblioteca no responde. Paso a la siguiente.',
    );
    expect(
      [...main.log, ...backup.log].where((line) => line.startsWith('GET rota')).length,
      lessThan(60),
    );
    await advances(otra);
  }, phoneNetwork: true);

  onPhone('un servidor que no contesta a nada: se da por vencido en su plazo y pasa a la que está guardada', () async {
    failBoth(rota, Fault.hang);
    failBoth(larga, Fault.hang);
    await save(otra);
    unawaited(handler.playAt([rota, larga, otra], 0));
    await until('pasa a la guardada', () => sounding(otra), within: const Duration(seconds: 40));
    expect(handler.playbackError.value, contains('la biblioteca no responde'));
    await advances(otra);
  }, stallTimeout: const Duration(seconds: 2), giveUpAfter: const Duration(seconds: 6));

  onPhone('la conexión se corta a la mitad de la canción: sigue por la otra dirección hasta el final', () async {
    main.faults['media'] = Fault.cut;
    await handler.playAt([media, otra], 0);
    await until('empieza', () => sounding(media), within: const Duration(seconds: 15));
    await until(
      'suena entera y pasa a la siguiente',
      () => sounding(otra),
      within: const Duration(seconds: 40),
    );
    expect(handler.playbackError.value, isNull, reason: 'el usuario ni se entera');
  });

  onPhone(
    'los datos dejan de llegar a mitad de canción, sin error: sigue en el mismo punto por otra conexión',
    () async {
      main.faults['media'] = Fault.stall;
      await handler.playAt([media, otra], 0);
      await until('empieza', () => sounding(media), within: const Duration(seconds: 15));
      await until(
        'llega al final',
        () => sounding(media) && handler.player.position > const Duration(seconds: 13),
        within: const Duration(seconds: 40),
      );
      expect(handler.playbackError.value, isNull);
    },
    stallTimeout: const Duration(seconds: 3),
  );

  onPhone('un servidor que no contesta: tocar otra la hace sonar al momento', () async {
    failBoth(rota, Fault.hang);
    unawaited(handler.playAt([rota, larga], 0));
    await until('cargando', () => handler.nowPlaying.value.songId == 'rota' && handler.nowPlaying.value.buffering);
    await Future<void>.delayed(const Duration(seconds: 1));
    final watch = Stopwatch()..start();
    await handler.playAt([rota, larga], 1);
    await until('suena la otra', () => sounding(larga));
    expect(watch.elapsed, lessThan(const Duration(seconds: 4)));
    await advances(larga);
    expect(handler.playbackError.value, isNull);
  }, stallTimeout: const Duration(seconds: 20));

  onPhone('un servidor que no contesta: a su plazo se prueba la otra dirección', () async {
    main.faults['larga'] = Fault.hang;
    await handler.playAt([larga], 0);
    await until('suena desde la otra', () => sounding(larga), within: const Duration(seconds: 20));
    await advances(larga);
    expect(backup.log, contains(startsWith('GET larga 20')));
  });

  onPhone('varios toques seguidos con la red lenta: suena la última y no se queda ninguna a medias', () async {
    main.delay = const Duration(milliseconds: 700);
    final songs = [corta, media, larga, otra];
    for (final index in [0, 1, 2, 0, 3]) {
      unawaited(handler.playAt(songs, index));
      await Future<void>.delayed(const Duration(milliseconds: 150));
    }
    await until('suena la última', () => sounding(otra), within: const Duration(seconds: 6));
    await advances(otra);
    expect(handler.playbackError.value, isNull);
  });

  onPhone('«Siguiente» y «Anterior»: el título cambia una sola vez en cada salto', () async {
    await handler.playAt([larga, otra, media], 0);
    await advances(larga);
    final shown = <String?>[];
    final sub = handler.mediaItem.skip(1).listen((item) => shown.add(item?.id));
    await handler.playNext();
    await advances(otra);
    expect(shown, ['otra']);
    await handler.seek(Duration.zero);
    await handler.playPrevious();
    await advances(larga);
    expect(shown, ['otra', 'larga']);
    await sub.cancel();
  });

  onPhone('tocar una canción de otra lista y «Siguiente» al momento: suena la que va después de la tocada', () async {
    await handler.playAt([corta, media], 0);
    await advances(corta);
    unawaited(handler.playAt([rota, larga, otra], 1));
    await Future<void>.delayed(const Duration(milliseconds: 30));
    await handler.playNext();
    await advances(otra);
    expect(handler.playbackError.value, isNull);
  });

  onPhone('en pausa, tocar otra y «Siguiente» al momento: suena, y es la que se ve', () async {
    await handler.playAt([larga, media, otra], 0);
    await advances(larga);
    await handler.pause();
    unawaited(handler.playAt([larga, media, otra], 1));
    await handler.playNext();
    await advances(otra);
  });

  // shuffle() de just_audio no le pasa el orden nuevo a Android: la lista seguía sola por uno y «Siguiente» iba por otro.
  onPhone('aleatorio: al acabar una canción, la lista sigue por el mismo orden que «Siguiente»', () async {
    final songs = [corta, media, larga, otra, rota];
    for (final song in songs) {
      await save(song);
    }
    await handler.playAt(songs, 0);
    await advances(corta);
    final loaded = handler.player.shuffleIndices[1];
    // Con el orden de cuando se cargó también podría tocar la misma: se baraja hasta que no.
    do {
      await handler.setShuffle(true);
    } while (handler.player.shuffleIndices[1] == loaded);
    final next = songs[handler.player.shuffleIndices[1]];
    await advances(corta); // barajar no la corta
    await until(
      'pasa sola a otra',
      () => handler.nowPlaying.value.songId != 'corta',
      within: const Duration(seconds: 15),
    );
    expect(handler.nowPlaying.value.songId, next.id);
    await advances(next);
  });

  // just_audio sigue diciendo que suena, y si se le pide que suene no hace nada.
  onPhone('al acabar la lista se para al principio de la canción; «Reproducir» y «Siguiente» la ponen en marcha', () async {
    await handler.playAt([otra, corta], 1);
    await advances(corta, amount: const Duration(seconds: 4));
    await until('se para', () => !handler.nowPlaying.value.playing);
    expect(handler.nowPlaying.value.songId, 'corta');
    expect(handler.progress.value.position, Duration.zero);
    await handler.togglePlayPause();
    await advances(corta);
    expect(handler.player.position, lessThan(const Duration(seconds: 4)), reason: 'desde el principio');
    await handler.seek(const Duration(seconds: 7));
    await until('se para otra vez', () => !handler.nowPlaying.value.playing);
    await handler.playNext();
    await advances(otra);
  });

  // La lista se acaba, y just_audio no da la búsqueda por terminada.
  onPhone('una canción encontrada buscando, la última de la biblioteca: al acabar sigue con la primera', () async {
    await handler.playAt(queueFrom([larga, otra, corta], corta), 0);
    await advances(corta, amount: const Duration(seconds: 5));
    await until('sigue con la primera', () => sounding(larga));
    await advances(larga);
    expect(handler.playbackError.value, isNull);
  });

  onPhone('la barra llevada al final del todo en la última canción: se para enseguida, y «Reproducir» la pone otra vez', () async {
    await handler.playAt([otra, corta], 1);
    await advances(corta);
    final watch = Stopwatch()..start();
    await handler.seek(handler.player.duration!);
    await until('se para', () => !handler.nowPlaying.value.playing);
    expect(watch.elapsed, lessThan(const Duration(seconds: 3)), reason: 'sin agotar el plazo de una búsqueda');
    expect(handler.nowPlaying.value.songId, 'corta');
    expect(handler.progress.value.position, Duration.zero);
    await handler.togglePlayPause();
    await advances(corta);
  });

  // Una lista grande tarda en llegar a Android, y mientras tanto sigue sonando la de antes.
  onPhone('al tocar en otra lista, la barra vuelve al principio a la vez que cambia el título', () async {
    await handler.playAt([larga], 0);
    await advances(larga);
    await handler.seek(const Duration(seconds: 30));
    await advances(larga);
    Duration? bar;
    void seen() {
      if (handler.nowPlaying.value.songId != 'otra') return;
      handler.nowPlaying.removeListener(seen);
      scheduleMicrotask(() => bar = handler.progress.value.position);
    }

    handler.nowPlaying.addListener(seen);
    unawaited(handler.playAt([for (var i = 0; i < 500; i += 1) song('n$i', 60), otra], 500));
    await until('cambia el título', () => bar != null);
    expect(bar, Duration.zero);
    await advances(otra);
    expect(handler.player.position, lessThan(const Duration(seconds: 10)));
  });

  onPhone('pausar y mover la barra mientras carga: queda preparada ahí, sin sonar', () async {
    main.delay = const Duration(milliseconds: 800);
    unawaited(handler.playAt([larga, otra], 1));
    await Future<void>.delayed(const Duration(milliseconds: 400));
    await handler.pause();
    await handler.seek(const Duration(seconds: 30));
    await until('preparada', () => handler.player.processingState == ProcessingState.ready);
    await Future<void>.delayed(const Duration(milliseconds: 500));
    expect(handler.nowPlaying.value.songId, 'otra');
    expect(handler.nowPlaying.value.playing, isFalse);
    expect(handler.player.playing, isFalse);
    expect(handler.progress.value.position, const Duration(seconds: 30));
    await handler.play();
    await advances(otra);
    expect(handler.player.position, greaterThan(const Duration(seconds: 30)));
    expect(handler.player.position, lessThan(const Duration(seconds: 36)));
  });

  onPhone('mover la barra a mitad de una canción que se transmite', () async {
    await handler.playAt([larga], 0);
    await advances(larga);
    await handler.seek(const Duration(seconds: 40));
    await advances(larga);
    expect(handler.player.position, greaterThan(const Duration(seconds: 40)));
    expect(handler.player.position, lessThan(const Duration(seconds: 50)));
  });

  onPhone('un corte en pausa no la pone a sonar; al reanudar sigue donde estaba', () async {
    await handler.playAt([larga, otra], 0);
    await advances(larga);
    await handler.seek(const Duration(seconds: 20));
    await advances(larga);
    await handler.pause();
    final paused = handler.player.position;
    await main.close();
    await backup.close();
    await Future<void>.delayed(const Duration(seconds: 3));
    expect(handler.player.playing, isFalse);
    expect(handler.nowPlaying.value.songId, 'larga');
    expect((handler.player.position - paused).inMilliseconds.abs(), lessThan(500));
    await handler.play();
    await advances(larga);
    expect(handler.player.position, lessThan(paused + const Duration(seconds: 5)));
  });

  onPhone('una llamada: se calla, sin verse como una pausa, y sigue sola al colgar', () async {
    await handler.playAt([larga, otra], 0);
    await advances(larga);
    handler.handleInterruption(
      AudioInterruptionEvent(true, AudioInterruptionType.pause),
    );
    await until('se calla', () => !handler.player.playing);
    expect(handler.nowPlaying.value.playing, isTrue);
    await Future<void>.delayed(const Duration(seconds: 1));
    final from = handler.player.position;
    handler.handleInterruption(
      AudioInterruptionEvent(false, AudioInterruptionType.pause),
    );
    await advances(larga);
    expect(handler.player.position - from, lessThan(const Duration(seconds: 4)));
  });

  onPhone('sin conexión: la canción tocada espera y sigue sola cuando vuelve', () async {
    failBoth(larga, Fault.missing);
    network.online = false;
    await handler.playAt([larga, otra], 0);
    await until('avisa', () => handler.playbackError.value != null, within: const Duration(seconds: 15));
    expect(
      handler.playbackError.value,
      '«larga» no está guardada y no hay conexión. Seguirá sola cuando vuelva.',
    );
    expect(handler.nowPlaying.value.songId, 'larga');
    repairAll();
    network.online = true;
    await advances(larga);
    expect(handler.playbackError.value, isNull);
  });

  // Al pararse, just_audio vuelve a dar la posición del último arranque: la canción empezaba de nuevo.
  onPhone('se queda sin datos cuando ya sonaba, y sin red: la barra espera ahí, y al volver sigue por donde iba', () async {
    failBoth(larga, Fault.quarter);
    unawaited(handler.playAt([larga, otra], 0));
    await until('suena', () => sounding(larga), within: const Duration(seconds: 40));
    network.online = false;
    await until('se queda sin datos', () => handler.playbackError.value != null, within: const Duration(seconds: 40));
    final cut = handler.progress.value.position;
    debugPrint('PRUEBA · cortada en $cut; el reproductor dice ${handler.player.position}');
    expect(cut, greaterThan(const Duration(seconds: 12)));
    expect(cut, lessThan(const Duration(seconds: 17)));
    expect(handler.progress.value.playing, isFalse, reason: 'la barra no avanza mientras espera');
    repairAll();
    network.online = true;
    await until('vuelve a sonar', () => sounding(larga), within: const Duration(seconds: 20));
    expect((handler.player.position - cut).abs(), lessThan(const Duration(seconds: 2)));
    await advances(larga);
    expect(handler.playbackError.value, isNull);
  });

  onPhone('sin red, una canción a la que la lista llegó sola y que ya sonaba se espera', () async {
    failBoth(larga, Fault.quarter);
    await save(corta);
    await save(otra);
    unawaited(handler.playAt([corta, larga, otra], 0));
    await until('llega sola a la larga', () => sounding(larga), within: const Duration(seconds: 45));
    network.online = false;
    await until('se queda sin datos', () => handler.playbackError.value != null, within: const Duration(seconds: 40));
    expect(
      handler.nowPlaying.value.songId,
      'larga',
      reason: 'llevaba unos 15 s sonando: no es una canción que no ha empezado',
    );
    expect(handler.playbackError.value, contains('Seguirá sola'));
  });

  onPhone('sin conexión, lo guardado sigue sonando y se salta lo que no lo está', () async {
    await save(corta);
    await save(otra);
    await main.close();
    await backup.close();
    network.online = false;
    await handler.playAt([corta, rota, otra], 0);
    await advances(corta, amount: const Duration(seconds: 5));
    await until('salta a la guardada', () => sounding(otra), within: const Duration(seconds: 20));
    await advances(otra);
    expect(
      handler.playbackError.value,
      '«rota» no está guardada y no hay conexión. Paso a la siguiente.',
    );
  });

  onPhone('sin conexión, la barra al final de una guardada con la siguiente sin guardar', () async {
    await save(larga);
    await save(otra);
    await main.close();
    await backup.close();
    network.online = false;
    await handler.playAt([larga, rota, otra], 0);
    await advances(larga);
    unawaited(handler.seek(const Duration(seconds: 57)));
    await until('salta a la guardada', () => sounding(otra), within: const Duration(seconds: 20));
    await advances(otra);
  });

  onPhone('un fichero guardado que está roto se vuelve a bajar y suena', () async {
    final file = await store.audioFile(larga);
    await file.writeAsBytes(List<int>.filled(300000, 7));
    await handler.playAt([larga], 0);
    await until('suena', () => sounding(larga), within: const Duration(seconds: 15));
    await advances(larga);
    await until('guardada otra vez', file.existsSync);
    expect(await file.readAsBytes(), audio['larga']);
  });
}
