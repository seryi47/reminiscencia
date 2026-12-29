import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/update_check.dart';

http.Client _client(Object body, {int status = 200}) =>
    MockClient((_) async => http.Response(body is String ? body : jsonEncode(body), status));

Map<String, dynamic> _release({
  String tag = 'android-v1.3.5',
  String body = 'Novedades',
  List<Map<String, String>> assets = const [
    {'name': 'reminiscencia-1.3.5-arm64-v8a.apk', 'browser_download_url': 'https://x/arm64.apk'},
    {'name': 'reminiscencia-1.3.5-armeabi-v7a.apk', 'browser_download_url': 'https://x/v7a.apk'},
    {'name': 'reminiscencia-1.3.5-universal.apk', 'browser_download_url': 'https://x/universal.apk'},
  ],
}) => {
      'tag_name': tag,
      'html_url': 'https://github.com/seryi47/reminiscencia/releases/tag/$tag',
      'body': body,
      'assets': assets,
    };

void main() {
  group('isNewerVersion', () {
    test('mayor en cualquier campo', () {
      expect(isNewerVersion('1.3.5', '1.3.4'), isTrue);
      expect(isNewerVersion('1.4.0', '1.3.9'), isTrue);
      expect(isNewerVersion('2.0.0', '1.9.9'), isTrue);
    });
    test('igual o menor no es más nueva', () {
      expect(isNewerVersion('1.3.4', '1.3.4'), isFalse);
      expect(isNewerVersion('1.3.3', '1.3.4'), isFalse);
      expect(isNewerVersion('1.2.9', '1.3.0'), isFalse);
    });
    test('tolera prefijos y sufijo de build', () {
      expect(isNewerVersion('android-v1.3.5', '1.3.4'), isTrue);
      expect(isNewerVersion('1.3.5+19', '1.3.4+18'), isTrue);
    });
    // El aviso enseña el número tal como llega. Detrás puede llevar una frase, que es lo único que se le puede decir a una versión ya
    // instalada (ADR-0062).
    test('detrás del número puede ir una frase', () {
      const version = '1.3.5, que trae una carta para ti 💌, ya está';
      expect(isNewerVersion(version, '1.3.4'), isTrue);
      expect(isNewerVersion(version, '1.3.5'), isFalse);
      expect(isNewerVersion(version, '1.4.0'), isFalse);
    });
  });

  group('checkForUpdate', () {
    test('release más nueva → UpdateInfo con el APK UNIVERSAL (ADR-0047: nunca rompe sobre un APK universal instalado)',
        () async {
      final info = await checkForUpdate(client: _client(_release()), currentVersion: '1.3.4');
      expect(info, isNotNull);
      expect(info!.version, '1.3.5');
      expect(info.url, 'https://x/universal.apk');
      // Las notas ya no vienen del body de la release; son un refrán romántico aleatorio (2026-11-21).
      expect(info.notes, isNotEmpty);
    });

    test('sin universal → se cae a arm64-v8a (ni al navegador ni a la página de la release)', () async {
      final info = await checkForUpdate(
        client: _client(_release(assets: const [
          {'name': 'reminiscencia-1.3.5-arm64-v8a.apk', 'browser_download_url': 'https://x/arm64.apk'},
          {'name': 'reminiscencia-1.3.5-armeabi-v7a.apk', 'browser_download_url': 'https://x/v7a.apk'},
        ])),
        currentVersion: '1.3.4',
      );
      expect(info, isNotNull);
      expect(info!.url, 'https://x/arm64.apk');
    });

    test('sin APK aceptable (solo .txt) → null (no se baja nada ni se abre nada)', () async {
      final info = await checkForUpdate(
        client: _client(_release(assets: const [
          {'name': 'otra-cosa.txt', 'browser_download_url': 'https://x/otra.txt'},
        ])),
        currentVersion: '1.3.4',
      );
      expect(info, isNull);
    });

    test('misma versión → no hay actualización', () async {
      final info = await checkForUpdate(client: _client(_release(tag: 'android-v1.3.4')), currentVersion: '1.3.4');
      expect(info, isNull);
    });

    test('versión anterior → no hay actualización', () async {
      final info = await checkForUpdate(client: _client(_release(tag: 'android-v1.3.3')), currentVersion: '1.3.4');
      expect(info, isNull);
    });

    test('respuesta no 200 → null (silencioso)', () async {
      final info = await checkForUpdate(client: _client('{}', status: 404), currentVersion: '1.3.4');
      expect(info, isNull);
    });

    test('cuerpo que no es JSON válido → null', () async {
      final info = await checkForUpdate(client: _client('no es json'), currentVersion: '1.3.4');
      expect(info, isNull);
    });

    test('sin tag_name → null', () async {
      final info = await checkForUpdate(client: _client({'assets': []}), currentVersion: '1.3.4');
      expect(info, isNull);
    });

    test('las notas son un verso de poesía con autor, nunca el body técnico de la release (2026-11-21)', () async {
      final info = await checkForUpdate(
        client: _client(_release(body: 'xxx CAMBIOS TÉCNICOS xxx')),
        currentVersion: '1.3.4',
      );
      expect(info, isNotNull);
      expect(info!.notes, isNot(contains('CAMBIOS TÉCNICOS')));
      expect(info.notes, isNot(contains('xxx')));
      // El formato es «Verso. — Autor»: debe contener un guion largo como separador de atribución.
      expect(info.notes, contains('—'));
      expect(info.notes.length, lessThanOrEqualTo(400));
    });
  });

  group('checkForUpdateWithStatus (ADR-0047, botón manual de Ajustes)', () {
    test('release más nueva → hasUpdate con el UpdateInfo dentro', () async {
      final result = await checkForUpdateWithStatus(
        client: _client(_release()),
        currentVersion: '1.3.4',
      );
      expect(result.hasUpdate, isTrue);
      expect(result.upToDate, isFalse);
      expect(result.failed, isFalse);
      expect(result.info!.version, '1.3.5');
    });

    test('misma versión → upToDate, NO failed', () async {
      final result = await checkForUpdateWithStatus(
        client: _client(_release(tag: 'android-v1.3.4')),
        currentVersion: '1.3.4',
      );
      expect(result.upToDate, isTrue);
      expect(result.failed, isFalse);
      expect(result.hasUpdate, isFalse);
    });

    test('respuesta no 200 → failed (distinguible de upToDate)', () async {
      final result = await checkForUpdateWithStatus(
        client: _client('{}', status: 500),
        currentVersion: '1.3.4',
      );
      expect(result.failed, isTrue);
      expect(result.upToDate, isFalse);
    });

    test('cuerpo no JSON → failed', () async {
      final result = await checkForUpdateWithStatus(
        client: _client('no es json'),
        currentVersion: '1.3.4',
      );
      expect(result.failed, isTrue);
    });

    test('sin APK aceptable → upToDate (no instalable desde la app, no un error)', () async {
      final result = await checkForUpdateWithStatus(
        client: _client(_release(assets: const [
          {'name': 'otra-cosa.txt', 'browser_download_url': 'https://x/otra.txt'},
        ])),
        currentVersion: '1.3.4',
      );
      expect(result.upToDate, isTrue);
      expect(result.failed, isFalse);
    });
  });

  // Fix 2026-12-25: endpoint Worker (R2) como camino principal, GitHub como fallback. Progressive publish.
  group('checkForUpdateWithStatus (Worker arch-específico)', () {
    test('Worker responde latest-<arch> con versión nueva → UpdateInfo sin ir a GitHub', () async {
      final seen = <String>[];
      final client = MockClient((request) async {
        seen.add(request.url.toString());
        if (request.url.path.endsWith('/api/releases/android/latest-arm64-v8a') ||
            request.url.path.endsWith('/api/releases/android/latest-universal') ||
            request.url.path.endsWith('/api/releases/android/latest-armeabi-v7a') ||
            request.url.path.endsWith('/api/releases/android/latest-x86_64')) {
          return http.Response(
            jsonEncode({
              'version': '1.5.0',
              'arch': 'arm64-v8a',
              'url': 'https://reminiscencia.cometia.es/releases/android/1.5.0/arm64-v8a.apk',
              'sha256': 'deadbeef',
              'published_at': '2026-12-25T20:00:00Z',
            }),
            200,
          );
        }
        return http.Response('no debería llegar a github', 500);
      });
      final result = await checkForUpdateWithStatus(client: client, currentVersion: '1.4.80');
      expect(result.hasUpdate, isTrue);
      expect(result.info!.version, '1.5.0');
      expect(result.info!.url, endsWith('.apk'));
      expect(seen.any((u) => u.contains('/api/releases/android/latest-')), isTrue);
      expect(seen.any((u) => u.contains('api.github.com')), isFalse);
    });

    test('Worker 404 en cualquier arch → fallback a GitHub Releases', () async {
      var githubRequested = false;
      final client = MockClient((request) async {
        if (request.url.host == 'reminiscencia.cometia.es') {
          return http.Response('{}', 404);
        }
        githubRequested = true;
        return http.Response(jsonEncode(_release()), 200);
      });
      final result = await checkForUpdateWithStatus(client: client, currentVersion: '1.3.4');
      expect(githubRequested, isTrue);
      expect(result.hasUpdate, isTrue);
      expect(result.info!.version, '1.3.5');
    });
  });
}
