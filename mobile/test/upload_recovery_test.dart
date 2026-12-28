import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:reminiscencia/api_config.dart';
import 'package:reminiscencia/local_audio.dart';
import 'package:reminiscencia/shared_upload.dart';
import 'package:reminiscencia/song.dart';
import 'package:reminiscencia/upload_tracker.dart';
import 'package:reminiscencia/worker_catalog_client.dart';

import 'support/fake_worker.dart';
import 'support/fakes.dart';

/// De elegir un archivo a que la canción esté en la biblioteca y suene, también cuando algo falla por el camino (ADR-0059).
/// El servidor de estas pruebas solo publica lo que encuentra donde la app le dice que está: los 404 de las canciones
/// recién subidas venían de que la app le decía otro sitio.
void main() {
  late Directory work;
  late FakeWorker worker;
  late FakePollTimer timers;
  late TitleConverter converter;
  late DateTime now;
  late Map<String, List<int>> kept;
  late int fingerprints;
  late List<Duration> waits;
  late List<UploadTracker> trackers;

  setUp(() async {
    work = await Directory.systemTemp.createTemp('subida_recuperada');
    worker = FakeWorker();
    timers = FakePollTimer();
    converter = TitleConverter();
    now = DateTime(2026, 12, 28, 10);
    kept = {};
    fingerprints = 0;
    waits = [];
    trackers = [];
  });

  tearDown(() async {
    for (final tracker in trackers) {
      await tracker.idle();
    }
    await work.delete(recursive: true);
  });

  UploadTracker tracker({void Function(UploadEntry entry)? onPublished}) {
    final auth = MemoryAuth();
    final tracker = UploadTracker(
      uploader: SharedUploader(
        client: worker.client,
        converter: converter,
        hasConnection: () async => true,
        workDir: () async => Directory('${work.path}/tmp'),
        retryDelay: Duration.zero,
        random: Random(1),
        authStore: auth,
      ),
      store: UploadsStore(root: () async => Directory('${work.path}/subidas')),
      clock: () => now,
      timer: timers.call,
      random: Random(2),
      routes: ApiRoutes(base: 'https://worker.test'),
      workerCatalog: WorkerCatalogClient(
        auth: auth,
        client: worker.client,
        routes: ApiRoutes(base: 'https://worker.test'),
        delay: (wait) async => waits.add(wait),
        retryJitter: Duration.zero,
        random: Random(3),
      ),
      keepAudio: (id, audio) async => kept[id] ??= await audio.readAsBytes(),
      fingerprinter: (_) async {
        fingerprints += 1;
        return {'hashes': [1], 'offsets': [1]};
      },
      onPublished: onPublished,
    );
    trackers.add(tracker);
    return tracker;
  }

  PickedAudioFile picked(String title) =>
      PickedAudioFile(name: '$title.mp3', path: '/origen/$title.mp3');

  /// Lo que el conversor de estas pruebas escribe para [title].
  List<int> opusOf(String title) => utf8.encode('opus de $title');

  Song inCatalog(String id) {
    final song = worker.songs[id]!;
    return Song(
      id: id,
      title: '${song['title']}',
      artist: '',
      year: null,
      tags: const [],
      folderId: null,
      durationS: 7,
      license: '',
      audio: 'audio/$id.opus',
      sha256: '${song['sha256']}',
    );
  }

  group('dónde ha quedado el audio', () {
    test('subida directa: se publica con el id que dio el almacén, no con el de la app', () async {
      final t = tracker();
      await t.start([picked('Acho PR')]);
      await t.idle();

      expect(worker.lastPublished['upload_id'], 'almacen-1');
      expect(worker.lastPublished['r2_key'], 'entrada/almacen-1/Acho-PR.mp3');
      final entry = t.entries.single;
      expect(entry.stage, UploadStage.published);
      expect(worker.audio[entry.publishedId], opusOf('Acho PR'), reason: 'la canción pública suena');
      t.dispose();
    });

    test('por trozos: con el id de la subida', () async {
      worker.presigned = false;
      worker.onPublish = (_) {
        expect(worker.inbox.keys.single, 'entrada/${worker.lastPublished['upload_id']}/Vals.mp3');
        return null;
      };
      final t = tracker();
      await t.start([picked('Vals')]);
      await t.idle();

      expect(worker.published, hasLength(1));
      expect(worker.lastPublished.containsKey('r2_key'), isFalse);
      expect(t.entries.single.stage, UploadStage.published);
      t.dispose();
    });

    test('directa: con el envío basta; no se pide ninguna confirmación que, si falla, obligue a mandarlo otra vez', () async {
      final t = tracker();
      await t.start([picked('Vals')]);
      await t.idle();
      expect(worker.log.where((request) => request.contains('/api/upload/')), ['POST /api/upload/presign']);
      expect(worker.sends, 1);
      expect(worker.inbox, isEmpty, reason: 'no se queda ninguna copia en el servidor');
      t.dispose();
    });

    test('un envío que falla no da ningún sitio: no se publica nada', () async {
      worker.unreachable = true;
      final t = tracker();
      await t.start([picked('Vals')]);
      await t.idle();
      expect(t.entries.single.stage, UploadStage.failed);
      expect(t.entries.single.receipt, isNull);
      expect(worker.published, isEmpty);
      t.dispose();
    });
  });

  group('el audio se queda en el teléfono', () {
    test('ya está guardado con el id definitivo cuando la canción se da por publicada', () async {
      List<int>? keptAtPublication;
      final t = tracker(onPublished: (entry) => keptAtPublication = kept[entry.publishedId]);
      await t.start([picked('Vals')]);
      await t.idle();
      expect(keptAtPublication, opusOf('Vals'));
      t.dispose();
    });

    test('una canción retirada que vuelve suena con el audio que ya tenía: el de aquí no se guarda', () async {
      worker.onPublish = (_) => FakeWorker.json(200, {
        'ok': true,
        'version': 3,
        'event': <String, Object?>{},
        'songs': [
          {'id': 'S9', 'title': 'Vals', 'artist': '', 'status': 'republished'},
        ],
      });
      final t = tracker();
      await t.start([picked('Vals')]);
      await t.idle();
      expect(t.entries.single.publishedId, 'S9');
      expect(kept, isEmpty);
      t.dispose();
    });

    test('ya estaba en la biblioteca (409): vale su id, y el audio solo si es el mismo fichero', () async {
      for (final sameFile in [true, false]) {
        kept.clear();
        worker.onPublish = (_) => FakeWorker.json(409, {
          'ok': false,
          'code': 'duplicate',
          'error': 'Ya existía.',
          'existing': {'id': 'S9', 'title': 'Vals', 'artist': ''},
          'same_content': sameFile,
        });
        final t = tracker();
        await t.start([picked('Vals')]);
        await t.idle();
        final entry = t.entries.single;
        expect(entry.stage, UploadStage.published);
        expect(entry.publishedId, 'S9');
        expect(entry.statusText, kAlreadyPublishedLabel);
        expect(kept, sameFile ? {'S9': opusOf('Vals')} : isEmpty);
        t.dispose();
      }
    });
  });

  group('si no se puede publicar ahora, se publica después sin enviar nada otra vez', () {
    test('servidor caído: lo intenta cuatro veces y sigue cada minuto', () async {
      worker.onPublish = (_) => FakeWorker.json(503, {'ok': false, 'error': 'ocupado'});
      final t = tracker();
      await t.start([picked('Vals')]);
      await t.idle();

      final entry = t.entries.single;
      expect(entry.awaitingPublication, isTrue);
      expect(t.provisionalSongs().single.uploadStatus, kPublishingLabel, reason: 'suena mientras tanto');
      expect(waits, const [Duration(seconds: 1), Duration(seconds: 3), Duration(seconds: 9)]);
      expect(timers.active, hasLength(1));

      worker.onPublish = null;
      timers.fire();
      await t.idle();
      expect(entry.stage, UploadStage.published);
      expect(worker.sends, 1);
      expect(fingerprints, 1, reason: 'la huella tampoco se calcula otra vez');
      expect(timers.active, isEmpty, reason: 'nada pendiente: sin temporizador');
      t.dispose();
    });

    test('sin red con varias: solo lo intenta la primera, y al volver salen todas en orden', () async {
      final sent = Completer<void>();
      worker.onPublish = (_) async {
        await sent.future;
        throw const SocketException('sin red');
      };
      final t = tracker();
      await t.start([picked('Uno'), picked('Dos'), picked('Tres')]);
      sent.complete();
      await t.idle();
      expect(worker.published, hasLength(4), reason: 'la primera y sus tres reintentos');
      expect(t.entries.every((e) => e.awaitingPublication), isTrue);

      worker.onPublish = null;
      worker.published.clear();
      timers.fire();
      await t.idle();
      expect(
        [for (final body in worker.published) ((body['songs']! as List).single as Map)['title']],
        ['Uno', 'Dos', 'Tres'],
      );
      expect(t.summary, '3 de 3 publicadas');
      expect(worker.sends, 3);
      t.dispose();
    });

    test('la app se cierra entre el envío y la publicación: se publica al abrirla, aunque pasen días', () async {
      for (final away in const [Duration(minutes: 1), Duration(days: 3)]) {
        final title = 'Vals ${away.inMinutes}';
        worker.onPublish = (_) => throw const SocketException('sin red');
        final before = tracker();
        await before.start([picked(title)]);
        await before.idle();
        before.dispose();
        final sends = worker.sends;
        final asked = worker.lastPublished;
        expect(asked['upload_id'], startsWith('almacen-'));

        now = now.add(away);
        worker.onPublish = null;
        final after = tracker();
        await after.restore();
        await after.idle();
        final entry = after.entries.single;
        expect(entry.title, title);
        expect(entry.stage, UploadStage.published);
        expect(worker.audio[entry.publishedId], opusOf(title));
        expect(kept[entry.publishedId], opusOf(title));
        expect(worker.sends, sends, reason: 'el audio ya estaba en el almacén');
        // La misma petición, también con el sitio donde quedó el audio: se guarda al enviarlo.
        expect(worker.lastPublished, asked);
        after.dispose();
      }
    });

    test('la respuesta se pierde después de publicar: al repetir queda publicada una vez', () async {
      worker.loseReply = true;
      final t = tracker();
      await t.start([picked('Vals')]);
      await t.idle();
      expect(worker.published, hasLength(2));
      expect(worker.songs, hasLength(1));
      expect(t.entries.single.stage, UploadStage.published);
      expect(kept.keys.single, t.entries.single.publishedId);
      t.dispose();
    });

    test('en segundo plano no se intenta; al volver, enseguida', () async {
      worker.onPublish = (_) => FakeWorker.json(503, {'ok': false, 'error': 'ocupado'});
      final t = tracker();
      await t.start([picked('Vals')]);
      await t.idle();
      t.setForeground(false);
      expect(timers.active, isEmpty);
      final attempts = worker.published.length;
      await t.checkNow();
      await t.idle();
      expect(worker.published, hasLength(attempts));

      worker.onPublish = null;
      t.setForeground(true);
      await t.idle();
      expect(t.entries.single.stage, UploadStage.published);
      t.dispose();
    });
  });

  group('la publica el servidor por su cuenta porque la app no ha llegado a hacerlo', () {
    Future<UploadTracker> leftWithoutPublishing(List<PickedAudioFile> files) async {
      worker.onPublish = (_) => throw const SocketException('sin red');
      final before = tracker();
      await before.start(files);
      await before.idle();
      before.dispose();
      now = now.add(const Duration(minutes: 30));
      return tracker();
    }

    test('entra con el título, el artista y el álbum: se los da la app al pedir la firma', () async {
      final after = await leftWithoutPublishing([
        const PickedAudioFile(
          name: 'BbY WOW (año 2).wav',
          path: '/origen/1.wav',
          artist: 'KAROL G',
          youtubePlaylistId: 'PLabc_123',
          youtubePlaylistName: 'Mañana será bonito',
        ),
      ]);
      worker.reconcile();
      expect(worker.songs.values.single, containsPair('title', 'BbY WOW (año 2)'));
      expect(worker.songs.values.single, containsPair('artist', 'KAROL G'));
      expect(worker.details.values.single['album'], {
        'id': 'PLabc_123',
        'name': 'Mañana será bonito',
      }, reason: 'el mismo id que manda al publicar');
      after.dispose();
    });

    test('si solo tenía el nombre del fichero, la app le da los datos al volver, aunque ya vea la canción en el catálogo', () async {
      final after = await leftWithoutPublishing([picked('Uno'), picked('Dos')]);
      worker.details.clear(); // Lo que se envió con una app anterior.
      worker.reconcile();
      Iterable<Object?> titles() => worker.songs.values.map((song) => song['title']);
      expect(titles(), ['Uno.mp3', 'Dos.mp3']);

      // El catálogo llega mientras se publica la primera: sacar la huella y mandarla tarda más que leerlo.
      final reply = Completer<void>();
      worker.onPublish = (_) async {
        await reply.future;
        return null;
      };
      await after.restore();
      await after.reconcile([for (final id in worker.songs.keys) inCatalog(id)]);
      expect(after.summary, '2 de 2 publicadas');
      reply.complete();
      await after.idle();
      expect(titles(), ['Uno', 'Dos']);
      expect(timers.active, isEmpty, reason: 'ya no hay nada que decirle');

      // Y una sola vez: lo que se sincronice después no lo repite.
      final requests = worker.published.length;
      await after.reconcile([for (final id in worker.songs.keys) inCatalog(id)]);
      after.setForeground(false);
      after.setForeground(true);
      await after.idle();
      expect(worker.published, hasLength(requests));
      after.dispose();
    });
  });

  test('una que el servidor no consigue publicar no deja a las demás sin turno', () async {
    final sent = Completer<void>();
    worker.onPublish = (_) async {
      await sent.future;
      return worker.lastPublished['title'] == 'Uno'
          ? FakeWorker.json(503, {'ok': false, 'error': 'No se ha podido guardar.'})
          : null;
    };
    final t = tracker();
    await t.start([picked('Uno'), picked('Dos'), picked('Tres')]);
    sent.complete();
    await t.idle();
    for (var minute = 0; minute < 3; minute++) {
      timers.fire();
      await t.idle();
    }
    expect(
      {for (final entry in t.entries) entry.title: entry.stage},
      {'Uno': UploadStage.publishing, 'Dos': UploadStage.published, 'Tres': UploadStage.published},
    );
    worker.onPublish = null;
    timers.fire();
    await t.idle();
    expect(t.summary, '3 de 3 publicadas');
    expect(worker.sends, 3);
    t.dispose();
  });

  group('lo que dejó a medias la 1.4.84, que no guardaba dónde había quedado el audio', () {
    /// La subida tal como la dejaba escrita si la app se cerraba antes de publicar.
    Future<UploadTracker> left({required bool inStore}) async {
      final folder = await Directory('${work.path}/subidas').create(recursive: true);
      const key = 'P0123456789abcdef';
      final opus = await File('${folder.path}/$key.opus').writeAsBytes(opusOf('Vals'));
      if (inStore) worker.inbox['entrada/almacen-9/Vals.mp3'] = opusOf('Vals');
      await File('${folder.path}/subidas.json').writeAsString(
        jsonEncode({
          'version': 1,
          'subidas': [
            {
              'key': key,
              'name': 'Vals.mp3',
              'title': 'Vals',
              'stage': 'publishing',
              'opus': opus.path,
              'duration_s': 7,
              'baseline': null,
              'saved_at': now.subtract(const Duration(days: 2)).millisecondsSinceEpoch,
              'error': null,
            },
          ],
        }),
      );
      return tracker();
    }

    test('se publica sola al abrir la app; si el servidor no tiene el audio, se le vuelve a enviar', () async {
      for (final inStore in [true, false]) {
        worker = FakeWorker();
        final t = await left(inStore: inStore);
        await t.restore();
        await t.idle();
        final entry = t.entries.single;
        expect(entry.stage, UploadStage.published, reason: 'en el almacén: $inStore');
        expect(worker.audio[entry.publishedId], opusOf('Vals'));
        expect(kept[entry.publishedId], opusOf('Vals'));
        expect(worker.sends, inStore ? 0 : 1);
        t.dispose();
      }
    });

    test('si su audio ya no está en el teléfono, lo dice en vez de seguir «pendiente» para siempre', () async {
      final t = await left(inStore: true);
      t.setForeground(false);
      await t.restore();
      await File(t.entries.single.opusPath!).delete();
      t.setForeground(true);
      await t.idle();
      expect(t.entries.single.statusText, 'Error: ya no está su audio en este teléfono.');
      expect(worker.published, isEmpty);
      expect(timers.active, isEmpty);
      t.dispose();
    });
  });

  group('el servidor no encuentra el audio (424)', () {
    test('se vuelve a enviar una vez, solo, y se publica', () async {
      worker.onPublish = (attempt) {
        if (attempt == 1) worker.inbox.clear();
        return null;
      };
      final t = tracker();
      await t.start([picked('Vals')]);
      await t.idle();
      final entry = t.entries.single;
      expect(worker.sends, 2);
      expect(entry.stage, UploadStage.published);
      expect(worker.audio[entry.publishedId], opusOf('Vals'));
      expect(converter.titles, ['Vals'], reason: 'sin convertir de nuevo');
      t.dispose();
    });

    test('si tampoco así, lo dice y deja reintentar', () async {
      worker.onPublish = (_) {
        worker.inbox.clear();
        return null;
      };
      final t = tracker();
      await t.start([picked('Vals')]);
      await t.idle();
      final entry = t.entries.single;
      expect(worker.sends, 2, reason: 'una sola vez, no sin fin');
      expect(entry.stage, UploadStage.failed);
      expect(entry.canRetry, isTrue);
      expect(entry.statusText, 'Error: No encuentro el audio de «Vals».');

      worker.onPublish = null;
      await t.retry(entry.key);
      await t.idle();
      expect(entry.stage, UploadStage.published);
      expect(worker.sends, 3);
      t.dispose();
    });

    test('las demás no esperan a que se vuelva a enviar', () async {
      worker.onPublish = (attempt) {
        if (attempt == 1) worker.inbox.removeWhere((key, _) => key.endsWith('/Uno.mp3'));
        return null;
      };
      final t = tracker();
      await t.start([picked('Uno'), picked('Dos')]);
      await t.idle();
      expect(t.summary, '2 de 2 publicadas');
      t.dispose();
    });
  });

  test('un rechazo definitivo queda como error, y si al final estaba en la biblioteca se resuelve solo', () async {
    worker.onPublish = (_) => FakeWorker.json(400, {'ok': false, 'error': 'No se puede.'});
    final t = tracker();
    await t.start([picked('Vals')]);
    await t.idle();
    final entry = t.entries.single;
    expect(entry.statusText, 'Error: No se puede.');
    expect(worker.published, hasLength(1), reason: 'un rechazo no se repite');

    await t.reconcile([
      Song(
        id: 'S77',
        title: 'Con otro título',
        artist: '',
        year: null,
        tags: const [],
        folderId: null,
        durationS: 7,
        license: '',
        audio: 'audio/S77.opus',
        sha256: entry.contentSha256!,
      ),
    ]);
    expect(entry.stage, UploadStage.published);
    expect(entry.publishedId, 'S77');
    expect(kept['S77'], opusOf('Vals'));
    t.dispose();
  });

  group('la lista de subidas se vacía sola', () {
    /// Lo que hace la biblioteca cuando ve la canción en el catálogo.
    Future<void> seen(UploadTracker t, UploadEntry entry) async {
      await t.reconcile([inCatalog(entry.publishedId!)]);
      await t.discardAudio(entry.key);
    }

    test('lo publicado se quita medio minuto después de acabar con la última', () async {
      final t = tracker();
      await t.start([picked('Uno'), picked('Dos')]);
      await t.idle();
      await seen(t, t.entries.first);
      await seen(t, t.entries.last);
      expect(t.summary, '2 de 2 publicadas', reason: 'da tiempo a verlo');
      expect(timers.active.single.period, kPublishedLinger);
      expect(t.entries.where((entry) => entry.fingerprint != null), isEmpty, reason: 'unos 300 KB por canción');

      timers.fire();
      expect(t.entries, isEmpty);
      expect(t.sections, isEmpty);
      expect(timers.active, isEmpty);
      t.dispose();
    });

    test('con alguna en marcha siguen todas; con alguna que ha fallado, queda solo esa', () async {
      worker.onPublish = (_) => worker.lastPublished['title'] == 'Dos'
          ? FakeWorker.json(503, {'ok': false, 'error': 'ocupado'})
          : null;
      final t = tracker();
      await t.start([picked('Uno'), picked('Dos')]);
      await t.idle();
      await seen(t, t.entries.first);
      expect(timers.active.single.period, kPublishPollInterval, reason: '«1 de 2 publicadas»: todavía no se quita nada');

      worker.onPublish = (_) => FakeWorker.json(400, {'ok': false, 'error': 'No se puede.'});
      timers.fire();
      await t.idle();
      expect(timers.active.single.period, kPublishedLinger);
      timers.fire();
      expect(t.entries.single.statusText, 'Error: No se puede.');
      t.dispose();
    });

    test('la que está sonando desde aquí no se quita hasta que deja de sonar; al cerrar no queda ningún temporizador', () async {
      final t = tracker();
      await t.start([picked('Vals')]);
      await t.idle();
      final entry = t.entries.single;
      await t.reconcile([inCatalog(entry.publishedId!)]);
      expect(timers.active, isEmpty);
      await t.discardAudio(entry.key);
      expect(timers.active, hasLength(1));
      t.dispose();
      expect(timers.active, isEmpty);
    });
  });

  group('la fila «Publicándose…»', () {
    test('dura hasta que la canción está en el catálogo cargado, y no vuelve si luego se elimina', () async {
      final t = tracker();
      await t.start([picked('Vals')]);
      await t.idle();
      final id = t.entries.single.publishedId!;
      expect(t.provisionalSongs(), hasLength(1), reason: 'el catálogo cargado aún no la trae');

      final song = inCatalog(id);
      expect(t.provisionalSongs(catalogIds: {id}), isEmpty);
      await t.reconcile([song]);
      expect(t.provisionalSongs(), isEmpty);

      // La eliminan de la biblioteca: el catálogo llega sin ella.
      await t.reconcile([
        Song(
          id: 'S1',
          title: 'Otra',
          artist: '',
          year: null,
          tags: const [],
          folderId: null,
          durationS: 7,
          license: '',
          audio: 'audio/S1.opus',
        ),
      ]);
      expect(t.provisionalSongs(catalogIds: {'S1'}), isEmpty);
      t.dispose();
    });

    test('si el catálogo llega antes que la respuesta, se reconoce por su contenido y no se duplica', () async {
      final reply = Completer<void>();
      worker.onPublish = (_) async {
        await reply.future;
        return null;
      };
      final log = <UploadEntry>[];
      final t = tracker(onPublished: log.add);
      await t.start([picked('Vals')]);
      final entry = t.entries.single;
      final id = 'S${entry.contentSha256!.substring(0, 16)}';
      worker.songs[id] = {'title': 'Vals', 'sha256': entry.contentSha256};
      await t.reconcile([inCatalog(id)]);
      expect(entry.stage, UploadStage.published);
      expect(entry.publishedId, id);

      reply.complete();
      await t.idle();
      expect(entry.publishedId, id);
      expect(log, hasLength(1), reason: 'se avisa una sola vez');
      expect(kept[id], opusOf('Vals'));
      t.dispose();
    });
  });
}
