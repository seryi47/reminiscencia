import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/api_config.dart';
import 'package:reminiscencia/auth_store.dart';
import 'package:reminiscencia/fingerprint.dart';
import 'package:reminiscencia/local_audio.dart';
import 'package:reminiscencia/shared_upload.dart';
import 'package:reminiscencia/upload_fingerprint.dart';
import 'package:reminiscencia/upload_tracker.dart';
import 'package:reminiscencia/worker_catalog_client.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fakes.dart';

/// ADR-0048 Fase B (2026-12-23): la APK calcula la huella acústica del Opus que sube y la adjunta al JSON
/// de `POST /api/buzon/publish` como `fingerprint:{hashes:[...], offsets:[...]}` por canción, para que el
/// Worker pueda deduplicar por GRABACIÓN idéntica contra su base D1. Aquí verificamos:
///   1) con un fingerprinter mockeado → el JSON del POST incluye `fingerprint` en cada canción;
///   2) si el fingerprinter devuelve null → el POST sale igualmente, SIN el campo (robustez: nunca bloquea).
///
/// Se mockea el fingerprinter porque decodificar audio real necesita ffmpeg nativo, que no corre en el
/// `flutter test` de este Mac.

class _Converter implements AudioConverter {
  _Converter();
  final int bytes = 20;
  final double durationS = 7;
  @override
  Future<ConvertedAudio> convert({
    required String inputPath,
    required String outputPath,
    required String title,
  }) async {
    await File(outputPath).writeAsBytes(List<int>.generate(bytes, (i) => i % 251));
    return ConvertedAudio(durationS: durationS, channels: 2, bitrate: 48000, bytes: bytes);
  }

  @override
  Future<void> cancel() async {}
}

final ApiRoutes _fakeRoutes = ApiRoutes(base: 'https://worker.test');

