import 'dart:async';
import 'dart:convert';
import 'dart:ffi' show Abi;
import 'dart:io';
import 'dart:math';

import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';

import 'app_version.dart';
import 'shared_http.dart';
import 'versos_romanticos.dart';

/// Chequeo de actualización de la APK (ADR-0047). Como la app no está en Google Play, al abrir mira la última release
/// disponible y, si es más nueva que la instalada, ofrece descargarla (el usuario decide: actualizar o seguir con la
/// actual). No fuerza nada y nunca bloquea el arranque: ante cualquier fallo de red, no muestra aviso.
///
/// Camino nuevo (25-dic-2026): endpoint arch-específico del Worker servido desde R2 público
/// (`https://reminiscencia.cometia.es/api/releases/android/latest-<arch>`). Es mucho más rápido que la API de GitHub
/// (TTFB ~200 ms vs ~450 ms, sin rate-limit de 60/h por IP) y, con `progressive publish` en `android.yml`, el usuario
/// ve la actualización en cuanto el matrix-job de SU arch termina, sin esperar al resto. Fallback silencioso a GitHub
/// Releases API si el endpoint del Worker falla (red, 5xx, R2 no configurado).

/// Interruptor global del chequeo al arrancar. Las pruebas lo apagan (flutter_test_config.dart) para no tocar la red ni
/// dejar temporizadores pendientes; `checkForUpdate` en sí se puede probar directamente con un cliente simulado.
bool updateCheckEnabled = true;

/// La consulta que hace la app al abrirse. Las pruebas ponen una simulada.
Future<UpdateInfo?> Function() startupUpdateCheck = checkForUpdate;

/// Última release publicada del repositorio (pública; no necesita token). 60 peticiones/hora por IP sin autenticar, de
/// sobra para un arranque ocasional. Es el fallback: el camino principal es el Worker.
final Uri kReleasesLatestUrl =
    Uri.parse('https://api.github.com/repos/seryi47/reminiscencia/releases/latest');

/// Base del endpoint del Worker. La APK pide `latest-<arch>` y, si 404, `latest-universal`.
const String kWorkerReleasesBase = 'https://reminiscencia.cometia.es/api/releases/android';

/// Nombre del APK (campo `url` del manifest) que coincide con la arquitectura actual del teléfono. `universal` como
/// último recurso si no podemos detectar la arch o si solo hay universal publicado.
String androidTargetForCurrentAbi() {
  if (!Platform.isAndroid) return 'universal';
  switch (Abi.current()) {
    case Abi.androidArm64:
      return 'arm64-v8a';
    case Abi.androidArm:
      return 'armeabi-v7a';
    case Abi.androidX64:
      return 'x86_64';
    default:
      return 'universal';
  }
}

/// Variantes de APK aceptables para la auto-actualización, ORDEN DE PREFERENCIA (ADR-0047).
///
/// SIEMPRE PRIMERO el `universal`: si el usuario instaló el universal (lleva los 3 ABIs), Android rechaza como «no
/// compatible» cualquier split de un solo ABI porque sería «perder librerías nativas» al actualizar. El universal
/// nunca pierde nada, así que funciona pase lo que pase. Las variantes de un solo ABI quedan como fallback por si en
/// el futuro algún cambio dejara de publicar el universal.
const List<String> _apkPreferences = ['universal', 'arm64-v8a', 'armeabi-v7a', 'x86_64'];

class UpdateInfo {
  const UpdateInfo({required this.version, required this.url, this.notes = ''});

  /// Nombre de versión de la release (X.Y.Z, sin el prefijo `android-v`).
  final String version;

  /// A dónde lleva «Actualizar»: el APK arm64 directo si está, o la página de la release.
  final String url;

  /// Texto de la release (novedades), recortado para el diálogo.
  final String notes;
}

/// Resultado del chequeo con tres estados distinguibles (ADR-0047): hay actualización, estás al día, o la red/API ha
/// fallado. [checkForUpdate] colapsa los dos últimos a `null` por compatibilidad con el flujo del arranque; el
/// botón manual de Ajustes necesita distinguirlos para avisar en condiciones.
class CheckUpdateResult {
  const CheckUpdateResult.available(UpdateInfo this.info) : failed = false;
  const CheckUpdateResult.upToDate()
      : info = null,
        failed = false;
  const CheckUpdateResult.failed()
      : info = null,
        failed = true;

  final UpdateInfo? info;
  final bool failed;

  bool get hasUpdate => info != null;
  bool get upToDate => info == null && !failed;
}

/// ¿`remote` (X.Y.Z) es una versión mayor que `current`? Compara campo a campo como números; los que falten cuentan 0.
bool isNewerVersion(String remote, String current) {
  final a = _parts(remote);
  final b = _parts(current);
  final n = a.length > b.length ? a.length : b.length;
  for (var i = 0; i < n; i++) {
    final x = i < a.length ? a[i] : 0;
    final y = i < b.length ? b[i] : 0;
    if (x != y) return x > y;
  }
  return false;
}

