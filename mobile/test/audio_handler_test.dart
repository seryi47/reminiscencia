// ignore_for_file: experimental_member_use

import 'dart:async';
import 'dart:io';

import 'package:audio_service/audio_service.dart';
import 'package:audio_session/audio_session.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:just_audio/just_audio.dart';
import 'package:reminiscencia/app_error.dart';
import 'package:reminiscencia/covers.dart';
import 'package:reminiscencia/library_store.dart';
import 'package:reminiscencia/playback.dart';
import 'package:reminiscencia/song.dart';
import 'package:reminiscencia/sonidos_audio_handler.dart';
import 'package:reminiscencia/youtube_audio_source.dart';

import 'support/fake_audio_player.dart';
import 'support/fake_network.dart';
import 'support/fakes.dart';

/// El reproductor real (SonidosAudioHandler) con just_audio simulado: arranque, cola, errores, parones y cierre.
void main() {
  late Directory root;
  late LibraryStore store;
  late FakeAudioPlayer player;
  late SonidosAudioHandler handler;

  /// El temporizador de los reintentos: la prueba lo dispara cuando quiere.
  late FakePollTimer retries;

  /// La conectividad del teléfono. Por defecto, hay red.
  late FakeNetwork network;
  final songs = [for (var i = 0; i < 4; i++) fakeSong('s$i')];

  /// Lo que contesta la biblioteca cuando el reproductor le pregunta si tiene el audio de una canción: el código HTTP, o
  /// null si no contesta. Y las veces que se le ha preguntado, por id.
  late int? Function(String id) library;
  late List<String> asked;

  Future<void> download(Song song) async =>
      (await store.audioFile(song)).writeAsBytes([1, 2, 3]);

  /// Pone a descargar una fuente que guarda, como hace el reproductor al pedírsela a su servidor local. Aquí la descarga
  /// falla enseguida (las pruebas no salen del equipo), pero para el handler ya ha empezado.
  void startDownload(AudioSource source) => runZonedGuarded(
    () => unawaited(
      (source as LockCachingAudioSource).request().then(
        (_) {},
        onError: (_) {},
      ),
    ),
    (_, _) {},
  );

  /// Deja que terminen las operaciones encadenadas del handler (cola de órdenes y temporizadores cortos), tarden lo que
  /// tarden: con el equipo cargado, una espera fija se queda corta. Con una carga colgada o una búsqueda que no ha llegado no hay a
  /// qué esperar: se esperaría a que venciera su plazo.
  Future<void> drain([Duration wait = const Duration(milliseconds: 20)]) async {
    await Future<void>.delayed(wait);
    if (!player.hanging && !player.arriving) await handler.idle();
  }

  Future<void> until(String what, bool Function() ok) async {
    for (var i = 0; !ok(); i += 1) {
      if (i == 3000) fail('no ha llegado a pasar: $what');
      await Future<void>.delayed(const Duration(milliseconds: 1));
    }
  }

  SonidosAudioHandler build({
    CoverCache? covers,
    Duration idleStopAfter = kIdleStopAfter,
    Duration stallTimeout = kStallTimeout,
    Duration tailWait = kTailWait,
    Duration seekWait = kSeekWait,
    Duration giveUpAfter = kGiveUpAfter,
    List<Duration> retryDelays = const [],
    Future<bool> Function()? isOnline,
  }) => SonidosAudioHandler(
    store,
    covers: covers,
    player: player,
    configureSession: false,
    idleStopAfter: idleStopAfter,
    stallTimeout: stallTimeout,
    tailWait: tailWait,
    seekWait: seekWait,
    // Sin reintentos con espera, salvo en las pruebas que tratan de eso.
    retryDelays: retryDelays,
    retryTimer: retries.call,
    giveUpAfter: giveUpAfter,
    isOnline: isOnline ?? network.isOnline,
    connectivityChanges: network.changes,
  );

  setUp(() async {
    root = await Directory.systemTemp.createTemp('reproductor');
    retries = FakePollTimer();
    network = FakeNetwork();
    library = (_) => 200;
    asked = [];
    store = LibraryStore(
      root: () async => root,
      client: MockClient((request) async {
        expect(request.method, 'HEAD', reason: 'solo pregunta, no baja nada');
        final id = request.url.pathSegments.last.replaceAll('.opus', '');
        asked.add(id);
        final status = library(id);
        if (status == null) throw http.ClientException('sin respuesta');
        return http.Response('', status);
      }),
    );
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

    /// Las canciones que ve Android (notificación y pantalla de bloqueo), en orden, desde ahora.
    List<String?> published() {
      final ids = <String?>[];
      final sub = handler.mediaItem.skip(1).listen((item) => ids.add(item?.id));
      addTearDown(sub.cancel);
      return ids;
    }

    test('al pulsar «Siguiente» el título cambia una vez: no vuelve un momento a la anterior', () async {
      await handler.playAt(songs, 0);
      final ids = published();
      await handler.playNext();
      await drain();
      expect(ids, ['s1']);
    });

    test('al tocar otra canción de la lista, tampoco', () async {
      await handler.playAt(songs, 0);
      final ids = published();
      await handler.playAt(songs, 2);
      await drain();
      expect(ids, ['s2']);
    });

    test('al tocar otra lista no se ve un momento la canción que ocupa el puesto de la anterior', () async {
      await handler.playAt(songs, 3);
      final other = [for (var i = 0; i < 5; i++) fakeSong('t$i')];
      final ids = published();
      await handler.playAt(other, 1);
      await drain();
      expect(ids, ['t1'], reason: 'ni «t3», el puesto en el que iba la otra lista');
    });

    test('mientras suena, los avisos del reproductor no rehacen la notificación', () async {
      await handler.playAt(songs, 0);
      final ids = published();
      for (var second = 1; second <= 20; second += 1) {
        player.setState(ProcessingState.ready, position: Duration(seconds: second));
      }
      await drain();
      expect(ids, isEmpty);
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

  group('cola con canciones que no se pueden preparar', () {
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
      'si falla, prueba la otra dirección y, agotadas, pasa a la siguiente aunque haya que transmitirla',
      () async {
        await handler.playAt(songs, 1);
        player.fail(1);
        await drain();
        expect(player.loads.last.initialIndex, 1);
        expect(
          player.loads.last.uriAt(1).host,
          isNot(player.loads.first.uriAt(1).host),
        );
        player.fail(1);
        await drain();

        // Agotadas. Hay red, así que s2 puede sonar aunque no esté guardada: antes se saltaba a la siguiente guardada y, si no
        // había ninguna, se paraba diciendo que no había conexión.
        expect(player.loads.last.initialIndex, 2);
        expect(player.loads.last.streamedAt(2), isTrue);
        expect(handler.nowPlaying.value.songId, 's2');
        expect(player.playing, isTrue);
        expect(handler.playbackError.value, contains('«Canción s1»'));
        expect(handler.playbackError.value, contains('Paso a la siguiente'));
        expect(
          handler.playbackError.value,
          isNot(contains('no hay conexión')),
          reason: 'hay conexión: no se le echa la culpa',
        );
      },
    );

    test(
      'tras un fallo, los siguientes intentos van directos, sin la descarga que guarda',
      () async {
        await handler.playAt(songs, 1);
        expect(player.loads.last.savedWhileStreaming(1), isTrue);
        player.fail(1);
        await drain();
        expect(player.loads.last.streamedAt(1), isTrue);
        expect(player.loads.last.savedWhileStreaming(1), isFalse);
        expect(
          player.loads.last.savedWhileStreaming(2),
          isTrue,
          reason: 'solo la que ha fallado',
        );
      },
    );

    test(
      'si la tocada falla al prepararse, playAt no lanza y el camino de error decide',
      () async {
        await download(songs[2]);
        player.failingIndexes.addAll([0, 1]);
        await handler.playAt(songs, 0);
        await drain();
        expect(player.loads.last.initialIndex, 2);
        expect(handler.nowPlaying.value.songId, 's2');
        expect(player.playing, isTrue);
      },
    );

    test(
      'tocar una canción rota de la misma cola no bloquea nada (se quedaba en «Cargando audio…» para siempre)',
      () async {
        await download(songs[2]);
        await handler.playAt(songs, 2);
        player.failingIndexes.addAll([0, 1]);
        // Con la misma cola cargada basta buscar (ADR-0049), pero si la canción de destino falla, just_audio no da la
        // búsqueda por acabada: la orden se quedaba esperando, y con ella todas las que venían detrás.
        await handler.playAt(songs, 0).timeout(const Duration(seconds: 2));
        expect(player.log, contains('seek:0'));
        await drain();
        expect(player.loads.last.initialIndex, 2);
        expect(handler.nowPlaying.value.songId, 's2');
        // Y las órdenes siguientes funcionan.
        await handler.playAt(songs, 3).timeout(const Duration(seconds: 2));
        expect(handler.nowPlaying.value.songId, 's3');
        expect(player.playing, isTrue);
      },
    );

    test(
      'tocar otra vez la que falló vuelve a cargarla desde su primera dirección, no busca en la fuente rota',
      () async {
        await download(songs[2]);
        await handler.playAt(songs, 0);
        final first = player.loads.last.uriAt(0);
        player.failingIndexes.addAll([0, 1]);
        player.fail(0);
        await drain();
        expect(handler.nowPlaying.value.songId, 's2');

        player.failingIndexes.clear();
        player.log.clear();
        await handler.playAt(songs, 0);
        expect(player.log, isNot(contains('seek:0')));
        expect(player.loads.last.initialIndex, 0);
        expect(player.loads.last.uriAt(0), first);
        expect(handler.nowPlaying.value.songId, 's0');
        expect(player.playing, isTrue);
        expect(handler.playbackError.value, isNull);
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
        expect(handler.nowPlaying.value.songId, 's2');
        expect(player.playing, isTrue);
      },
    );

    test(
      'si no queda nada que pueda sonar, para y lo dice; al pulsar reproducir lo vuelve a intentar',
      () async {
        player.failingIndexes.add(3);
        await handler.playAt(songs, 3);
        await drain();
        expect(player.playing, isFalse);
        expect(handler.nowPlaying.value.playing, isFalse);
        expect(handler.nowPlaying.value.buffering, isFalse);
        expect(
          handler.playbackError.value,
          'No se pudo reproducir «Canción s3». No queda ninguna otra que pueda sonar.',
        );
        // La canción sigue a la vista (en pausa) y el servicio no recibe idle.
        expect(handler.nowPlaying.value.songId, 's3');
        expect(
          handler.playbackState.value.processingState,
          isNot(AudioProcessingState.idle),
        );

        player.failingIndexes.clear();
        await handler.togglePlayPause();
        expect(player.playing, isTrue);
        expect(player.processingState, ProcessingState.ready);
        expect(handler.playbackError.value, isNull);
      },
    );

    test('el aviso de por qué se ha saltado una canción se quita al pasar de canción', () async {
      player.failingIndexes.add(0);
      await handler.playAt(songs, 0);
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(handler.playbackError.value, contains('Canción s0'));
      player.advanceTo(2);
      expect(handler.nowPlaying.value.songId, 's2');
      expect(handler.playbackError.value, isNull);
    });
  });

  // El fallo del 2026-12-27 en el móvil: una canción recién publicada cuyo audio daba 404 durante minutos, con la Wi-Fi bien, y
  // la app diciendo «no está guardada y no hay conexión. No quedan canciones que sonar sin conexión.».
  group('con red, el aviso dice la verdad (ADR-0060)', () {
    test('la biblioteca no tiene el audio (404): lo dice y pasa a la siguiente, sin más intentos', () async {
      library = (id) => id == 's0' ? 404 : 200;
      player.failingIndexes.add(0);
      await handler.playAt(songs, 0);
      await drain();
      expect(asked, ['s0']);
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.playing, isTrue);
      expect(
        handler.playbackError.value,
        'El audio de «Canción s0» no está en la biblioteca. Paso a la siguiente.',
      );
      expect(
        [for (final load in player.loads) load.initialIndex],
        [0, 1],
        reason: 'las dos direcciones son el mismo bucket: un 404 no se arregla en la otra',
      );
    });

    test('una sola canción en la cola y 404: se para, y no habla de la conexión', () async {
      library = (_) => 404;
      player.failingIndexes.add(0);
      await handler.playAt([songs[0]], 0);
      await drain();
      expect(player.playing, isFalse);
      expect(
        handler.playbackError.value,
        'El audio de «Canción s0» no está en la biblioteca. No queda ninguna otra que pueda sonar.',
      );
    });

    test(
      'la biblioteca no responde un momento: se espera con «Cargando audio…» y suena sola cuando vuelve',
      () async {
        handler = build(retryDelays: kRetryDelays);
        library = (_) => null;
        player.failingIndexes.add(1);
        await handler.playAt(songs, 1);
        await drain();
        expect(player.loads, hasLength(2), reason: 'las dos direcciones');
        final waiting = handler.nowPlaying.value;
        expect(waiting.songId, 's1', reason: 'no salta');
        expect(waiting.playing, isTrue);
        expect(waiting.buffering, isTrue);
        expect(handler.playbackError.value, isNull);
        expect(
          handler.playbackState.value.processingState,
          AudioProcessingState.buffering,
          reason: 'el servicio sigue en primer plano mientras espera',
        );

        expect(retries.active.single.period, const Duration(seconds: 2));

        player.failingIndexes.clear();
        retries.fire();
        await drain();
        expect(handler.nowPlaying.value.songId, 's1');
        expect(player.playing, isTrue);
        expect(player.processingState, ProcessingState.ready);
        expect(
          player.loads.last.uriAt(1),
          player.loads.first.uriAt(1),
          reason: 'empieza otra vez por la primera dirección',
        );
      },
    );

    test('reintenta en el punto en que se quedó, no desde el principio', () async {
      handler = build(retryDelays: kRetryDelays);
      await handler.playAt(songs, 0);
      player.setState(ProcessingState.ready, position: const Duration(seconds: 70));
      library = (_) => 503;
      player.failingIndexes.add(0);
      player.fail(0);
      await drain();
      player.failingIndexes.clear();
      retries.fire();
      await drain();
      expect(player.loads.last.initialIndex, 0);
      expect(player.loads.last.initialPosition, const Duration(seconds: 70));
      expect(player.playing, isTrue);
    });

    test('agotados los reintentos salta, y dice que es la biblioteca la que no responde', () async {
      handler = build(retryDelays: kRetryDelays);
      library = (_) => null;
      await download(songs[2]);
      player.failWhen = (index, source) => index != 2;
      await handler.playAt(songs, 0);
      for (var i = 0; i < kRetryDelays.length; i += 1) {
        await drain();
        expect(handler.nowPlaying.value.songId, 's0');
        retries.fire();
      }
      await drain();
      expect(
        [for (final timer in retries.timers) timer.period.inSeconds],
        [2, 4, 8],
      );
      expect(handler.nowPlaying.value.songId, 's2');
      // Dos direcciones en el primer intento y en cada uno de los tres reintentos. s1 no está guardada: con una biblioteca que
      // no contesta tampoco iba a llegar, así que se pasa de largo.
      expect(
        [for (final load in player.loads) load.initialIndex],
        [0, 0, 0, 0, 0, 0, 0, 0, 2],
      );
      expect(
        handler.playbackError.value,
        'No se pudo cargar «Canción s0»: la biblioteca no responde. Paso a la siguiente.',
      );
    });

    test('los reintentos se acaban: no vuelve a probar en el acto porque la conectividad diga que hay red', () async {
      handler = build(retryDelays: kRetryDelays);
      library = (_) => 503;
      player.failingIndexes.add(0);
      await handler.playAt([songs[0]], 0);
      await drain();
      expect(
        player.loads,
        hasLength(2),
        reason: 'una por dirección, y a esperar: antes recargaba sin parar',
      );
      expect(network.watches, 0, reason: 'la red no ha faltado: no hay cambio que esperar');
      for (var i = 0; i < kRetryDelays.length; i += 1) {
        retries.fire();
        await drain();
      }
      expect(player.loads, hasLength(2 * (1 + kRetryDelays.length)));
      expect(handler.nowPlaying.value.playing, isFalse);
      expect(
        handler.playbackError.value,
        'No se pudo cargar «Canción s0»: la biblioteca no responde. No queda ninguna otra que pueda sonar.',
      );
    });

    test('con un servidor que acepta la conexión y no contesta no se insiste sin fin', () async {
      handler = build(
        stallTimeout: const Duration(milliseconds: 30),
        giveUpAfter: const Duration(milliseconds: 100),
        retryDelays: List.filled(50, const Duration(seconds: 2)),
      );
      library = (_) => null;
      await download(songs[3]);
      player.hangWhen = (index, source) => index != 3;
      final watch = Stopwatch()..start();
      unawaited(handler.playAt(songs, 0));
      await until('pasa a la guardada', () {
        retries.fire();
        return handler.nowPlaying.value.songId == 's3' && player.playing;
      });
      // El tope, más el intento que estuviera a medias. Sin él, 50 reintentos de dos direcciones: más de 3 s.
      expect(watch.elapsed, lessThan(const Duration(milliseconds: 1500)));
      expect(
        [for (final load in player.loads) load.initialIndex],
        isNot(contains(1)),
        reason: 's1 y s2 tampoco iban a llegar',
      );
      expect(handler.playbackError.value, contains('la biblioteca no responde'));
    });

    test('con la biblioteca fallando no recorre toda la cola: a la tercera seguida, solo lo guardado', () async {
      final many = [for (var i = 0; i < 9; i++) fakeSong('m$i')];
      library = (_) => 503;
      await download(many[7]);
      player.failWhen = (index, source) => index != 7;
      await handler.playAt(many, 0);
      await drain();
      expect(
        [for (final load in player.loads) load.initialIndex],
        [0, 0, 1, 1, 2, 2, 7],
      );
      expect(handler.nowPlaying.value.songId, 'm7');
      expect(player.playing, isTrue);
    });

    test('con repetir todo y todas rotas se para: no da vueltas sin fin', () async {
      player.loopModeValue = LoopMode.all;
      for (final song in songs) {
        await download(song);
      }
      network.online = false;
      player.failingIndexes.addAll([0, 1, 2, 3]);
      await handler.playAt(songs, 0);
      await drain();
      final loads = player.loads.length;
      expect(player.playing, isFalse);
      expect(handler.playbackError.value, contains('No quedan canciones'));
      await drain(const Duration(milliseconds: 60));
      expect(player.loads, hasLength(loads));
    });

    test('un fallo mucho después de haberse recuperado vuelve a tener todos sus intentos', () async {
      await handler.playAt(songs, 0);
      final first = player.loads.last.uriAt(0);
      player.setState(ProcessingState.ready, position: const Duration(seconds: 20));
      player.fail(0);
      await drain();
      expect(player.loads.last.uriAt(0), isNot(first));
      // Suena un minuto más y vuelve a fallar: es otro corte, no el tercero del mismo.
      player.setState(ProcessingState.ready, position: const Duration(seconds: 80));
      player.fail(0);
      await drain();
      expect(handler.nowPlaying.value.songId, 's0', reason: 'no salta');
      expect(player.loads.last.initialPosition, const Duration(seconds: 80));
      expect(player.playing, isTrue);
    });

    test('en aleatorio, tras un fallo suena la que tocaba después, no la de debajo en la lista', () async {
      player.shuffleEnabled = true;
      player.shuffleIndicesValue = [2, 0, 3, 1];
      library = (id) => id == 's0' ? 404 : 200;
      player.failingIndexes.add(0);
      await handler.playAt(songs, 0);
      await drain();
      expect(handler.nowPlaying.value.songId, 's3');
    });

    test('el mismo fallo, que just_audio avisa dos veces, gasta un solo intento', () async {
      handler = build(retryDelays: kRetryDelays);
      library = (_) => null;
      player.failingIndexes.add(0);
      await handler.playAt([songs[0]], 0);
      await drain();
      // Llega tarde un aviso más del mismo fallo.
      player.reportError(0, 'Source error', 0);
      await drain();
      expect(
        [for (final timer in retries.timers) timer.period.inSeconds],
        [2],
        reason: 'sigue en el primer reintento',
      );
    });

    test('el aviso de una carga cancelada (ERROR_ABORT) no es un fallo de la canción', () async {
      await handler.playAt(songs, 0);
      final loads = player.loads.length;
      player.reportError(kLoadAbortedCode, 'Connection aborted', 0);
      await drain();
      expect(player.loads, hasLength(loads));
      expect(handler.playbackError.value, isNull);
      expect(asked, isEmpty);
    });
  });

  group('una canción que no llega no bloquea el reproductor (ADR-0060)', () {
    test('tocar otra mientras la primera se queda cargando la hace sonar al momento', () async {
      player.hangWhen = (index, source) => index == 0;
      final stuck = handler.playAt(songs, 0);
      await drain();
      expect(handler.nowPlaying.value.songId, 's0');
      expect(handler.nowPlaying.value.buffering, isTrue);
      expect(handler.nowPlaying.value.playing, isTrue);

      final watch = Stopwatch()..start();
      await handler.playAt(songs, 2);
      expect(watch.elapsed, lessThan(const Duration(seconds: 1)));
      expect(handler.nowPlaying.value.songId, 's2');
      expect(player.playing, isTrue);
      expect(player.processingState, ProcessingState.ready);
      await stuck;
      await drain();
      expect(handler.nowPlaying.value.songId, 's2', reason: 'la primera ya no pinta nada');
      expect(handler.playbackError.value, isNull);
    });

    test('la primera carga colgada no retiene a las siguientes: se suelta el reproductor, y nadie ve una pausa', () async {
      player.hangWhen = (index, source) => index == 0;
      unawaited(handler.playAt(songs, 0));
      await drain();
      final paused = <PlaybackState>[];
      final sub = handler.playbackState.listen((state) {
        if (!state.playing || state.processingState == AudioProcessingState.idle) {
          paused.add(state);
        }
      });
      addTearDown(sub.cancel);
      await handler.playAt(songs, 1);
      await drain();
      expect(player.log, contains('stop'));
      expect(player.blockedLoads, 0, reason: 'just_audio no la habría empezado nunca');
      expect(paused, isEmpty, reason: 'el servicio saldría de primer plano');
      expect(player.playing, isTrue);
    });

    test('con la siguiente pedida desde «Siguiente» y otra carga colgada detrás, sigue sonando', () async {
      player.hangWhen = (index, source) => index <= 1;
      unawaited(handler.playAt(songs, 0));
      await drain();
      unawaited(handler.playNext());
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(handler.nowPlaying.value.playing, isTrue);
      await handler.playNext();
      await drain();
      expect(handler.nowPlaying.value.songId, 's2');
      expect(player.playing, isTrue);
      expect(player.blockedLoads, 0);
    });

    test('aunque Android no conteste al soltarlo', () async {
      handler = build(seekWait: const Duration(milliseconds: 40));
      player
        ..hangWhen = ((index, _) => index == 0)
        ..stopHangs = true;
      unawaited(handler.playAt(songs, 0));
      await until('se queda cargando', () => player.hanging);
      await handler.playAt(songs, 1).timeout(const Duration(seconds: 2));
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.playing, isTrue);
    });

    test('ni al parar la música: la cierra igual', () async {
      handler = build(seekWait: const Duration(milliseconds: 40));
      await handler.playAt(songs, 0);
      player.stopHangs = true;
      await handler.stop().timeout(const Duration(seconds: 2));
      expect(handler.nowPlaying.value.songId, isNull);
      expect(handler.playbackState.value.processingState, AudioProcessingState.idle);
    });

    test('una carga que ya ha terminado no obliga a soltar nada', () async {
      await handler.playAt(songs, 0);
      await handler.playAt([songs[2], songs[3]], 0);
      await drain();
      expect(player.log, isNot(contains('stop')));
    });

    test('un vídeo de YouTube que no contesta acaba, lo dice y deja el reproductor libre', () async {
      handler = build(stallTimeout: const Duration(milliseconds: 40));
      player.hangWhen = (index, source) => source is! LockCachingAudioSource;
      await expectLater(
        handler.playStream(
          id: 'v1',
          title: 'Vídeo',
          artist: '',
          uri: Uri.parse('https://example.test/v1'),
        ),
        throwsA(
          isA<AppException>().having(
            (error) => error.message,
            'message',
            'YouTube no responde. Vuelve a intentarlo.',
          ),
        ),
      );
      expect(handler.nowPlaying.value.songId, isNull);
      await handler.playAt(songs, 1);
      expect(player.playing, isTrue);
      expect(player.blockedLoads, 0);
    });

    test('varios toques seguidos: suena la última, y las de en medio ni se cargan', () async {
      player.hangWhen = (index, source) => index == 0;
      final orders = [
        handler.playAt(songs, 0),
        handler.playAt(songs, 1),
        handler.playAt(songs, 3),
      ];
      await Future.wait(orders);
      await drain();
      expect(handler.nowPlaying.value.songId, 's3');
      expect(player.playing, isTrue);
      expect(
        [for (final load in player.loads) load.initialIndex],
        isNot(contains(1)),
      );
    });

    test('«Siguiente» mientras carga: va a la siguiente (just_audio ignora la búsqueda)', () async {
      player.hangWhen = (index, source) => index == 0;
      unawaited(handler.playAt(songs, 0));
      await drain();
      await handler.playNext();
      await drain();
      expect(player.loads.last.initialIndex, 1);
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.playing, isTrue);
    });

    test(
      'una dirección que acepta la conexión y no contesta cuenta como fallo a su plazo, y se prueba otra',
      () async {
        handler = build(stallTimeout: const Duration(milliseconds: 40));
        player.hangWhen = (index, source) => source is LockCachingAudioSource;
        await handler.playAt(songs, 0).timeout(const Duration(seconds: 2));
        await drain(const Duration(milliseconds: 30));
        expect(player.loads, hasLength(2));
        expect(
          player.loads.last.uriAt(0).host,
          isNot(player.loads.first.uriAt(0).host),
        );
        expect(player.loads.last.savedWhileStreaming(0), isFalse);
        expect(player.playing, isTrue);
        expect(player.processingState, ProcessingState.ready);
      },
    );

    test('una descarga parada no se vuelve a usar al cambiar de cola: iría directa', () async {
      handler = build(stallTimeout: const Duration(milliseconds: 30));
      player.hangWhen = (index, source) => source is LockCachingAudioSource;
      await handler.playAt(songs, 0);
      startDownload(player.loads.first.sources[0]);
      await drain(const Duration(milliseconds: 30));
      await handler.playAt([songs[0], songs[1]], 0);
      expect(player.loads.last.savedWhileStreaming(0), isFalse);
      expect(player.processingState, ProcessingState.ready);
    });

    test('pausar mientras se prepara: cuando está lista, no arranca', () async {
      player.hangWhen = (index, source) => index == 0;
      final order = handler.playAt(songs, 0);
      await drain();
      expect(handler.nowPlaying.value.playing, isTrue);
      await handler.togglePlayPause();
      expect(handler.nowPlaying.value.playing, isFalse);
      player.finishLoad();
      await order;
      await drain();
      expect(player.playing, isFalse);
      expect(handler.nowPlaying.value.songId, 's0');
      await handler.togglePlayPause();
      expect(player.playing, isTrue);
    });

    test('parar mientras se prepara: no suena nada después', () async {
      player.hangWhen = (index, source) => index == 0;
      final order = handler.playAt(songs, 0);
      await drain();
      await handler.stop();
      await order;
      await drain();
      expect(player.playing, isFalse);
      expect(handler.nowPlaying.value.songId, isNull);
    });

    test('tocar otra cola mientras carga un vídeo de YouTube no espera a que acabe', () async {
      player.hangWhen = (index, source) => source is! LockCachingAudioSource;
      final video = handler.playStream(
        id: 'v1',
        title: 'Vídeo',
        artist: '',
        uri: Uri.parse('https://example.test/v1'),
      );
      await drain();
      await handler.playAt(songs, 1).timeout(const Duration(seconds: 1));
      await video;
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.playing, isTrue);
    });

    test('dos colas seguidas con la misma canción a medio bajar comparten la descarga', () async {
      // just_audio no corta la descarga al cambiar de cola: otra fuente escribiría a la vez en el mismo fichero temporal.
      await handler.playAt(songs, 0);
      final running = player.loads.last.sources[0];
      startDownload(running);
      await handler.playAt([songs[0], songs[3]], 0);
      expect(player.loads.last.sources[0], same(running));
      expect(
        player.loads.last.sources[1],
        isNot(same(player.loads.first.sources[3])),
        reason: 'las que no habían empezado no se guardan',
      );
      // Cuando acaba y el fichero está, suena desde él.
      await download(songs[0]);
      await handler.playAt([songs[0], songs[1]], 0);
      expect(player.loads.last.uriAt(0).scheme, 'file');
    });
  });

  // Al pararse por un error, just_audio vuelve a dar la posición del último arranque, salto o pausa. Comprobado en Android: tras
  // 15 s sonando daba 0:00.018.
  group('por dónde iba una canción cuando se corta (ADR-0060)', () {
    const heard = Duration(minutes: 2, seconds: 10);

    test('sin red: la barra se queda en el corte, y al volver sigue por ahí, no desde el principio', () async {
      await handler.playAt(songs, 1);
      player.playFor(heard);
      await drain();
      expect(handler.progress.value.position, greaterThanOrEqualTo(heard));

      network.online = false;
      player.fail(1);
      await drain();
      expect(player.position, Duration.zero, reason: 'lo que dice just_audio');
      expect(handler.progress.value.position, heard);
      expect(handler.playbackState.value.updatePosition, heard);
      expect(handler.progress.value.playing, isFalse, reason: 'no avanza mientras espera');
      expect(handler.nowPlaying.value.playing, isTrue);

      network.online = true;
      await drain();
      expect(player.loads.last.initialIndex, 1);
      expect(player.loads.last.initialPosition, heard);
      expect(player.playing, isTrue);
      expect(handler.progress.value.playing, isTrue);
    });

    test('con red y otra dirección que va, sigue por donde iba', () async {
      await handler.playAt(songs, 0);
      player.playFor(heard);
      player.fail(0);
      await drain();
      expect(player.loads.last.initialPosition, heard);
      expect(player.playing, isTrue);
    });

    test('cuenta desde la última pausa, no desde el primer arranque', () async {
      await handler.playAt(songs, 0);
      player.playFor(const Duration(seconds: 40));
      await handler.pause();
      await handler.play();
      player.playFor(const Duration(seconds: 25));
      player.fail(0);
      await drain();
      expect(player.loads.last.initialPosition, const Duration(seconds: 65));
    });

    test('no cuenta más de lo que había cargado, aunque el aviso del corte llegue tarde', () async {
      await handler.playAt(songs, 0);
      player.playFor(const Duration(seconds: 30));
      // La app estuvo parada un rato: por la hora, llevaría 3 minutos.
      player.setState(
        ProcessingState.ready,
        position: const Duration(seconds: 30),
        buffered: const Duration(seconds: 50),
      );
      player.playFor(const Duration(minutes: 3));
      player.fail(0);
      await drain();
      expect(player.loads.last.initialPosition, const Duration(seconds: 50));
    });

    test('sin red, una a la que la lista llegó sola se espera si ya llevaba un rato sonando', () async {
      await download(songs[0]);
      await download(songs[2]);
      await handler.playAt(songs, 0);
      player.advanceTo(1);
      player.playFor(heard);
      network.online = false;
      player.fail(1);
      await drain();
      expect(
        handler.nowPlaying.value.songId,
        's1',
        reason: 'solo se salta la que no ha empezado a sonar',
      );
      expect(handler.playbackError.value, contains('Seguirá sola'));
    });

    test('si la pausaron antes del corte, «Reproducir» sigue por donde se pausó', () async {
      await handler.playAt(songs, 0);
      player.playFor(heard);
      await handler.pause();
      player.fail(0);
      await drain();
      expect(handler.progress.value.position, heard);
      await handler.play();
      expect(player.loads.last.initialPosition, heard);
    });

    test('«Anterior» tras el corte vuelve al principio de la misma canción, no a la de antes', () async {
      network.online = false;
      await handler.playAt(songs, 1);
      player.playFor(heard);
      player.fail(1);
      await drain();
      await handler.playPrevious();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.loads.last.initialIndex, 1);
      expect(player.loads.last.initialPosition, Duration.zero);
    });

    test('esperando datos o al acabar la lista, la barra tampoco avanza', () async {
      await handler.playAt([songs[0]], 0);
      await drain();
      expect(handler.progress.value.playing, isTrue);
      player.setState(ProcessingState.buffering, position: const Duration(seconds: 9));
      await drain();
      expect(handler.progress.value.playing, isFalse);
      expect(handler.progress.value.position, const Duration(seconds: 9));
      player.setState(ProcessingState.ready);
      await drain();
      expect(handler.progress.value.playing, isTrue);
      player.setState(ProcessingState.completed, position: const Duration(minutes: 3));
      await drain();
      expect(handler.progress.value.playing, isFalse);
    });

    test('mientras vuelve a cargar, la barra ya está donde va a seguir', () async {
      await handler.playAt(songs, 0);
      player.playFor(heard);
      player.hangWhen = (index, source) => true;
      player.fail(0);
      await drain();
      expect(player.hanging, isTrue);
      expect(handler.progress.value.position, heard);
      player.finishLoad();
      await drain();
      expect(handler.progress.value.position, greaterThanOrEqualTo(heard));
      expect(player.playing, isTrue);
    });
  });

  // Lo que encontró una revisión independiente antes de publicar la 1.4.85: órdenes que se cruzan con otra a medias.
  group('órdenes cruzadas (ADR-0060)', () {
    /// La lista tarda en llegar a Android, y hasta entonces sigue la de antes.
    const travel = Duration(milliseconds: 60);

    group('dos seguidas mientras llega la portada de la canción tocada', () {
      late Completer<http.Response> cover;
      late bool requested;
      final list = [
        for (var i = 0; i < 4; i++) fakeSong('c$i', cover: 'covers/c$i.jpg'),
      ];

      setUp(() async {
        cover = Completer<http.Response>();
        requested = false;
        final covers = CoverCache(
          root: () async => Directory('${root.path}/portadas'),
          client: MockClient((_) {
            requested = true;
            return cover.future;
          }),
        );
        await covers.init();
        handler = build(covers: covers);
      });

      tearDown(() => cover.complete(http.Response('', 404)));

      test('un doble toque: suena y se ve la canción', () async {
        unawaited(handler.playAt(list, 1));
        await until('pide la portada', () => requested);
        await handler.playAt(list, 1);
        await drain();
        expect(player.playing, isTrue);
        expect(handler.nowPlaying.value.songId, 'c1');
      });

      test('con otra lista sonando, no se queda con el título de una canción de la anterior', () async {
        await handler.playAt(songs, 0);
        unawaited(handler.playAt(list, 1));
        await until('pide la portada', () => requested);
        await handler.playAt(list, 2);
        await drain();
        expect(player.loads.last.initialIndex, 2);
        expect(handler.nowPlaying.value.songId, 'c2');
      });
    });

    test('tocar otra de la misma lista se ve en el acto, sin esperar turno ni a que llegue', () async {
      await handler.playAt(songs, 0);
      player.playFor(const Duration(seconds: 90));
      player
        ..slowSeeks = true
        ..holdIndexStream = true;
      final order = handler.playAt(songs, 2);
      expect(handler.nowPlaying.value.songId, 's2');
      expect(handler.mediaItem.value?.id, 's2');
      expect(handler.progress.value.position, Duration.zero);
      expect(handler.progress.value.playing, isFalse);
      await until('la busca', () => player.arriving);
      player
        ..emitHeldIndex()
        ..arrive();
      await order;
      expect(handler.nowPlaying.value.songId, 's2');
      expect(player.playing, isTrue);
    });

    test('en pausa, tocar una y «Siguiente» antes de que llegue: lo que se ve sonando, suena', () async {
      await handler.playAt(songs, 0);
      await handler.pause();
      player.slowSeeks = true;
      unawaited(handler.playAt(songs, 1));
      await drain();
      expect(player.arriving, isTrue);
      expect(player.playing, isFalse, reason: 's1 todavía no ha llegado');
      unawaited(handler.playNext());
      await drain();
      player.arrive();
      await drain();
      expect(handler.nowPlaying.value.songId, 's2');
      expect(handler.nowPlaying.value.playing, isTrue);
      expect(player.playing, isTrue, reason: 'se ve sonando');
    });

    test('en pausa y sin nada a medias, «Siguiente» no pone la música', () async {
      await handler.playAt(songs, 0);
      await handler.pause();
      await handler.playNext();
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.playing, isFalse);
      expect(handler.nowPlaying.value.playing, isFalse);
    });

    test('tocar una canción con una interrupción pasajera abierta la hace sonar', () async {
      await handler.playAt(songs, 0);
      handler.handleInterruption(
        AudioInterruptionEvent(true, AudioInterruptionType.pause),
      );
      await handler.playAt(songs, 2);
      await drain();
      expect(handler.nowPlaying.value.songId, 's2');
      expect(player.playing, isTrue);
    });

    test('«Siguiente» con una interrupción abierta cambia de canción, pero espera a que acabe', () async {
      await handler.playAt(songs, 0);
      handler.handleInterruption(
        AudioInterruptionEvent(true, AudioInterruptionType.pause),
      );
      await handler.playNext();
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.playing, isFalse, reason: 'sigue la llamada');
      handler.handleInterruption(
        AudioInterruptionEvent(false, AudioInterruptionType.pause),
      );
      expect(player.playing, isTrue);
    });

    test('«Reproducir» sobre una carga ya dada por perdida la vuelve a pedir', () async {
      handler = build(stallTimeout: const Duration(milliseconds: 40));
      player.hangWhen = (_, _) => true;
      unawaited(handler.playAt([songs[0]], 0));
      await until('se queda cargando', () => player.hanging);
      await handler.pause();
      await Future<void>.delayed(const Duration(milliseconds: 100)); // vence el plazo; en pausa no se reintenta
      player.hangWhen = null; // el servidor ya contesta a quien le pida algo nuevo
      await handler.togglePlayPause();
      await drain(const Duration(milliseconds: 60));
      expect(player.playing, isTrue);
      expect(player.processingState, ProcessingState.ready);
      expect(player.blockedLoads, 0);
    });

    test('mientras llega otra lista, la barra se queda al principio: la que avanza es la de antes', () async {
      await handler.playAt([fakeSong('otra')], 0);
      player.playFor(const Duration(seconds: 90));
      await drain();
      player.travelTime = travel;
      final order = handler.playAt(songs, 1);
      await until('va de camino', () => player.travelling);
      expect(handler.nowPlaying.value.songId, 's1');
      expect(handler.progress.value.position, Duration.zero, reason: 'cambia a la vez que el título');
      expect(handler.progress.value.playing, isFalse);
      player.playFor(const Duration(milliseconds: 500));
      await Future<void>.delayed(Duration.zero);
      expect(player.travelling, isTrue);
      expect(handler.progress.value.position, Duration.zero);
      expect(handler.progress.value.playing, isFalse, reason: 'la interfaz la haría avanzar');
      await order;
      expect(handler.progress.value.playing, isTrue);
    });

    test('con otra lista sonando, dos toques seguidos en una nueva: suena la última', () async {
      await handler.playAt([fakeSong('otra')], 0);
      player.travelTime = travel;
      unawaited(handler.playAt(songs, 1));
      await until('va de camino', () => player.travelling);
      await handler.playAt(songs, 3);
      await drain(const Duration(milliseconds: 150));
      expect(player.currentIndex, 3);
      expect(handler.nowPlaying.value.songId, 's3');
      expect(player.playing, isTrue);
    });

    test('«Siguiente» justo después de tocar en otra lista va a la siguiente de la tocada', () async {
      await handler.playAt([for (var i = 0; i < 4; i++) fakeSong('a$i')], 0);
      player.travelTime = travel;
      unawaited(handler.playAt(songs, 2));
      await until('va de camino', () => player.travelling);
      await handler.playNext();
      await drain(const Duration(milliseconds: 150));
      expect(handler.nowPlaying.value.songId, 's3');
      expect(player.loads.last.initialIndex, 3);
    });

    /// Hace [press] en cuanto aparece el título de [id]: la lista nueva ya es la actual, y todavía no se le ha pasado al reproductor.
    void onTitle(String id, void Function() press) {
      void seen() {
        if (handler.nowPlaying.value.songId != id) return;
        handler.nowPlaying.removeListener(seen);
        scheduleMicrotask(() {
          expect(player.loads, hasLength(1), reason: 'aún no se le ha pasado');
          press();
        });
      }

      handler.nowPlaying.addListener(seen);
    }

    test('«Siguiente» en el instante en que aparece la lista nueva: no la busca en la de antes', () async {
      await handler.playAt([for (var i = 0; i < 4; i++) fakeSong('a$i')], 0);
      Future<void>? next;
      onTitle('s2', () => next = handler.playNext());
      await handler.playAt(songs, 2);
      await next;
      await drain();
      expect(handler.nowPlaying.value.songId, 's3');
      expect(player.loads, hasLength(2));
      expect(player.loads.last.initialIndex, 3);
      expect('${player.loads.last.uriAt(3)}', contains('s3'));
    });

    test('un aviso de la lista de antes en ese instante no mueve la barra de la nueva', () async {
      await handler.playAt([for (var i = 0; i < 4; i++) fakeSong('a$i')], 2);
      player.playFor(const Duration(seconds: 90));
      final bars = <Duration>[];
      onTitle('s2', () {
        handler.progress.addListener(() => bars.add(handler.progress.value.position));
        player.playFor(const Duration(milliseconds: 500));
      });
      await handler.playAt(songs, 2);
      await drain();
      expect(bars, isNotEmpty);
      expect(bars.toSet(), {Duration.zero});
    });

    test('tres «Siguiente» seguidos avanzan tres canciones, aunque la primera aún esté cargando', () async {
      player.travelTime = travel;
      unawaited(handler.playAt(songs, 0));
      await until('va de camino', () => player.travelling);
      final orders = [handler.playNext(), handler.playNext(), handler.playNext()];
      expect(handler.nowPlaying.value.songId, 's3', reason: 'se ve en el acto');
      await Future.wait(orders);
      await drain(const Duration(milliseconds: 150));
      expect(player.loads.last.initialIndex, 3);
      expect(handler.nowPlaying.value.songId, 's3');
      expect(player.playing, isTrue);
    });

    test('mover la barra mientras carga: carga ya desde ese punto, y sigue siendo esa canción', () async {
      player.hangWhen = (index, source) => source is LockCachingAudioSource;
      unawaited(handler.playAt(songs, 2));
      await until('se queda cargando', () => player.hanging);
      player.hangWhen = null;
      await handler.seek(const Duration(minutes: 1));
      await drain();
      expect(player.loads.last.initialIndex, 2);
      expect(player.loads.last.initialPosition, const Duration(minutes: 1));
      expect(handler.nowPlaying.value.songId, 's2');
      expect(player.playing, isTrue);
    });

    test('moverla mientras carga y fallar después no lo lleva a la primera de la lista', () async {
      network.online = false;
      player.hangWhen = (_, _) => true;
      unawaited(handler.playAt(songs, 2));
      await until('se queda cargando', () => player.hanging);
      player.hangWhen = null;
      player.failingIndexes.add(2);
      await handler.seek(const Duration(minutes: 1));
      await drain();
      expect(handler.nowPlaying.value.songId, 's2');
      expect(handler.progress.value.position, const Duration(minutes: 1));
      player.failingIndexes.clear();
      network.online = true;
      await drain();
      expect(player.loads.last.initialIndex, 2);
      expect(player.loads.last.initialPosition, const Duration(minutes: 1));
      expect(player.playing, isTrue);
    });

    test('moverla en pausa con la canción cortada no gasta red; «Reproducir» empieza ahí', () async {
      await handler.playAt(songs, 1);
      await handler.pause();
      player.fail(1);
      await drain();
      final loads = player.loads.length;
      await handler.seek(const Duration(minutes: 1));
      await drain();
      expect(player.loads, hasLength(loads));
      expect(handler.progress.value.position, const Duration(minutes: 1));
      expect(player.playing, isFalse);
      await handler.play();
      expect(player.loads.last.initialPosition, const Duration(minutes: 1));
      expect(player.playing, isTrue);
    });

    test('moverla en pausa mientras carga la deja preparada ahí, sin sonar', () async {
      player.hangWhen = (index, source) => source is LockCachingAudioSource;
      unawaited(handler.playAt(songs, 1));
      await until('se queda cargando', () => player.hanging);
      await handler.pause();
      player.hangWhen = null;
      await handler.seek(const Duration(minutes: 1));
      await drain();
      expect(player.loads.last.initialPosition, const Duration(minutes: 1));
      expect(player.playing, isFalse);
      expect(handler.nowPlaying.value.playing, isFalse);
      expect(handler.progress.value.position, const Duration(minutes: 1));
    });

    test('una carga interrumpida que nadie sustituye se vuelve a pedir, una vez', () async {
      player.hangWhen = (_, _) => true;
      unawaited(handler.playAt(songs, 2));
      await until('se queda cargando', () => player.hanging);
      player.hangWhen = null;
      // just_audio se desactiva solo al recibir el error de la canción anterior, y con ello interrumpe la carga en marcha.
      await player.stop();
      await drain();
      expect(handler.nowPlaying.value.songId, 's2');
      expect(player.processingState, ProcessingState.ready);
      expect(player.playing, isTrue);
      expect(
        player.loads.last.savedWhileStreaming(2),
        isTrue,
        reason: 'no ha fallado: se sigue guardando mientras suena',
      );
    });

    test('el error de la canción que se dejaba, que llega tarde, no impide llegar a la nueva', () async {
      await handler.playAt(songs, 0);
      player.slowSeeks = true;
      unawaited(handler.playNext());
      player.fail(0); // se para, y la búsqueda se pierde
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.loads.last.initialIndex, 1);
      expect(player.playing, isTrue);
      expect(player.processingState, ProcessingState.ready);
      expect(handler.playbackError.value, isNull, reason: 's1 no tiene la culpa');
    });

    test('si Android rechaza una búsqueda, se carga desde esa canción', () async {
      await handler.playAt(songs, 0);
      player.refusesSeek = true;
      await handler.playNext();
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.loads.last.initialIndex, 1);
      expect(player.playing, isTrue);
    });

    test('tocar otra mientras se comprueba la red: el fichero roto de la anterior no la hace esperar', () async {
      final answer = Completer<bool>();
      var asking = false;
      handler = build(
        isOnline: () {
          asking = true;
          return answer.future;
        },
      );
      await download(songs[0]);
      player.failingFileIndexes.add(0);
      // Al volver a bajarla, el servidor no contesta.
      player.hangWhen = (index, source) =>
          index == 0 && source is LockCachingAudioSource;
      await handler.playAt(songs, 0);
      await until('mira si hay red', () => asking);
      final order = handler.playAt(songs, 1);
      answer.complete(true);
      await order.timeout(const Duration(seconds: 2));
      expect(player.loads.last.initialIndex, 1);
      expect(handler.nowPlaying.value.songId, 's1');
      expect(
        await (await store.audioFile(songs[0])).exists(),
        isTrue,
        reason: 'ni se borra lo descargado de una canción que ya no se quiere',
      );
    });

    test('una orden que no se puede hacer no deja la barra parada en la canción de antes', () async {
      final missing = Song(
        id: 'L1',
        title: 'Local',
        artist: '',
        year: null,
        tags: const [],
        folderId: null,
        durationS: 60,
        license: '',
        audio: '${root.path}/no-esta.opus',
        local: true,
      );
      player.hangWhen = (index, source) => index == 1;
      unawaited(handler.playAt(songs, 1));
      await until('se queda cargando', () => player.hanging);
      await expectLater(handler.playAt([missing], 0), throwsA(isA<AppException>()));
      player.finishLoad(); // la carga de antes acaba, sin nadie esperándola
      await drain();
      await handler.play();
      player.playFor(const Duration(seconds: 12));
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.playing, isTrue);
      expect(handler.progress.value.position.inSeconds, 12);
      expect(handler.progress.value.playing, isTrue);
    });

    test('al tocar una canción se quita el aviso de la anterior sin esperar a que llegue', () async {
      library = (_) => 404;
      player.failingIndexes.add(0);
      await handler.playAt([songs[0]], 0);
      await drain();
      expect(handler.playbackError.value, isNotNull);
      player.hangWhen = (_, _) => true;
      unawaited(handler.playAt(songs, 1));
      expect(handler.playbackError.value, isNull);
      await until('se queda cargando', () => player.hanging);
    });
  });

  group('vídeos de YouTube (ADR-0021)', () {
    Future<void> watch() => handler.playStream(
      id: 'v',
      title: 'Vídeo',
      artist: 'Canal',
      uri: Uri.parse('https://example.test/video'),
    );

    group('al acabar sigue con la biblioteca', () {
      Future<void> watchThen(List<Song> next) => handler.playStream(
        id: 'v',
        title: 'Vídeo',
        artist: 'Canal',
        uri: Uri.parse('https://example.test/video'),
        next: next,
      );
      Iterable<String> queued() => handler.queue.value.map((item) => item.id);

      test('la cola es el vídeo y después las demás; pasa sola y se puede volver', () async {
        await download(songs[1]);
        await watchThen(songs);
        expect(queued(), ['yt-v', 's0', 's1', 's2', 's3']);
        expect(handler.nowPlaying.value.songId, 'yt-v');
        expect(player.playing, isTrue);
        final sources = player.loads.single.sources;
        expect(sources.first, isA<YoutubeAudioSource>());
        expect(sources.skip(1), everyElement(isNot(isA<YoutubeAudioSource>())));
        expect(player.loads.single.uriAt(2).scheme, 'file', reason: 'las guardadas suenan desde el teléfono');

        player.advanceTo(1);
        await drain();
        expect(handler.nowPlaying.value.songId, 's0');
        await handler.playNext();
        expect(handler.nowPlaying.value.songId, 's1');
        await handler.skipToQueueItem(0);
        expect(handler.nowPlaying.value.songId, 'yt-v');
        expect(player.loads, hasLength(1), reason: 'es la misma cola: no se carga nada otra vez');
      });

      test('una de la biblioteca que falla después se recupera como siempre, sin tocar el vídeo', () async {
        await watchThen(songs);
        player.advanceTo(1);
        await drain();
        await download(songs[0]);
        player.fail(1);
        await drain();
        expect(handler.nowPlaying.value.songId, 's0');
        expect(handler.nowPlaying.value.playing, isTrue);
        expect(player.loads.last.sources.first, isA<YoutubeAudioSource>());
        expect(player.loads.last.uriAt(1).scheme, 'file');
      });

      test('si el que falla es el vídeo, se para y lo dice; no lo busca en la biblioteca', () async {
        await watchThen(songs);
        player.fail(0);
        await drain();
        expect(handler.nowPlaying.value.songId, 'yt-v');
        expect(handler.nowPlaying.value.playing, isFalse);
        expect(handler.playbackError.value, isNotNull);
        expect(asked, isEmpty);
        // Con otra orden vuelve a sonar.
        await handler.play();
        await drain();
        expect(handler.nowPlaying.value.songId, 'yt-v');
        expect(player.playing, isTrue);
      });

      test('después, tocar la biblioteca es otra cola, ya sin el vídeo', () async {
        await watchThen(songs);
        await handler.playAt(songs, 2);
        expect(queued(), ['s0', 's1', 's2', 's3']);
        expect(player.loads.last.sources, everyElement(isNot(isA<YoutubeAudioSource>())));
      });
    });

    test('el que se está bajando lo pide el reproductor directamente a este teléfono', () async {
      final uri = Uri.parse('http://127.0.0.1:4000/audio.wav');
      await handler.playStream(
        id: 'v',
        title: 'Vídeo',
        artist: 'Canal',
        uri: uri,
        arriving: true,
        duration: const Duration(seconds: 200),
        next: songs,
      );
      expect(player.loads.single.sources.first, isA<UriAudioSource>());
      expect(player.loads.single.uriAt(0), uri);
      expect(handler.queue.value.first.id, 'yt-v');
      expect(handler.queue.value.first.duration, const Duration(seconds: 200));
      expect(player.playing, isTrue);
    });

    test('playOrders cuenta lo que se pone y cerrar, no lo que se hace con lo que ya hay', () async {
      var orders = handler.playOrders;
      await handler.playAt(songs, 0);
      expect(handler.playOrders, ++orders);
      await handler.pause();
      await handler.play();
      await handler.playNext();
      await handler.seek(const Duration(seconds: 5));
      expect(handler.playOrders, orders);
      await watch();
      expect(handler.playOrders, ++orders);
      await handler.stop();
      expect(handler.playOrders, ++orders);

      // Una que no se puede poner es una sola orden, aunque por dentro también cierre el reproductor.
      player.failingIndexes.add(0);
      await expectLater(watch(), throwsA(isA<AppException>()));
      expect(handler.playOrders, ++orders);
    });

    test('uno que llega después de su plazo no suena sin canción en pantalla', () async {
      handler = build(stallTimeout: const Duration(milliseconds: 40));
      await handler.playAt(songs, 0);
      player.hangWhen = (_, _) => true;
      await expectLater(watch(), throwsA(isA<AppException>()));
      if (player.hanging) player.finishLoad(); // los datos llegan tarde
      await drain();
      expect(handler.nowPlaying.value.songId, isNull);
      expect(player.playing, isFalse);
    });

    test('pausar mientras carga: cuando está listo, no arranca', () async {
      player.hangWhen = (_, _) => true;
      final order = watch();
      await until('se queda cargando', () => player.hanging);
      expect(handler.nowPlaying.value.songId, 'yt-v');
      expect(handler.nowPlaying.value.playing, isTrue);
      await handler.pause();
      player.finishLoad();
      await order;
      expect(player.playing, isFalse);
      expect(handler.nowPlaying.value.playing, isFalse);
      await handler.play();
      expect(player.playing, isTrue);
    });

    test('si falla porque se ha pedido otra cosa, no la para', () async {
      player.hangWhen = (index, source) => source is! LockCachingAudioSource;
      final order = watch();
      await until('se queda cargando', () => player.hanging);
      final next = handler.playAt(songs, 1);
      await order;
      await next;
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.playing, isTrue);
    });
  });

  group('últimos segundos de una canción con la siguiente rota (ADR-0060)', () {
    const tailWait = Duration(milliseconds: 40);
    // La canción simulada dura 3 min.
    const nearEnd = Duration(minutes: 2, seconds: 58);

    setUp(() {
      handler = build(
        tailWait: tailWait,
        seekWait: const Duration(milliseconds: 20),
      );
    });

    test('la barra al final: Android se queda cargando sin fin; pasa a la siguiente que pueda sonar', () async {
      library = (id) => id == 's1' ? 404 : 200;
      await handler.playAt(songs, 0);
      player.failingIndexes.add(1);
      await handler.seek(nearEnd);
      expect(player.processingState, ProcessingState.buffering);
      expect(handler.nowPlaying.value.songId, 's0', reason: 'primero le da un momento');
      await drain(const Duration(milliseconds: 80));
      expect(handler.nowPlaying.value.songId, 's2');
      expect(player.playing, isTrue);
      expect(player.processingState, ProcessingState.ready);
      expect(
        handler.playbackError.value,
        'El audio de «Canción s1» no está en la biblioteca. Paso a la siguiente.',
        reason: 'el aviso habla de la que ha fallado, no de la que se acababa',
      );
    });

    test('también con una guardada y sin conexión: antes nadie la sacaba de ahí', () async {
      await download(songs[0]);
      await download(songs[2]);
      network.online = false;
      await handler.playAt(songs, 0);
      player.failingIndexes.add(1);
      await handler.seek(nearEnd);
      await drain(const Duration(milliseconds: 80));
      expect(handler.nowPlaying.value.songId, 's2');
      expect(player.playing, isTrue);
      expect(
        handler.playbackError.value,
        '«Canción s1» no está guardada y no hay conexión. Paso a la siguiente.',
      );
    });

    test('si la siguiente llega a tiempo, la canción termina de sonar', () async {
      await handler.playAt(songs, 0);
      player.failingIndexes.add(1);
      await handler.seek(nearEnd);
      player.nextArrives();
      await drain(const Duration(milliseconds: 80));
      expect(handler.nowPlaying.value.songId, 's0');
      expect(player.processingState, ProcessingState.ready);
      expect(player.loads, hasLength(1));
    });

    test('en pausa espera: no cambia de canción por su cuenta', () async {
      await handler.playAt(songs, 0);
      await handler.pause();
      player.failingIndexes.add(1);
      await handler.seek(nearEnd);
      await drain(const Duration(milliseconds: 80));
      expect(handler.nowPlaying.value.songId, 's0');
      expect(player.playing, isFalse);
    });

    test('en la última de la lista no hay a dónde ir, ni falta que hace', () async {
      await handler.playAt(songs, 3);
      await handler.seek(nearEnd);
      await drain(const Duration(milliseconds: 80));
      expect(handler.nowPlaying.value.songId, 's3');
      expect(player.processingState, ProcessingState.ready);
    });

    test('a mitad de canción, esperando datos, no se salta: de eso se ocupa el vigilante de parones', () async {
      await handler.playAt(songs, 0);
      player.setState(
        ProcessingState.buffering,
        position: const Duration(minutes: 1),
        buffered: const Duration(minutes: 1, seconds: 2),
      );
      await drain(const Duration(milliseconds: 80));
      expect(handler.nowPlaying.value.songId, 's0');
    });
  });

  group('en pausa no arranca nada por su cuenta (ADR-0060)', () {
    test('un error en pausa no pone la música; al pulsar reproducir sigue donde estaba', () async {
      await handler.playAt(songs, 0);
      player.setState(ProcessingState.ready, position: const Duration(seconds: 33));
      await handler.pause();
      final loads = player.loads.length;
      player.fail(0);
      await drain();
      expect(player.playing, isFalse, reason: 'antes se ponía a sonar sola');
      expect(handler.nowPlaying.value.playing, isFalse);
      expect(player.loads, hasLength(loads), reason: 'ni gasta red');

      await handler.togglePlayPause();
      expect(player.loads.last.initialIndex, 0);
      expect(player.loads.last.initialPosition, const Duration(seconds: 33));
      expect(player.playing, isTrue);
    });

    test('pausar mientras espera un reintento lo cancela', () async {
      handler = build(retryDelays: kRetryDelays);
      library = (_) => null;
      player.failingIndexes.add(0);
      await handler.playAt([songs[0]], 0);
      await drain();
      expect(retries.active, hasLength(1));
      final loads = player.loads.length;
      await handler.togglePlayPause();
      expect(retries.active, isEmpty);
      expect(handler.nowPlaying.value.playing, isFalse);
      expect(handler.nowPlaying.value.buffering, isFalse);
      player.failingIndexes.clear();
      await drain();
      expect(player.loads, hasLength(loads));
      expect(player.playing, isFalse);
    });

    test('pausar mientras espera la red: cuando vuelve no arranca sola, y deja de decir que lo hará', () async {
      network.online = false;
      player.failingIndexes.add(0);
      await handler.playAt(songs, 0);
      await drain();
      expect(handler.playbackError.value, contains('Seguirá sola'));
      await handler.pause();
      expect(handler.playbackError.value, isNull);
      player.failingIndexes.clear();
      network.online = true;
      await drain();
      expect(player.playing, isFalse);
      expect(handler.nowPlaying.value.playing, isFalse);
    });

    test('un corte durante una llamada: no suena encima; sigue al colgar', () async {
      await handler.playAt(songs, 0);
      player.setState(ProcessingState.ready, position: const Duration(seconds: 12));
      handler.handleInterruption(
        AudioInterruptionEvent(true, AudioInterruptionType.pause),
      );
      player.fail(0);
      await drain();
      expect(player.playing, isFalse, reason: 'sigue la llamada');
      expect(handler.nowPlaying.value.playing, isTrue, reason: 'para el usuario está en espera');
      handler.handleInterruption(
        AudioInterruptionEvent(false, AudioInterruptionType.pause),
      );
      await drain();
      expect(player.playing, isTrue);
      expect(handler.nowPlaying.value.songId, 's0');
      expect(player.loads.last.initialPosition, const Duration(seconds: 12));
    });

    test('«Siguiente» en pausa y con la actual rota: cambia de canción y sigue en pausa', () async {
      await handler.playAt(songs, 0);
      await handler.pause();
      player.fail(0);
      await drain();
      await handler.playNext();
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.loads.last.initialIndex, 1);
      expect(player.playing, isFalse);
    });

    test('mover la barra mientras espera un reintento carga ya desde ese punto', () async {
      handler = build(retryDelays: kRetryDelays);
      library = (_) => null;
      player.failingIndexes.add(0);
      await handler.playAt([songs[0]], 0);
      await drain();
      player.failingIndexes.clear();
      await handler.seek(const Duration(seconds: 50));
      expect(player.loads.last.initialPosition, const Duration(seconds: 50));
      expect(player.playing, isTrue);
      expect(player.processingState, ProcessingState.ready);
    });
  });

  group('sin conexión', () {
    test('la canción tocada se espera, y se dice por qué no suena', () async {
      network.online = false;
      await download(songs[3]);
      player.failingIndexes.add(1);
      await handler.playAt(songs, 1);
      await drain();
      expect(handler.nowPlaying.value.songId, 's1', reason: 'es la que ha elegido');
      expect(player.loads, hasLength(1));
      expect(
        handler.playbackError.value,
        '«Canción s1» no está guardada y no hay conexión. Seguirá sola cuando vuelva.',
      );
      expect(asked, isEmpty, reason: 'sin red no hay a quién preguntar');

      player.failingIndexes.clear();
      network.online = true;
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.playing, isTrue);
      expect(handler.playbackError.value, isNull);
    });

    test('al volver la red, la canción vuelve a tener todos sus intentos', () async {
      handler = build(
        retryDelays: [const Duration(seconds: 2)],
        giveUpAfter: const Duration(milliseconds: 60),
      );
      library = (_) => null;
      player.failingIndexes.addAll([0, 1, 2, 3]);
      await handler.playAt(songs, 0);
      await drain();
      expect(retries.active, isNotEmpty, reason: 'su único reintento');
      network.online = false;
      retries.fire();
      await drain();
      expect(handler.playbackError.value, contains('Seguirá sola cuando vuelva'));

      // Sin cobertura más de lo que se insiste con una canción.
      await Future<void>.delayed(const Duration(milliseconds: 90));
      network.online = true;
      await drain();
      expect(handler.nowPlaying.value.songId, 's0');
      expect(retries.active, isNotEmpty, reason: 'el servidor sigue sin contestar: espera y vuelve a probar');
      expect(handler.nowPlaying.value.playing, isTrue);
    });

    test('si la cola llega sola a una que no está guardada, sigue con la siguiente que sí', () async {
      network.online = false;
      await download(songs[0]);
      await download(songs[3]);
      player.failWhen = (index, source) =>
          source is! UriAudioSource || source.uri.scheme != 'file';
      await handler.playAt(songs, 0);
      expect(player.playing, isTrue);
      player.advanceTo(1);
      await drain();
      expect(handler.nowPlaying.value.songId, 's3');
      expect(player.playing, isTrue);
      expect(
        handler.playbackError.value,
        '«Canción s1» no está guardada y no hay conexión. Paso a la siguiente.',
      );
    });

    test('si no hay ninguna guardada después, la espera', () async {
      network.online = false;
      await download(songs[0]);
      player.failWhen = (index, source) =>
          source is! UriAudioSource || source.uri.scheme != 'file';
      await handler.playAt(songs, 0);
      player.advanceTo(1);
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(handler.playbackError.value, contains('Seguirá sola cuando vuelva'));
    });

    test('si el audio vuelve por su cuenta, se quita el aviso y no se recarga (retrocedería)', () async {
      network.online = false;
      handler = build(stallTimeout: const Duration(milliseconds: 20));
      await handler.playAt(songs, 0);
      player.setState(ProcessingState.buffering, position: const Duration(seconds: 10));
      await drain(const Duration(milliseconds: 50));
      expect(handler.playbackError.value, contains('no hay conexión'));
      player.setState(ProcessingState.ready, position: const Duration(seconds: 11));
      await drain();
      expect(handler.playbackError.value, isNull);
      final loads = player.loads.length;
      network.online = true;
      await drain();
      expect(player.loads, hasLength(loads));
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
        network.online = false; // la red está caída; al volver se pone true (como en la realidad)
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
        network.online = true;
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
      'si la reanudación falla (red inestable), NO se da por vencido: lo vuelve a intentar un poco después',
      () async {
        network.online = false;
        handler = build(
          stallTimeout: const Duration(milliseconds: 40),
          retryDelays: kRetryDelays,
        );
        await handler.playAt(songs, 0);
        player.setState(
          ProcessingState.buffering,
          position: const Duration(seconds: 5),
        );
        await drain(const Duration(milliseconds: 120));
        // Vuelve la red pero la fuente AÚN falla: la reanudación no cuaja.
        player.failingIndexes.add(0);
        network.online = true;
        await drain(const Duration(milliseconds: 80));
        expect(
          handler.nowPlaying.value.songId,
          's0',
          reason: 'no salta a otra ni se da por vencido',
        );
        // La fuente se recupera: ahora SÍ reanuda y suena, al siguiente reintento.
        expect(retries.active.single.period, kRetryDelays.first);
        player.failingIndexes.remove(0);
        retries.fire();
        await drain(const Duration(milliseconds: 80));
        expect(handler.nowPlaying.value.songId, 's0');
        expect(player.playing, isTrue, reason: 'reanuda en el segundo intento');
        expect(player.processingState, ProcessingState.ready);
        expect(player.loads.last.initialPosition, const Duration(seconds: 5));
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
        await handler.playAt(songs, 1); // transmitida (no guardada)
        final loads = player.loads.length;
        network.online = false;
        player.fail(1);
        await drain(const Duration(milliseconds: 80));
        expect(
          player.loads.length,
          loads,
          reason: 'sin red no se agotan fallbacks ni se salta',
        );
        expect(handler.nowPlaying.value.songId, 's1');
        network.online = true;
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

    test('si está entera, el que se equivoca de duración es el catálogo: ni se borra ni se vuelve a bajar', () async {
      final file = await store.audioFile(songs[0]);
      await file.writeAsBytes(await File('../tests/fixtures/tono-prueba.opus').readAsBytes());
      player.setDuration(const Duration(seconds: 10)); // catálogo: 185 s
      await handler.playAt(songs, 0);
      await drain();
      expect(await file.exists(), isTrue);
      expect(player.loads, hasLength(1));
      expect(player.playing, isTrue);
    });

    test('la duración de la canción de antes, que llega con la nueva de camino, no la da por truncada', () async {
      await download(songs[0]);
      await handler.playAt([fakeSong('corta')], 0);
      player
        ..travelTime = const Duration(milliseconds: 60)
        ..nextDuration = const Duration(seconds: 185);
      final order = handler.playAt(songs, 0);
      await until('va de camino', () => player.travelling);
      player.setDuration(const Duration(seconds: 30));
      await order;
      await drain();
      expect(await (await store.audioFile(songs[0])).exists(), isTrue);
      expect(player.loads, hasLength(2), reason: 'ni se vuelve a cargar');
      expect(player.playing, isTrue);
    });
  });

  group('descargadas SIN red: nunca se borran (principio: no depender de la red)', () {
    test(
      'un fichero descargado que falla SIN conexión NO se borra: se preserva y pasa a otra descargada',
      () async {
        network.online = false;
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
        network.online = false;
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

    test('al activarlo, Android recibe el mismo orden que sigue «Siguiente»', () async {
      // shuffle() de just_audio no se lo pasa: la lista seguía sola por un orden y «Siguiente» iba por otro.
      await handler.playAt(songs, 1);
      await handler.setShuffle(true);
      expect(player.shuffleIndices, [1, 3, 2, 0]);
      expect(player.androidOrder, player.shuffleIndices);
      expect(player.audioSources, hasLength(songs.length), reason: 'la cola sigue entera');
      await handler.playNext();
      expect(handler.nowPlaying.value.songId, 's3');
    });

    test('en la última, «Siguiente» baraja otra vez y pasa a la segunda del orden nuevo', () async {
      player.shuffleEnabled = true;
      player.shuffleIndicesValue = [2, 0, 3, 1];
      await handler.playAt(songs, 1);
      await handler.playNext();
      await drain();
      expect(player.shuffleIndices, [1, 3, 2, 0]);
      expect(player.androidOrder, player.shuffleIndices);
      expect(
        handler.nowPlaying.value.songId,
        's3',
        reason: 'si empezara por otra, las de en medio no sonarían',
      );
    });

    test('en la primera, «Anterior» va a la última del orden, no de la lista', () async {
      player.shuffleEnabled = true;
      player.shuffleIndicesValue = [2, 0, 3, 1];
      await handler.playAt(songs, 2);
      await handler.playPrevious();
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
    });
  });

  // just_audio, al acabar la lista, sigue diciendo que suena, y si se le pide que suene no hace nada (comprobado en Android).
  group('al acabar la lista', () {
    Future<void> finish() async {
      player.playFor(const Duration(minutes: 3));
      player.setState(ProcessingState.completed);
      await drain();
    }

    test('se para y vuelve al principio de la canción; «Reproducir» la pone otra vez', () async {
      await handler.playAt(songs, 3);
      await finish();
      expect(handler.nowPlaying.value.songId, 's3');
      expect(handler.nowPlaying.value.playing, isFalse);
      expect(handler.nowPlaying.value.buffering, isFalse);
      expect(handler.playbackState.value.playing, isFalse, reason: 'el servicio sale de primer plano');
      expect(player.playing, isFalse);
      expect(handler.progress.value.position, Duration.zero);
      expect(handler.progress.value.playing, isFalse);

      await handler.togglePlayPause();
      await drain();
      expect(handler.nowPlaying.value.songId, 's3');
      expect(player.playing, isTrue);
      expect(player.processingState, ProcessingState.ready);
      expect(player.position, Duration.zero);
      expect(handler.progress.value.playing, isTrue);
    });

    test('«Siguiente» y tocar una canción la ponen en marcha otra vez', () async {
      await handler.playAt(songs, 3);
      await finish();
      await handler.playNext();
      await drain();
      expect(handler.nowPlaying.value.songId, 's0');
      expect(player.playing, isTrue);
      expect(player.processingState, ProcessingState.ready);

      await handler.playAt(songs, 3);
      await finish();
      await handler.playAt(songs, 1);
      await drain();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.playing, isTrue);
      expect(player.processingState, ProcessingState.ready);
    });

    test('llevar la barra hacia atrás la deja ahí, en pausa', () async {
      await handler.playAt(songs, 3);
      await finish();
      await handler.seek(const Duration(minutes: 1));
      await drain();
      expect(handler.progress.value.position, const Duration(minutes: 1));
      expect(player.playing, isFalse);
      final loads = player.loads.length;
      await handler.play();
      expect(player.loads, hasLength(loads), reason: 'ya está cargada: basta con que suene');
      expect(player.position, const Duration(minutes: 1));
      expect(player.playing, isTrue);
    });

    test('llevar la barra al final de la última canción también la acaba, sin esperar', () async {
      await handler.playAt(songs, 3);
      for (var i = 0; i < 2; i += 1) {
        await handler
            .seek(const Duration(minutes: 3))
            .timeout(const Duration(seconds: 1));
        await drain();
        expect(handler.nowPlaying.value.songId, 's3');
        expect(handler.nowPlaying.value.playing, isFalse);
        expect(handler.progress.value.position, Duration.zero);
      }
      await handler.play();
      expect(player.processingState, ProcessingState.ready);
      expect(player.playing, isTrue);
    });

    test('en pausa y con la barra llevada al final, «Reproducir» empieza de nuevo', () async {
      await handler.playAt(songs, 3);
      await handler.pause();
      await handler.seek(const Duration(minutes: 3));
      await drain();
      expect(player.processingState, ProcessingState.completed);
      await handler.play();
      await drain();
      expect(player.processingState, ProcessingState.ready);
      expect(player.position, Duration.zero);
      expect(player.playing, isTrue);
    });

    test('un vídeo de YouTube que se acaba también se puede volver a poner', () async {
      await handler.playStream(
        id: 'v',
        title: 'Vídeo',
        artist: 'Canal',
        uri: Uri.parse('https://example.test/video'),
      );
      await finish();
      expect(handler.nowPlaying.value.playing, isFalse);
      await handler.togglePlayPause();
      await drain();
      expect(handler.nowPlaying.value.songId, 'yt-v');
      expect(player.processingState, ProcessingState.ready);
      expect(player.playing, isTrue);
    });
  });

  group('«Siguiente» y «Anterior» en los extremos', () {
    test('sin repetir, la lista da la vuelta por los dos lados', () async {
      await handler.playAt(songs, 3);
      await handler.playNext();
      expect(handler.nowPlaying.value.songId, 's0');
      await handler.playPrevious();
      expect(handler.nowPlaying.value.songId, 's3');
    });

    test('con repetir una, los dos la empiezan otra vez', () async {
      player.loopModeValue = LoopMode.one;
      await handler.playAt(songs, 1);
      player.playFor(const Duration(seconds: 50));
      await handler.playNext();
      expect(handler.nowPlaying.value.songId, 's1');
      expect(player.position, Duration.zero);
    });

    test('sin nada cargado no hacen nada', () async {
      await handler.playNext();
      await handler.playPrevious();
      await handler.seek(const Duration(seconds: 3));
      expect(player.log, isEmpty);
      expect(handler.nowPlaying.value, NowPlaying.none);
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

    test('no llega con una orden recién dada: vuelve a contar desde ella', () async {
      handler = build(idleStopAfter: const Duration(milliseconds: 120));
      await download(songs[0]);
      await handler.playAt(songs, 0);
      await handler.pause();
      await Future<void>.delayed(const Duration(milliseconds: 80));
      player.hangWhen = (_, _) => true;
      final order = handler.playAt([songs[1], songs[2]], 0);
      await Future<void>.delayed(const Duration(milliseconds: 80));
      expect(handler.nowPlaying.value.songId, 's1', reason: 'antes se cerraba a media carga');
      player.finishLoad();
      await order;
      expect(player.playing, isTrue);
    });

    test('ni con otra de la misma lista, aunque tarde en llegar', () async {
      handler = build(idleStopAfter: const Duration(milliseconds: 120));
      await handler.playAt(songs, 0);
      await handler.pause();
      await Future<void>.delayed(const Duration(milliseconds: 80));
      player.slowSeeks = true;
      final order = handler.playAt(songs, 1);
      await Future<void>.delayed(const Duration(milliseconds: 80));
      expect(handler.nowPlaying.value.songId, 's1');
      player.arrive();
      await order;
      expect(player.playing, isTrue);
    });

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
