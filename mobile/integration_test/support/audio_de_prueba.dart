import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:ffmpeg_kit_flutter_new_audio/ffmpeg_kit.dart';
import 'package:ffmpeg_kit_flutter_new_audio/return_code.dart';
import 'package:reminiscencia/local_audio_convert.dart';

/// WAV mono de 16 bits con un tono: cada frecuencia da una canción distinta, sin llevar audio en el repositorio. Apenas se oye
/// (−50 dB), para poder probar en el móvil de alguien. Los graves, tan bajos, ocupan en Opus menos de lo que la app espera de una
/// canción por segundo (`kMinOpusBytesPerSecond`).
Uint8List toneWav({required double frequency, required Duration length}) {
  const rate = 48000;
  final samples = rate * length.inMilliseconds ~/ 1000;
  final data = ByteData(44 + samples * 2);
  void text(int offset, String value) {
    for (var i = 0; i < value.length; i += 1) {
      data.setUint8(offset + i, value.codeUnitAt(i));
    }
  }

  text(0, 'RIFF');
  data.setUint32(4, 36 + samples * 2, Endian.little);
  text(8, 'WAVEfmt ');
  data.setUint32(16, 16, Endian.little);
  data.setUint16(20, 1, Endian.little);
  data.setUint16(22, 1, Endian.little);
  data.setUint32(24, rate, Endian.little);
  data.setUint32(28, rate * 2, Endian.little);
  data.setUint16(32, 2, Endian.little);
  data.setUint16(34, 16, Endian.little);
  text(36, 'data');
  data.setUint32(40, samples * 2, Endian.little);
  for (var i = 0; i < samples; i += 1) {
    final value = math.sin(2 * math.pi * frequency * i / rate) * 100;
    data.setInt16(44 + i * 2, value.round(), Endian.little);
  }
  return data.buffer.asUint8List();
}

/// Ese tono en Opus, convertido con el FFmpeg de la app, como cualquier canción que se sube.
Future<File> toneOpus(
  Directory dir, {
  required String name,
  required double frequency,
  required Duration length,
}) async {
  final wav = File('${dir.path}/$name.wav');
  await wav.writeAsBytes(toneWav(frequency: frequency, length: length));
  final opus = File('${dir.path}/$name.opus');
  await const FfmpegOpusConverter(enforceLimits: false).convert(
    inputPath: wav.path,
    outputPath: opus.path,
    title: name,
  );
  await wav.delete();
  return opus;
}

/// Ese tono como lo da YouTube: Opus en WebM, con el índice al principio del fichero.
Future<Uint8List> toneWebm(
  Directory dir, {
  required double frequency,
  required Duration length,
}) async {
  final wav = File('${dir.path}/tono.wav');
  await wav.writeAsBytes(toneWav(frequency: frequency, length: length));
  final webm = File('${dir.path}/tono.webm');
  final session = await FFmpegKit.executeWithArguments([
    ...['-y', '-i', wav.path, '-c:a', 'libopus', '-b:a', '128k', '-vbr', 'off'],
    ...['-cues_to_front', '1', '-f', 'webm', webm.path],
  ]);
  if (!ReturnCode.isSuccess(await session.getReturnCode())) {
    throw StateError('FFmpeg no ha podido hacer el WebM: ${await session.getOutput()}');
  }
  final bytes = await webm.readAsBytes();
  await wav.delete();
  await webm.delete();
  return bytes;
}