List<int> _parts(String version) {
  // Quita un posible prefijo «android-v» o «v» y un sufijo de build «+N», y parte por puntos.
  final core = version.replaceFirst(RegExp(r'^android-v', caseSensitive: false), '')
      .replaceFirst(RegExp(r'^v', caseSensitive: false), '')
      .split('+')
      .first
      .trim();
  return core.split('.').map((p) => int.tryParse(p.replaceAll(RegExp(r'[^0-9]'), '')) ?? 0).toList();
}

/// Mira la última release y devuelve la info de actualización si hay una más nueva que [currentVersion] (por defecto, la
/// de la app). Devuelve null si no hay actualización o si algo falla (sin red, respuesta rara, etc.): nunca lanza.
///
/// Compat: envuelve [checkForUpdateWithStatus] y descarta la distinción al día/error. El flujo del arranque
/// (`home_shell`) se basa en este: si no hay actualización instalable, sea por lo que sea, se queda callado.
Future<UpdateInfo?> checkForUpdate({
  http.Client? client,
  String currentVersion = kAppVersionName,
  Uri? endpoint,
}) async {
  final result = await checkForUpdateWithStatus(
    client: client,
    currentVersion: currentVersion,
    endpoint: endpoint,
  );
  return result.info;
}

/// Igual que [checkForUpdate] pero distingue «al día» de «ha fallado la consulta» (ADR-0047). Lo usa el botón manual
/// de Ajustes para poder mostrar «estás al día» o «sin conexión» por separado. Nunca lanza.
///
/// Camino principal (25-dic-2026): endpoint arch-específico del Worker (`latest-<arch>` → fallback `latest-universal`).
/// Fallback: la API de GitHub Releases (la que usábamos hasta ahora). Si pasas [endpoint], se usa ese directamente y
/// se asume formato GitHub (compat con los tests existentes).
Future<CheckUpdateResult> checkForUpdateWithStatus({
  http.Client? client,
  String currentVersion = kAppVersionName,
  Uri? endpoint,
}) async {
  final own = client ?? sharedHttpClient;
  // Si el caller NO fuerza un endpoint concreto, probar el Worker primero (más rápido, sin rate-limit).
  if (endpoint == null) {
    final fromWorker = await _checkWorker(own, currentVersion);
    if (fromWorker != null) return fromWorker;
  }
  return _checkGithub(own, currentVersion, endpoint ?? kReleasesLatestUrl);
}

/// Prueba `latest-<arch>` y, si 404, `latest-universal`. Devuelve `null` si el Worker no responde (red, 5xx) para
/// que el caller caiga al fallback de GitHub. Devuelve `upToDate`/`available` si la respuesta es válida.
Future<CheckUpdateResult?> _checkWorker(http.Client client, String currentVersion) async {
  final targets = <String>{
    androidTargetForCurrentAbi(),
    'universal',
  };
  for (final target in targets) {
    final uri = Uri.parse('$kWorkerReleasesBase/latest-$target');
    try {
      final response = await client
          .get(uri, headers: {'Accept': 'application/json', 'User-Agent': 'reminiscencia-app'})
          .timeout(const Duration(seconds: 10));
      if (response.statusCode == 404) continue; // esta arch aún no se publicó, probar universal
      if (response.statusCode != 200) return null; // 5xx u otro: fallback a GitHub
      final data = jsonDecode(response.body);
      if (data is! Map<String, dynamic>) return null;
      final version = data['version'];
      final url = data['url'];
      if (version is! String || version.isEmpty) return null;
      if (url is! String || !url.endsWith('.apk')) return null;
      if (!isNewerVersion(version, currentVersion)) return const CheckUpdateResult.upToDate();
      final notes = versosRomanticos[Random().nextInt(versosRomanticos.length)];
      return CheckUpdateResult.available(UpdateInfo(version: version, url: url, notes: notes));
    } catch (_) {
      return null; // red o timeout: fallback a GitHub
    }
  }
  return null;
}

