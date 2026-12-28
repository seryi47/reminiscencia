// ¿Está entero un audio guardado? (lib/opus_file.dart, ADR-0059). Con un Opus de verdad, el mismo de las pruebas de la web.
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:reminiscencia/opus_file.dart';

void main() {
  /// Con esta duración, el tono de prueba ocupa mucho menos de lo que cabe esperar: decide su final.
  const quiet = 600.0;
  late Directory dir;
  late Uint8List tone;

  setUp(() async {
    dir = await Directory.systemTemp.createTemp('opus');
    tone = await File('../tests/fixtures/tono-prueba.opus').readAsBytes();
    expect(tone.length, lessThan(quiet * kMinOpusBytesPerSecond));
  });
  tearDown(() => dir.delete(recursive: true));

  Future<bool> whole(List<int> bytes, {double durationS = quiet}) async =>
      isWholeOpus(await File('${dir.path}/a.opus').writeAsBytes(bytes), durationS);

  test('lo que ocupa lo esperable se da por entero sin mirar dentro', () async {
    expect(await whole(List.filled(35000, 7), durationS: 10), isTrue);
    expect(await whole(List.filled(34999, 7), durationS: 10), isFalse);
  });

  test('sin duración no hay con qué comparar: basta con que haya algo', () async {
    expect(await whole([1, 2, 3], durationS: 0), isTrue);
    expect(await whole([], durationS: 0), isFalse);
  });

  test('un audio entero que ocupa poco está entero', () async {
    expect(await whole(tone), isTrue);
  });

  test('cortado por cualquier sitio, no', () async {
    for (var cut = 1; cut < tone.length; cut += 97) {
      expect(await whole(tone.sublist(0, tone.length - cut)), isFalse, reason: 'le faltan $cut bytes');
    }
  });

  test('ni cortado justo al acabar una página, que no lleva la marca de final', () async {
    var pages = 0;
    for (var at = 1; at + 4 < tone.length; at += 1) {
      if (String.fromCharCodes(tone, at, at + 4) != 'OggS') continue;
      pages += 1;
      expect(await whole(tone.sublist(0, at)), isFalse, reason: 'cortado en $at');
    }
    expect(pages, greaterThan(1));
  });

  test('ni con otra cosa detrás', () async {
    expect(await whole([...tone, 0]), isFalse);
  });

  test('dice lo que dura de verdad; de uno cortado o de otra cosa, nada', () async {
    final file = File('${dir.path}/a.opus');
    await file.writeAsBytes(tone);
    expect(await opusDurationS(file), closeTo(10, 0.02));
    await file.writeAsBytes(tone.sublist(0, 9000));
    expect(await opusDurationS(file), isNull);
    await file.writeAsBytes([1, 2, 3]);
    expect(await opusDurationS(file), isNull);
    await file.writeAsBytes([]);
    expect(await opusDurationS(file), isNull);
  });
}