Future<void> _pump() async {
  await Future<void>.delayed(Duration.zero);
  await Future<void>.delayed(Duration.zero);
  await Future<void>.delayed(Duration.zero);
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{
      kAuthPreferenceKey: 'contraseña-worker',
    });
  });

  late Directory work;
  late List<http.Request> uploadRequests;
  late List<http.Request> workerRequests;
  late int workerVersion;

  setUp(() async {
    work = await Directory.systemTemp.createTemp('tracker_fp_test');
    uploadRequests = [];
    workerRequests = [];
    workerVersion = 3;
  });

  tearDown(() async {
    if (await work.exists()) await work.delete(recursive: true);
  });

  http.Client buildUploadClient() {
    return MockClient((request) async {
      uploadRequests.add(request);
      return http.Response(
        jsonEncode({'ok': true, 'ruta': 'audio-library/buzon/x.opus', 'nombre': 'x'}),
        200,
        headers: {'content-type': 'application/json; charset=utf-8'},
      );
    });
  }

  WorkerCatalogClient workerClient(http.Response Function(http.Request req, int n) reply) {
    final c = MockClient((request) async {
      workerRequests.add(request);
      return reply(request, workerRequests.length);
    });
    return WorkerCatalogClient(
      auth: SharedPreferencesAuthStore(),
      client: c,
      routes: _fakeRoutes,
      delay: (_) async {},
      retryJitter: Duration.zero,
    );
  }

  SharedUploader buildUploader() {
    return SharedUploader(
      client: buildUploadClient(),
      converter: _Converter(),
      hasConnection: () async => true,
      workDir: () async => work,
      retryDelay: Duration.zero,
      random: Random(1),
    );
  }

  /// Mock fingerprinter determinista: ignora la ruta del Opus y devuelve un payload fijo.
  OpusFingerprinter stubFingerprinter(Map<String, Object?>? payload, {List<String>? invokedWith}) {
    return (opusPath) async {
      invokedWith?.add(opusPath);
      return payload;
    };
  }

  test('publicación adjunta fingerprint en cada canción cuando el fingerprinter devuelve un payload', () async {
    http.Request? publishRequest;
    final catalog = workerClient((req, n) {
      if (req.url.path == '/api/catalogo/latest') {
        return http.Response(
          jsonEncode({'version': workerVersion, 'folders': [], 'songs': [], 'updated_at': ''}),
          200,
          headers: {'content-type': 'application/json'},
        );
      }
      if (req.url.path == '/api/buzon/publish') {
        publishRequest = req;
        workerVersion += 1;
        return http.Response(
          jsonEncode({'ok': true, 'version': workerVersion, 'event': {'kind': 'buzon_publish'}}),
          200,
          headers: {'content-type': 'application/json'},
        );
      }
      return http.Response('nope', 500);
    });

    final invoked = <String>[];
    final tracker = UploadTracker(
      uploader: buildUploader(),
      published: FakePublishedSongs(),
      store: UploadsStore(root: () async => work),
      clock: () => DateTime(2026, 12, 23),
      random: Random(10),
      workerCatalog: catalog,
      fingerprinter: stubFingerprinter(
        {'hashes': [111, 222, 333], 'offsets': [0, 1, 2]},
        invokedWith: invoked,
      ),
    );

    await tracker.start([PickedAudioFile(name: 'Huella.mp3', path: '/x/Huella.mp3')]);
    for (var i = 0; i < 40; i++) {
      await _pump();
      if (tracker.entries.any((e) => e.stage == UploadStage.published)) break;
    }

    expect(tracker.entries.single.stage, UploadStage.published);
    expect(publishRequest, isNotNull, reason: 'se envió el POST /api/buzon/publish');
    expect(invoked, hasLength(1), reason: 'el fingerprinter se llamó una vez con la ruta del Opus');

    final body = jsonDecode(publishRequest!.body) as Map<String, Object?>;
    final songs = body['songs'] as List;
    expect(songs, hasLength(1));
    final song = songs.first as Map<String, Object?>;
    expect(song.containsKey('fingerprint'), isTrue, reason: 'la canción lleva fingerprint');
    final fp = song['fingerprint'] as Map<String, Object?>;
    expect(fp['hashes'], [111, 222, 333]);
    expect(fp['offsets'], [0, 1, 2]);
    // El resto del payload sigue intacto.
    expect(song['codec'], 'opus');
    expect(song['sha256'], isNotNull);
  });

  test('si el fingerprinter devuelve null (fallo de decode), la publicación sale SIN fingerprint y no bloquea', () async {
    http.Request? publishRequest;
    final catalog = workerClient((req, n) {
      if (req.url.path == '/api/catalogo/latest') {
        return http.Response(
          jsonEncode({'version': workerVersion, 'folders': [], 'songs': [], 'updated_at': ''}),
          200,
          headers: {'content-type': 'application/json'},
        );
      }
      if (req.url.path == '/api/buzon/publish') {
        publishRequest = req;
        workerVersion += 1;
        return http.Response(
          jsonEncode({'ok': true, 'version': workerVersion, 'event': {}}),
          200,
          headers: {'content-type': 'application/json'},
        );
      }
      return http.Response('nope', 500);
    });

    final tracker = UploadTracker(
      uploader: buildUploader(),
      published: FakePublishedSongs(),
      store: UploadsStore(root: () async => work),
      clock: () => DateTime(2026, 12, 23),
      random: Random(11),
      workerCatalog: catalog,
      fingerprinter: stubFingerprinter(null),
    );

    await tracker.start([PickedAudioFile(name: 'SinHuella.mp3', path: '/x/SinHuella.mp3')]);
    for (var i = 0; i < 40; i++) {
      await _pump();
      if (tracker.entries.any((e) => e.stage == UploadStage.published)) break;
    }

    expect(tracker.entries.single.stage, UploadStage.published, reason: 'la subida no se bloquea sin huella');
    expect(publishRequest, isNotNull);
    final body = jsonDecode(publishRequest!.body) as Map<String, Object?>;
    final song = (body['songs'] as List).first as Map<String, Object?>;
    expect(song.containsKey('fingerprint'), isFalse, reason: 'sin payload NO se adjunta el campo');
    expect(song['codec'], 'opus');
  });

  test('si el fingerprinter lanza una excepción, la publicación sale SIN fingerprint (no se propaga)', () async {
    http.Request? publishRequest;
    final catalog = workerClient((req, n) {
      if (req.url.path == '/api/catalogo/latest') {
        return http.Response(
          jsonEncode({'version': workerVersion, 'folders': [], 'songs': [], 'updated_at': ''}),
          200,
          headers: {'content-type': 'application/json'},
        );
      }
      if (req.url.path == '/api/buzon/publish') {
        publishRequest = req;
        workerVersion += 1;
        return http.Response(
          jsonEncode({'ok': true, 'version': workerVersion, 'event': {}}),
          200,
          headers: {'content-type': 'application/json'},
        );
      }
      return http.Response('nope', 500);
    });

    final tracker = UploadTracker(
      uploader: buildUploader(),
      published: FakePublishedSongs(),
      store: UploadsStore(root: () async => work),
      clock: () => DateTime(2026, 12, 23),
      random: Random(12),
      workerCatalog: catalog,
      fingerprinter: (path) async => throw StateError('ffmpeg petó'),
    );

    await tracker.start([PickedAudioFile(name: 'Rota.mp3', path: '/x/Rota.mp3')]);
    for (var i = 0; i < 40; i++) {
      await _pump();
      if (tracker.entries.any((e) => e.stage == UploadStage.published)) break;
    }

    expect(tracker.entries.single.stage, UploadStage.published);
    expect(publishRequest, isNotNull);
    final song = (jsonDecode(publishRequest!.body) as Map)['songs'] as List;
    expect((song.first as Map).containsKey('fingerprint'), isFalse);
  });

  test('fingerprintToPayload aplica el tope defensivo de 50 000 hashes', () {
    // Parte pura: no necesita ffmpeg. Si una canción da más hashes, el cap recorta.
    final many = List.generate(60000, (i) => FingerprintHash(i, i ~/ 1000));
    final payload = fingerprintToPayload(many)!;
    expect((payload['hashes'] as List).length, kMaxFingerprintHashes);
    expect((payload['offsets'] as List).length, kMaxFingerprintHashes);
  });

  test('fingerprintToPayload devuelve null con lista vacía', () {
    expect(fingerprintToPayload(const []), isNull);
  });
}