Future<CheckUpdateResult> _checkGithub(http.Client client, String currentVersion, Uri endpoint) async {
  try {
    final response = await client
        .get(endpoint, headers: {
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'reminiscencia-app',
        })
        .timeout(const Duration(seconds: 10));
    if (response.statusCode != 200) return const CheckUpdateResult.failed();
    final data = jsonDecode(response.body);
    if (data is! Map<String, dynamic>) return const CheckUpdateResult.failed();
    final tag = data['tag_name'];
    if (tag is! String || tag.isEmpty) return const CheckUpdateResult.failed();
    final version = tag.replaceFirst(RegExp(r'^android-v', caseSensitive: false), '');
    if (!isNewerVersion(version, currentVersion)) return const CheckUpdateResult.upToDate();

    // Enlace de descarga: recorremos las preferencias (universal primero, ADR-0047) y nos quedamos con el PRIMER APK que
    // cuadre. Si no hay ninguno, no hay actualización «instalable» desde la app: devolvemos upToDate (no caemos al navegador).
    String url = '';
    final assets = data['assets'];
    if (assets is List) {
      for (final preference in _apkPreferences) {
        for (final asset in assets) {
          if (asset is! Map) continue;
          final name = asset['name'];
          final link = asset['browser_download_url'];
          if (name is String && link is String && name.contains(preference) && name.endsWith('.apk')) {
            url = link;
            break;
          }
        }
        if (url.isNotEmpty) break;
      }
    }
    if (url.isEmpty) return const CheckUpdateResult.upToDate();

    // Decisión del usuario (2026-11-21): el diálogo de actualización NO muestra «qué se ha arreglado»
    // (el body técnico de la release). En su lugar, enseña un verso de poesía romántica aleatorio con su
    // autor, de la lista de `versos_romanticos.dart`. Un verso distinto cada vez que el diálogo aparece.
    final notes = versosRomanticos[Random().nextInt(versosRomanticos.length)];
    return CheckUpdateResult.available(UpdateInfo(version: version, url: url, notes: notes));
  } catch (_) {
    return const CheckUpdateResult.failed();
  }
  // No cerramos `own`: viene del `sharedHttpClient` global salvo que el test inyecte uno propio.
  // Los tests cierran su MockClient ellos mismos.
}

/// Descarga el APK de [info] a la caché interna de la app para instalarlo con el instalador del sistema (ADR-0047).
/// `onProgress(recibidos, total)` informa del avance (`total` puede ser -1 si el servidor no manda `Content-Length`).
/// Devuelve la ruta del fichero descargado, o null si falla. Nunca lanza.
///
/// La ruta queda bajo `getApplicationCacheDirectory()/updates/`, que es lo que publica el FileProvider del AndroidManifest:
/// es el único sitio desde el que podemos entregar el fichero al instalador vía `content://`.
Future<String?> downloadApk(
  UpdateInfo info, {
  http.Client? client,
  void Function(int received, int total)? onProgress,
}) async {
  if (!info.url.endsWith('.apk')) return null; // la URL llevaba a la página de la release, no al APK directo
  final own = client ?? sharedHttpClient;
  File? partial;
  try {
    final cacheDir = await getApplicationCacheDirectory();
    final updatesDir = Directory('${cacheDir.path}/updates');
    if (!await updatesDir.exists()) await updatesDir.create(recursive: true);
    // Limpia APKs viejos de otras versiones para no llenar la caché (si no queda espacio, Android limpia por su cuenta).
    for (final entry in updatesDir.listSync(followLinks: false)) {
      if (entry is File && entry.path.endsWith('.apk')) {
        try { await entry.delete(); } catch (_) {}
      }
    }
    final target = File('${updatesDir.path}/reminiscencia-${info.version}.apk');
    partial = File('${target.path}.part');
    final request = http.Request('GET', Uri.parse(info.url))..followRedirects = true;
    final response = await own.send(request).timeout(const Duration(seconds: 30));
    if (response.statusCode != 200) return null;
    final total = response.contentLength ?? -1;
    var received = 0;
    final sink = partial.openWrite();
    try {
      await for (final chunk in response.stream) {
        sink.add(chunk);
        received += chunk.length;
        onProgress?.call(received, total);
      }
    } finally {
      await sink.close();
    }
    // 1.4.15: NO renombrar como APK válida si la descarga está truncada. Antes, cualquier corte en la red
    // dejaba un `reminiscencia-X.Y.Z.apk` incompleto en caché y Android lo abría con «No se ha podido analizar el
    // paquete». Ahora exigimos que `received` coincida con el `Content-Length` del servidor (si lo da) y, en su
    // defecto, que el fichero tenga al menos la cabecera ZIP del APK (PK\x03\x04) y 1 MiB mínimo.
    if (total > 0 && received != total) {
      try { await partial.delete(); } catch (_) {}
      return null;
    }
    if (received < 1024 * 1024) {
      try { await partial.delete(); } catch (_) {}
      return null;
    }
    try {
      final raf = await partial.open();
      try {
        final header = await raf.read(4);
        if (header.length < 4 || header[0] != 0x50 || header[1] != 0x4B || header[2] != 0x03 || header[3] != 0x04) {
          try { await partial.delete(); } catch (_) {}
          return null;
        }
      } finally {
        await raf.close();
      }
    } catch (_) {
      try { await partial.delete(); } catch (_) {}
      return null;
    }
    await partial.rename(target.path);
    return target.path;
  } catch (_) {
    try { if (partial != null && await partial.exists()) await partial.delete(); } catch (_) {}
    return null;
  }
  // Mismo criterio: `own` es casi siempre el `sharedHttpClient` global; no se cierra.
}
