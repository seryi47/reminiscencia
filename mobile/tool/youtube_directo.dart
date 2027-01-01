// ¿Sigue dejando YouTube que la app baje el audio? (ADR-0063). Desde mobile/, con la conexión de este ordenador:
//
//   dart run tool/youtube_directo.dart [--identidad=fichero.json] <vídeo> [<vídeo>…]
//
// Baja cada canción entera con el mismo código que la app, a una carpeta temporal que borra al acabar. No publica nada. Con
// --identidad se prueba otra antes de publicarla en frontend/web/youtube-app.json.

import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;
import 'package:reminiscencia/app_error.dart';
import 'package:reminiscencia/youtube_direct.dart';

Future<void> main(List<String> arguments) async {
  const option = '--identidad=';
  final videos = arguments.where((text) => !text.startsWith(option)).toList();
  final other = arguments.where((text) => text.startsWith(option)).firstOrNull;
  final identity = other == null
      ? kYoutubeIdentity
      : YoutubeIdentity.parse(jsonDecode(File(other.substring(option.length)).readAsStringSync()));
  if (videos.isEmpty || identity == null) {
    stderr.writeln('Hace falta al menos un vídeo (las 11 letras de su dirección) y, si se da, una identidad válida.');
    exit(64);
  }
  final client = http.Client();
  final direct = YoutubeDirect(client: client, identity: identity, published: Uri.https('reminiscencia.cometia.es', '/youtube-app.json'));
  final folder = await Directory.systemTemp.createTemp('youtube-directo');
  var failures = 0;
  for (final video in videos) {
    final watch = Stopwatch()..start();
    try {
      final (:audio, :file) = await direct.download(video, file: (extension) => File('${folder.path}/$video.$extension'));
      final seconds = (watch.elapsedMilliseconds / 1000).toStringAsFixed(1);
      stdout.writeln('OK   $video: ${await file.length() ~/ 1024} KB, ${audio.duration.inSeconds} s de ${audio.type}, en $seconds s');
    } on AppException catch (error) {
      failures++;
      stdout.writeln('MAL  $video: ${error.message}');
    }
  }
  await folder.delete(recursive: true);
  client.close();
  exit(failures == 0 ? 0 : 1);
}
