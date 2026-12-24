import 'dart:async';
import 'dart:io';

import 'package:audio_service/audio_service.dart';
import 'package:audio_session/audio_session.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:just_audio/just_audio.dart';
import 'package:reminiscencia/library_store.dart';
import 'package:reminiscencia/playback.dart';
import 'package:reminiscencia/song.dart';
import 'package:reminiscencia/sonidos_audio_handler.dart';

import 'support/fake_audio_player.dart';
import 'support/fakes.dart';

/// El reproductor real (SonidosAudioHandler) con just_audio simulado: arranque, cola, errores, parones y cierre.
void main() {
  late Directory root;
  late LibraryStore store;
  late FakeAudioPlayer player;
  late SonidosAudioHandler handler;
  final songs = [for (var i = 0; i < 4; i++) fakeSong('s$i')];

  Future<void> download(Song song) async =>
      (await store.audioFile(song)).writeAsBytes([1, 2, 3]);

  /// Deja que terminen las operaciones encadenadas del handler (cola de órdenes y temporizadores cortos).
  Future<void> drain([Duration wait = const Duration(milliseconds: 20)]) =>
      Future<void>.delayed(wait);

  SonidosAudioHandler build({
    Duration idleStopAfter = kIdleStopAfter,
    Duration stallTimeout = kStallTimeout,
    Duration seekWait = kSeekWait,
    Future<bool> Function()? isOnline,
    Stream<bool> Function()? connectivityChanges,
  }) => SonidosAudioHandler(
    store,
    player: player,
    configureSession: false,
    idleStopAfter: idleStopAfter,
    stallTimeout: stallTimeout,
    seekWait: seekWait,
    // Por defecto, en pruebas, con conexión y sin cambios de conectividad (deterministas; sin plugin real).
    isOnline: isOnline ?? (() async => true),
    connectivityChanges: connectivityChanges ?? (() => const Stream<bool>.empty()),
  );

  setUp(() async {
    root = await Directory.systemTemp.createTemp('reproductor');
    store = LibraryStore(root: () async => root);
    player = FakeAudioPlayer();
    handler = build();
  });

  tearDown(() async {
    await handler.stop();
    await root.delete(recursive: true);
  });

  group('servicio en primer plano (causa del cierre en segundo plano)', () {
    test('configuración: pausa de verdad fuera de primer plano; plazos', () {
      // Mantener el primer plano en toda pausa dejaba el servicio en primer plano y con el bloqueo de CPU tras
      // parar (sigue enlazado mientras la app está abierta). Las llamadas se atienden sin publicar pausa.
      expect(kAudioServiceConfig.androidStopForegroundOnPause, isTrue);
      expect(kAudioServiceConfig.androidNotificationOngoing, isTrue);
      expect(
        kAudioServiceConfig.androidNotificationChannelId,
        'es.orbitalabs.reminiscencia.audio',
      );
      expect(kIdleStopAfter, const Duration(minutes: 15));
      expect(kStallTimeout, const Duration(seconds: 20));
      expect(kStallMaxRetries, 2);
    });

    test(
      'una llamada para el sonido sin publicar pausa y al acabar sigue sola',
      () async {
        final published = <bool>[];
        await download(songs[0]);
        await handler.playAt(songs, 0);
        handler.playbackState.listen((state) => published.add(state.playing));
        published.clear();

        handler.handleInterruption(
          AudioInterruptionEvent(true, AudioInterruptionType.pause),
        );
        expect(player.playing, isFalse, reason: 'el sonido se para');
        expect(handler.playbackState.value.playing, isTrue);
        expect(
          handler.playbackState.value.processingState,
          AudioProcessingState.buffering,
        );
        expect(handler.nowPlaying.value.playing, isTrue);

        handler.handleInterruption(
          AudioInterruptionEvent(false, AudioInterruptionType.pause),
        );
        expect(player.playing, isTrue, reason: 'sigue sola');
        expect(
          published,
          everyElement(isTrue),
          reason:
              'el servicio nunca ve una pausa: no tiene que volver a primer plano',
        );
        expect(
          handler.playbackState.value.processingState,
          AudioProcessingState.ready,
        );
      },
    );

    test(
      'pausar durante la llamada es una pausa de verdad: al acabar no sigue',
      () async {
        await download(songs[0]);
        await handler.playAt(songs, 0);
        handler.handleInterruption(
          AudioInterruptionEvent(true, AudioInterruptionType.pause),
        );
        await handler.togglePlayPause();
        expect(handler.playbackState.value.playing, isFalse);
        handler.handleInterruption(
          AudioInterruptionEvent(false, AudioInterruptionType.pause),
        );
        expect(player.playing, isFalse);
        expect(handler.nowPlaying.value.playing, isFalse);
      },
    );

    test(
      'perder el foco del todo o desenchufar los auriculares es una pausa de verdad',
      () async {
        await download(songs[0]);
        await handler.playAt(songs, 0);
        handler.handleInterruption(
          AudioInterruptionEvent(true, AudioInterruptionType.unknown),
        );
        expect(handler.playbackState.value.playing, isFalse);
        handler.handleInterruption(
          AudioInterruptionEvent(false, AudioInterruptionType.unknown),
        );
        expect(player.playing, isFalse);

        await handler.togglePlayPause();
        expect(player.playing, isTrue);
        handler.handleBecomingNoisy();
        expect(player.playing, isFalse);
        expect(handler.playbackState.value.playing, isFalse);
      },
    );

    test('con cola activa nunca se publica idle al servicio', () {
      expect(
        serviceProcessingState(
          ProcessingState.idle,
          active: true,
          playing: true,
        ),
        AudioProcessingState.buffering,
      );
      expect(
        serviceProcessingState(
          ProcessingState.idle,
          active: true,
          playing: false,
        ),
        AudioProcessingState.ready,
      );
      expect(
        serviceProcessingState(
          ProcessingState.idle,
          active: false,
          playing: false,
        ),
        AudioProcessingState.idle,
      );
      expect(
        serviceProcessingState(
          ProcessingState.ready,
          active: true,
          playing: true,
        ),
        AudioProcessingState.ready,
      );
      expect(
        serviceProcessingState(
          ProcessingState.ready,
          active: true,
          playing: false,
          suspended: true,
        ),
        AudioProcessingState.buffering,
      );
    });

    test(
      'un error que se reintenta o se salta no publica idle (no para el servicio)',
      () async {
        final states = <AudioProcessingState>[];
        handler.playbackState.listen(
          (state) => states.add(state.processingState),
        );
        await download(songs[2]);
        await handler.playAt(songs, 0);
        states.clear();

        player.fail(0);
        await drain();

        expect(states, isNotEmpty);
        expect(states, isNot(contains(AudioProcessingState.idle)));
        expect(handler.nowPlaying.value.songId, isNotNull);
      },
    );
  });

  group('normalización de volumen (ADR-0046)', () {
    test('normaliza en ambos sentidos: atenúa el fuerte (volumen), SUBE el flojo (realzador), sin dato nada', () async {
      // 2026-12-25: tras el cambio de target -16 → -14 LUFS, el handler suma +2 dB (kLoudnessCompensationDb) a cada
      // gain_db al aplicar. Los asserts reflejan el +2.
      final loud = fakeSong('loud', gainDb: -6); // -6+2 = -4 dB → 10^(-4/20) ≈ 0.63096
      final quiet = fakeSong('quiet', gainDb: 6); // 6+2 = 8 dB con realzador, volumen pleno
      final plain = fakeSong('plain'); // sin gainDb
      await handler.playAt([loud, quiet, plain], 0);
      await drain();
      expect(player.volumeValue, closeTo(0.630957, 1e-4), reason: 'el fuerte se atenúa con volumen (con compensación +2 dB)');
      expect(handler.currentLoudnessGainDb, 0, reason: 'el fuerte no se realza');
      await handler.playNext();
      await drain();
      expect(player.volumeValue, 1.0, reason: 'el flojo suena a volumen pleno');
      expect(handler.currentLoudnessGainDb, 8, reason: 'el flojo se SUBE con el realzador (+6+2 dB)');
      await handler.playNext();
      await drain();
      expect(player.volumeValue, 1.0);
      expect(handler.currentLoudnessGainDb, 0, reason: 'sin gainDb, ni atenuación ni realce');
    });

    test('el realce se acota para no distorsionar', () async {
      final veryQuiet = fakeSong('vq', gainDb: 20); // por encima del tope
      await handler.playAt([veryQuiet], 0);
      await drain();
      expect(handler.currentLoudnessGainDb, kMaxBoostDb);
    });
  });

  group('cambio de canción: metadata inmediata (ADR-0046)', () {
    test('playNext publica ya la canción de destino, sin esperar a la transición real', () async {
      await handler.playAt(songs, 0);
      expect(handler.nowPlaying.value.songId, 's0');
      // Se retiene la emisión del índice real: solo la publicación optimista puede cambiar la metadata ahora.
      player.holdIndexStream = true;
      final pending = handler.playNext();
      expect(
        handler.nowPlaying.value.songId,
        's1',
        reason: 'la metadata cambia al instante, sin esperar a que just_audio transite de índice',
      );
      expect(handler.mediaItem.value?.id, 's1');
      // Llega la confirmación del índice real: sigue en s1.
      player.emitHeldIndex();
      await pending;
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
    });

    test('playPrevious (al principio de la canción) publica ya la anterior al instante', () async {
      await handler.playAt(songs, 2);
      expect(handler.nowPlaying.value.songId, 's2');
      player.holdIndexStream = true;
      final pending = handler.playPrevious();
      expect(handler.nowPlaying.value.songId, 's1');
      player.emitHeldIndex();
      await pending;
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
    });
  });

  group('arranque en frío', () {
    test('al crear el reproductor no hay canción, cola ni carga', () {
      expect(handler.nowPlaying.value, NowPlaying.none);
      expect(handler.nowPlaying.value.songId, isNull);
      expect(handler.queueSongIds, isEmpty);
      expect(handler.mediaItem.value, isNull);
      expect(player.loads, isEmpty);
    });

    test('tocar una canción la carga y suena desde el primer toque', () async {
      await handler.playAt(songs, 1);
      expect(player.loads, hasLength(1));
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.playing, isTrue);
      await handler.togglePlayPause();
      expect(player.playing, isFalse);
      await handler.togglePlayPause();
      expect(player.playing, isTrue);
    });

    test(
      'stop() deja el reproductor vacío: sin canción, sin cola y estado idle',
      () async {
        await handler.playAt(songs, 1);
        await handler.stop();
        expect(handler.nowPlaying.value.songId, isNull);
        expect(handler.queueSongIds, isEmpty);
        expect(handler.mediaItem.value, isNull);
        expect(handler.queue.value, isEmpty);
        expect(handler.progress.value, PlaybackProgress.zero);
        expect(
          handler.playbackState.value.processingState,
          AudioProcessingState.idle,
        );
        // Volver a tocar una canción funciona como la primera vez.
        await handler.playAt(songs, 2);
        expect(handler.nowPlaying.value.songId, 's2');
      },
    );

    test('al quitar la app de recientes también queda vacío', () async {
      await handler.playAt(songs, 0);
      await handler.onTaskRemoved();
      expect(handler.nowPlaying.value.songId, isNull);
    });
  });

  group('cola sin red', () {
    test(
      'la canción tocada se prepara primero (initialIndex), no la primera de la lista',
      () async {
        await download(songs[2]);
        await handler.playAt(songs, 2);
        final load = player.loads.single;
        expect(load.initialIndex, 2);
        expect(load.initialPosition, Duration.zero);
        expect(load.streamedAt(2), isFalse);
        expect(load.uriAt(2).scheme, 'file');
        expect(load.streamedAt(0), isTrue, reason: 's0 no está guardada');
        expect(handler.nowPlaying.value.songId, 's2');
      },
    );

    test(
      'sin red, una canción no guardada se salta a la siguiente guardada sin romper la cola',
      () async {
        await download(songs[3]);
        await handler.playAt(songs, 1);

        // s1 se transmitía: falla, y fallan también sus otras direcciones (r2.dev y la web).
        player.fail(1);
        await drain();
        expect(player.loads.last.initialIndex, 1);
        expect(
          player.loads.last.uriAt(1).host,
          isNot(player.loads.first.uriAt(1).host),
        );
        player.fail(1);
        await drain();

        // Agotadas, salta a s3 (la siguiente guardada; s2 tampoco está) y suena desde el fichero.
        final last = player.loads.last;
        expect(last.initialIndex, 3);
        expect(last.uriAt(3).scheme, 'file');
        expect(handler.nowPlaying.value.songId, 's3');
        expect(player.playing, isTrue);
        expect(handler.playbackError.value, contains('Paso a la siguiente'));
      },
    );

    test(
      'si la tocada falla al prepararse, playAt no lanza y el camino de error decide',
      () async {
        await download(songs[2]);
        player.failingIndexes.add(0);
        await handler.playAt(songs, 0);
        // Fallan también sus otras direcciones: se salta a la siguiente guardada.
        await drain();
        expect(player.loads.last.initialIndex, 2);
        expect(handler.nowPlaying.value.songId, 's2');
      },
    );

    test(
      'tocar otra canción de la misma cola no bloquea las órdenes aunque la nueva falle',
      () async {
        await download(songs[2]);
        await handler.playAt(songs, 2);
        player.failingIndexes.add(0);
        // s0 no está guardada y no hay red: falla al prepararse. Con cola idéntica (ADR-0049) el handler
        // ahora hace un seek al índice en vez de recargar; el seek completa y el camino de error reacciona
        // al PlayerException emitido por la fuente mala.
        await handler.playAt(songs, 0).timeout(const Duration(seconds: 2));
        expect(player.log, contains('seek:0'));
        await drain();
        // El camino de error siguió: s1 tampoco está guardada, así que vuelve a la siguiente guardada (s2).
        expect(player.loads.last.initialIndex, 2);
        expect(handler.nowPlaying.value.songId, 's2');
      },
    );

    test(
      '«Siguiente» hacia una canción que falla no deja la orden colgada',
      () async {
        handler = build(seekWait: const Duration(milliseconds: 30));
        await download(songs[0]);
        await handler.playAt(songs, 0);
        player.failingIndexes.add(1);
        await handler.playNext().timeout(const Duration(seconds: 2));
        await drain();
        expect(handler.nowPlaying.value.songId, isNotNull);
      },
    );

    test('si no queda nada que pueda sonar, pausa y lo dice', () async {
      await handler.playAt(songs, 3);
      player.fail(3);
      await drain();
      player.fail(3);
      await drain();
      expect(player.playing, isFalse);
      expect(handler.playbackError.value, contains('No quedan canciones'));
      // La canción sigue a la vista (en pausa) y el servicio no recibe idle.
      expect(handler.nowPlaying.value.songId, 's3');
      expect(
        handler.playbackState.value.processingState,
        isNot(AudioProcessingState.idle),
      );
    });
  });

  group('lo descargado suena siempre desde el fichero', () {
    test(
      'una canción que termina de descargarse con la cola ya cargada sigue desde el fichero en el mismo punto',
      () async {
        await handler.playAt(songs, 0);
        expect(player.loads.single.streamedAt(0), isTrue);
        await download(songs[0]);
        player.setState(
          ProcessingState.ready,
          position: const Duration(seconds: 42),
        );

        player.fail(0, 'la red se cortó');
        await drain();

        final last = player.loads.last;
        expect(last.initialIndex, 0);
        expect(last.initialPosition, const Duration(seconds: 42));
        expect(last.uriAt(0).scheme, 'file');
        expect(player.playing, isTrue);
      },
    );

    test(
      'las recargas dentro de la misma cola reutilizan las sources (el servidor local de just_audio no crece)',
      () async {
        // ADR-0049: dentro de una cola, el camino de error puede forzar un nuevo _setSources (p. ej. tras
        // cambiar la url de la fuente que falló). Las sources de los OTROS índices se reutilizan — no se
        // crean LockCachingAudioSource nuevos para ellos, evitando que el servidor local de just_audio crezca.
        await handler.playAt(songs, 0);
        expect(player.loads, hasLength(1));
        // s0 falla y provoca una segunda carga (la 2ª url de s0 como fallback).
        player.fail(0);
        await drain();
        expect(player.loads.length, greaterThan(1));
        for (var i = 1; i < songs.length; i++) {
          expect(
            identical(player.loads[0].sources[i], player.loads.last.sources[i]),
            isTrue,
            reason: 'source de índice $i debería reutilizarse entre recargas de la misma cola',
          );
        }
      },
    );

    test(
      'cada carga vuelve a mirar lo guardado: las demás de la cola también pasan a fichero',
      () async {
        await handler.playAt(songs, 0);
        await download(songs[1]);
        await download(songs[2]);
        player.fail(0);
        await drain();
        expect(player.loads.last.uriAt(1).scheme, 'file');
        expect(player.loads.last.uriAt(2).scheme, 'file');
      },
    );
  });

  group('vigilante de parones (solo lo que llega por la red)', () {
    setUp(() {
      handler = build(stallTimeout: const Duration(milliseconds: 40));
    });

    test(
      'parada esperando datos: reintenta hasta kStallMaxRetries veces y después va al camino de error',
      () async {
        // Antes solo había 1 reintento; con dos hipos seguidos de red móvil la canción saltaba a mitad (2026-11-24).
        // Cada hipo se simula con un buffering nuevo (en el aparato real, cada waiting del navegador/just_audio).
        await handler.playAt(songs, 0);
        final loads = player.loads.length;
        for (var i = 1; i <= kStallMaxRetries; i += 1) {
          player.setState(
            ProcessingState.buffering,
            position: const Duration(seconds: 30),
          );
          await drain(const Duration(milliseconds: 80));
          expect(player.loads.length, loads + i, reason: 'reintento $i');
          expect(
            player.loads.last.uriAt(0),
            player.loads.first.uriAt(0),
            reason: 'misma dirección',
          );
        }
        // Agotados los reintentos: el siguiente hipo lleva al camino de error (otro host de audio).
        player.setState(
          ProcessingState.buffering,
          position: const Duration(seconds: 30),
        );
        await drain(const Duration(milliseconds: 80));
        expect(player.loads.length, loads + kStallMaxRetries + 1);
        expect(
          player.loads.last.uriAt(0).host,
          isNot(player.loads.first.uriAt(0).host),
        );
      },
    );

    test('no actúa con las canciones guardadas ni en pausa', () async {
      await download(songs[0]);
      await handler.playAt(songs, 0);
      player.setState(ProcessingState.buffering);
      await drain(const Duration(milliseconds: 80));
      expect(player.loads, hasLength(1));

      await handler.playAt(songs, 1); // s1 se transmite
      await handler.pause();
      final loads = player.loads.length;
      player.setState(ProcessingState.buffering);
      await drain(const Duration(milliseconds: 80));
      expect(player.loads.length, loads);
    });

    test(
      'sin conexión (cobertura caída): NO salta, espera y reanuda al volver la red',
      () async {
        final net = StreamController<bool>.broadcast();
        addTearDown(net.close);
        var online = false; // la red está caída; al volver se pone true (como en la realidad)
        handler = build(
          stallTimeout: const Duration(milliseconds: 40),
          isOnline: () async => online,
          connectivityChanges: () => net.stream,
        );
        await handler.playAt(songs, 0); // se transmite (no guardada)
        final loads = player.loads.length;
        player.setState(
          ProcessingState.buffering,
          position: const Duration(seconds: 10),
        );
        await drain(const Duration(milliseconds: 120));
        // Sin conexión no reintenta otra dirección ni salta: se queda esperando en la misma canción.
        expect(
          player.loads.length,
          loads,
          reason: 'sin conexión no recarga ni salta, espera',
        );
        expect(handler.nowPlaying.value.songId, 's0');

        // Vuelve la red (isOnline pasa a true y llega el evento de conectividad): reanuda desde donde se quedó.
        online = true;
        net.add(true);
        await drain(const Duration(milliseconds: 80));
        expect(
          player.loads.length,
          greaterThan(loads),
          reason: 'al volver la red recarga la misma canción',
        );
        expect(handler.nowPlaying.value.songId, 's0');
        expect(
          player.loads.last.initialPosition,
          const Duration(seconds: 10),
          reason: 'reanuda desde donde se quedó, no desde el principio',
        );
      },
    );

    test(
      'si la reanudación falla (red inestable), NO se da por vencido: reanuda al siguiente cambio de red',
      () async {
        final net = StreamController<bool>.broadcast();
        addTearDown(net.close);
        var online = false;
        handler = build(
          stallTimeout: const Duration(milliseconds: 40),
          isOnline: () async => online,
          connectivityChanges: () => net.stream,
        );
        await handler.playAt(songs, 0);
        player.setState(
          ProcessingState.buffering,
          position: const Duration(seconds: 5),
        );
        await drain(const Duration(milliseconds: 120));
        // Vuelve la red pero la fuente AÚN falla: la reanudación no cuaja.
        online = true;
        player.failingIndexes.add(0);
        net.add(true);
        await drain(const Duration(milliseconds: 80));
        expect(
          handler.nowPlaying.value.songId,
          's0',
          reason: 'no salta a otra ni se da por vencido',
        );
        // La fuente se recupera y llega otro cambio de red: ahora SÍ reanuda y suena.
        player.failingIndexes.remove(0);
        net.add(true);
        await drain(const Duration(milliseconds: 80));
        expect(handler.nowPlaying.value.songId, 's0');
        expect(player.playing, isTrue, reason: 'reanuda en el segundo intento');
      },
    );
  });

  group('error del player con red caída (2026-11-23)', () {
    test(
      'un PlayerException durante stream con isOnline=false NO salta: espera y reanuda al volver la red',
      () async {
        // Caso real del usuario (1.4.20): corte ligero de cobertura, el player emite error, antes el handler
        // agotaba fallbacks y saltaba a la siguiente guardada. Ahora, igual que el watchdog de parones,
        // comprueba conectividad: si está offline, pausa y espera al evento de red; no salta.
        final net = StreamController<bool>.broadcast();
        addTearDown(net.close);
        var online = true;
        handler = build(
          isOnline: () async => online,
          connectivityChanges: () => net.stream,
        );
        await handler.playAt(songs, 1); // transmitida (no guardada)
        final loads = player.loads.length;
        online = false;
        player.fail(1);
        await drain(const Duration(milliseconds: 80));
        expect(
          player.loads.length,
          loads,
          reason: 'sin red no se agotan fallbacks ni se salta',
        );
        expect(handler.nowPlaying.value.songId, 's1');
        online = true;
        net.add(true);
        await drain(const Duration(milliseconds: 80));
        expect(handler.nowPlaying.value.songId, 's1');
        expect(
          player.loads.length,
          greaterThan(loads),
          reason: 'al volver la red recarga la misma canción',
        );
      },
    );
  });

  group('canciones descargadas que fallan o truncadas (no saltar)', () {
    test(
      'una descargada que falla al decodificar se REINTENTA (no salta de inmediato)',
      () async {
        await download(songs[0]); // cacheada de la web
        await handler.playAt(songs, 0);
        expect(player.loads.last.uriAt(0).scheme, 'file', reason: 'suena desde el fichero');
        player.fail(0); // el fichero local falla
        await drain(const Duration(milliseconds: 60));
        expect(
          handler.nowPlaying.value.songId,
          's0',
          reason: 'no salta una descargada que falla',
        );
        final s0 = player.loads.where((l) => l.initialIndex == 0).toList();
        expect(s0.length, greaterThan(1), reason: 'reintenta antes de descartar');
        expect(s0.last.uriAt(0).scheme, 'file', reason: 'reintenta desde el mismo fichero');
      },
    );

    test(
      'si el fichero descargado está corrupto, se borra y se RE-TRANSMITE (no se salta)',
      () async {
        await download(songs[0]);
        player.failingFileIndexes.add(0); // el fichero local falla siempre; el streaming funciona
        await handler.playAt(songs, 0);
        await drain(const Duration(milliseconds: 100));
        expect(
          handler.nowPlaying.value.songId,
          's0',
          reason: 'se recupera re-transmitiendo, no salta',
        );
        final s0 = player.loads.where((l) => l.initialIndex == 0).toList();
        expect(
          s0.last.uriAt(0).scheme,
          isNot('file'),
          reason: 're-transmite tras borrar el fichero corrupto',
        );
        expect(
          await (await store.audioFile(songs[0])).exists(),
          isFalse,
          reason: 'borró el fichero corrupto',
        );
      },
    );

    test(
      'una descargada TRUNCADA (dura mucho menos que el catálogo) se borra y re-transmite',
      () async {
        await download(songs[0]);
        player.setDuration(const Duration(seconds: 30)); // real 30s vs catálogo 185s
        await handler.playAt(songs, 0);
        await drain(const Duration(milliseconds: 100));
        expect(handler.nowPlaying.value.songId, 's0', reason: 'no auto-avanza por truncada');
        final s0 = player.loads.where((l) => l.initialIndex == 0).toList();
        expect(
          s0.last.uriAt(0).scheme,
          isNot('file'),
          reason: 'tras detectar el truncado, re-transmite',
        );
        expect(await (await store.audioFile(songs[0])).exists(), isFalse);
      },
    );
  });

  group('descargadas SIN red: nunca se borran (principio: no depender de la red)', () {
    test(
      'un fichero descargado que falla SIN conexión NO se borra: se preserva y pasa a otra descargada',
      () async {
        handler = build(isOnline: () async => false);
        await download(songs[0]);
        await download(songs[1]);
        player.failingFileIndexes.add(0); // el fichero de s0 falla al decodificar
        await handler.playAt(songs, 0);
        await drain(const Duration(milliseconds: 120));
        expect(
          await (await store.audioFile(songs[0])).exists(),
          isTrue,
          reason: 'sin red no se puede re-descargar: NUNCA se borra el fichero',
        );
        expect(
          handler.nowPlaying.value.songId,
          's1',
          reason: 'pasa a otra descargada, sin tocar la red',
        );
      },
    );

    test(
      'una descargada que parece TRUNCADA pero SIN red tampoco se borra',
      () async {
        handler = build(isOnline: () async => false);
        await download(songs[0]);
        player.setDuration(const Duration(seconds: 20)); // parece truncada (catálogo 185s)
        await handler.playAt(songs, 0);
        await drain(const Duration(milliseconds: 100));
        expect(
          await (await store.audioFile(songs[0])).exists(),
          isTrue,
          reason: 'offline no borra; se re-descargará cuando haya red',
        );
      },
    );
  });

  group('aleatorio: conserva el orden entre recargas', () {
    test('una recarga NO re-baraja: pasa un orden estable', () async {
      player.shuffleEnabled = true;
      player.shuffleIndicesValue = [2, 0, 3, 1];
      await handler.playAt(songs, 0); // cola nueva (freshShuffle): orden por defecto
      expect(
        player.loads.last.shuffleOrder,
        isNull,
        reason: 'cola nueva: baraja de nuevo (orden por defecto de just_audio)',
      );
      player.fail(0); // s0 (transmitida) falla -> _recover recarga la MISMA cola
      await drain(const Duration(milliseconds: 60));
      final reload = player.loads.last;
      expect(reload.shuffleOrder, isNotNull, reason: 'en la recarga se pasa un orden estable');
      expect(
        reload.shuffleOrder!.indices,
        [2, 0, 3, 1],
        reason: 'conserva el orden, no re-baraja (no se repiten canciones)',
      );
    });
  });

  group('cierre por inactividad', () {
    setUp(() {
      handler = build(idleStopAfter: const Duration(milliseconds: 40));
    });

    test(
      'en pausa más de lo indicado se para y libera todo; sonando, no',
      () async {
        await download(songs[0]);
        await handler.playAt(songs, 0);
        await drain(const Duration(milliseconds: 80));
        expect(
          handler.nowPlaying.value.songId,
          's0',
          reason: 'sonando no se cierra',
        );

        await handler.pause();
        await drain(const Duration(milliseconds: 20));
        expect(handler.nowPlaying.value.songId, 's0', reason: 'aún no');
        await drain(const Duration(milliseconds: 60));
        expect(handler.nowPlaying.value.songId, isNull);
        expect(
          handler.playbackState.value.processingState,
          AudioProcessingState.idle,
        );
        expect(player.log, contains('stop'));
      },
    );

    test(
      'una interrupción que no acaba pasa a pausa de verdad y después se cierra',
      () async {
        await download(songs[0]);
        await handler.playAt(songs, 0);
        handler.handleInterruption(
          AudioInterruptionEvent(true, AudioInterruptionType.pause),
        );
        expect(handler.playbackState.value.playing, isTrue);
        await drain(const Duration(milliseconds: 60));
        expect(handler.playbackState.value.playing, isFalse);
        expect(handler.nowPlaying.value.songId, 's0');
        await drain(const Duration(milliseconds: 60));
        expect(handler.nowPlaying.value.songId, isNull);
      },
    );

    test('volver a sonar antes de tiempo cancela el cierre', () async {
      await download(songs[0]);
      await handler.playAt(songs, 0);
      await handler.pause();
      await drain(const Duration(milliseconds: 20));
      await handler.togglePlayPause();
      await drain(const Duration(milliseconds: 60));
      expect(handler.nowPlaying.value.songId, 's0');
      expect(player.log, isNot(contains('stop')));
    });
  });
}
