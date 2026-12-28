import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:reminiscencia/local_audio_convert.dart';

/// Un segundo de tono en WAV (PCM de 16 bits, mono).
Uint8List _wav() {
  const rate = 48000;
  final data = ByteData(44 + rate * 2);
  void text(int at, String value) {
    for (var i = 0; i < value.length; i++) {
      data.setUint8(at + i, value.codeUnitAt(i));
    }
  }

  text(0, 'RIFF');
  data.setUint32(4, 36 + rate * 2, Endian.little);
  text(8, 'WAVEfmt ');
  data
    ..setUint32(16, 16, Endian.little)
    ..setUint16(20, 1, Endian.little)
    ..setUint16(22, 1, Endian.little)
    ..setUint32(24, rate, Endian.little)
    ..setUint32(28, rate * 2, Endian.little)
    ..setUint16(32, 2, Endian.little)
    ..setUint16(34, 16, Endian.little);
  text(36, 'data');
  data.setUint32(40, rate * 2, Endian.little);
  for (var i = 0; i < rate; i++) {
    data.setInt16(44 + i * 2, (sin(i * 2 * pi * 440 / rate) * 12000).round(), Endian.little);
  }
  return data.buffer.asUint8List();
}

bool _hasFfmpeg() {
  try {
    return '${Process.runSync('ffmpeg', ['-hide_banner', '-encoders']).stdout}'.contains('libopus');
  } on ProcessException {
    return false;
  }
}

void main() {
  // El paquete «_min» de ffmpeg-kit no incluye libopus: la conversión a Opus fallaba en el teléfono con
  // «No se pudo convertir este archivo a Opus» (y no se veía en las pruebas, que no ejecutan FFmpeg).
  test('FFmpeg viene con libopus (paquete _audio, no _min)', () {
    final pubspec = File('pubspec.yaml').readAsStringSync();
    expect(pubspec, contains('ffmpeg_kit_flutter_new_audio'));
    expect(pubspec, isNot(contains('ffmpeg_kit_flutter_new_min')));
  });

  // El servidor reconoce una canción por su contenido (ADR-0059): si convertir dos veces el mismo archivo diera dos
  // ficheros distintos, subirlo dos veces lo publicaría dos veces.
  group('convertir el mismo archivo da siempre el mismo Opus', () {
    List<String> arguments(String input, String output) => FfmpegOpusConverter.opusArguments(
      inputPath: input,
      outputPath: output,
      title: 'Vals',
      channels: 2,
      bitrate: 48000,
    );

    test('se le pide a FFmpeg que no ponga nada al azar, antes del fichero de salida', () {
      final list = arguments('entrada.mp3', 'salida.opus');
      for (final option in ['-fflags', '-flags:a']) {
        final at = list.indexOf(option);
        expect(at, greaterThan(list.indexOf('-i')), reason: 'es una opción de la salida');
        expect(list[at + 1], '+bitexact');
      }
      expect(list.last, 'salida.opus');
    });

    test('con el FFmpeg de este equipo, byte a byte', () async {
      final work = await Directory.systemTemp.createTemp('conversion');
      addTearDown(() => work.delete(recursive: true));
      final input = File('${work.path}/tono.wav')..writeAsBytesSync(_wav());
      final results = <List<int>>[];
      for (final name in ['uno', 'dos']) {
        final output = '${work.path}/$name.opus';
        final run = await Process.run('ffmpeg', arguments(input.path, output));
        expect(run.exitCode, 0, reason: '${run.stderr}');
        results.add(File(output).readAsBytesSync());
      }
      expect(results.first, isNotEmpty);
      expect(results.last, results.first);
    }, skip: _hasFfmpeg() ? false : 'no hay FFmpeg con libopus en este equipo');
  });
}
