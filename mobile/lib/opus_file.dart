import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

/// Lo mínimo que ocupa por segundo casi cualquier canción de la biblioteca: queda por debajo de los 32 kbps de una mono (~4000 B/s) y
/// atrapa las cortadas en al menos el 85 % (ADR-0046/0051).
const int kMinOpusBytesPerSecond = 3500;

/// Lo más que mide una página Ogg: 27 bytes de cabecera, 255 de tabla y 255 segmentos de hasta 255.
const int _maxPageBytes = 27 + 255 + 255 * 255;

/// ¿Está entero este audio de [durationS] segundos? Casi siempre lo dice su tamaño. Una voz con pausas o algo grabado muy bajo puede ocupar
/// menos y estar entero: entonces lo dice su final. Hasta la 1.4.84 se daba por cortado, y con «escuchar sin conexión» se borraba y se
/// volvía a bajar en cada sincronización (lo encontró una prueba en un teléfono; ADR-0059).
Future<bool> isWholeOpus(File file, double durationS) async {
  final length = await file.length();
  if (length == 0) return false;
  if (durationS <= 1 || length >= durationS * kMinOpusBytesPerSecond) return true;
  return endsLikeASong(file);
}

/// El fichero acaba donde acaba la canción: su última página Ogg lleva la marca de final. Uno cortado se queda a mitad de una página, o en
/// una sin esa marca.
Future<bool> endsLikeASong(File file) async => (await _lastPage(file))?.isEnd ?? false;

/// Lo que dura un Ogg Opus, en segundos, o null si no se puede saber. La última página dice en qué muestra acaba, siempre a 48 kHz (RFC 7845);
/// cuenta también las primeras 312, unos 7 ms, que son del códec y no se oyen.
Future<double?> opusDurationS(File file) async {
  final samples = (await _lastPage(file))?.samples ?? 0;
  return samples > 0 ? samples / 48000 : null;
}

/// La página Ogg que acaba justo donde acaba el fichero, o null si no hay ninguna.
Future<({bool isEnd, int samples})?> _lastPage(File file) async {
  final Uint8List tail;
  final reader = await file.open();
  try {
    final length = await reader.length();
    await reader.setPosition(max(0, length - _maxPageBytes));
    tail = await reader.read(_maxPageBytes);
  } finally {
    await reader.close();
  }
  for (var at = tail.length - 27; at >= 0; at -= 1) {
    if (tail[at] != 0x4f || // «OggS», versión 0
        tail[at + 1] != 0x67 ||
        tail[at + 2] != 0x67 ||
        tail[at + 3] != 0x53 ||
        tail[at + 4] != 0) {
      continue;
    }
    final audio = at + 27 + tail[at + 26];
    if (audio > tail.length) continue;
    final end = tail.sublist(at + 27, audio).fold(audio, (sum, segment) => sum + segment);
    if (end != tail.length) continue;
    return (
      isEnd: tail[at + 5] & 0x04 != 0,
      samples: ByteData.sublistView(tail).getInt64(at + 6, Endian.little),
    );
  }
  return null;
}
