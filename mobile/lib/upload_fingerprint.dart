import 'dart:async';
import 'dart:io';

import 'package:ffmpeg_kit_flutter_new_audio/ffmpeg_kit.dart';
import 'package:ffmpeg_kit_flutter_new_audio/return_code.dart';
import 'package:flutter/foundation.dart';
import 'package:path_provider/path_provider.dart';

import 'fingerprint.dart';

/// Huella acústica del Opus que sube la APK (ADR-0048 ampliado, Fase B — 2026-12-23). Se calcula justo antes
/// de `POST /api/buzon/publish` y se adjunta a cada canción como `fingerprint: {hashes, offsets}`. El Worker
/// la usa para deduplicar por GRABACIÓN idéntica contra la base D1 `reminiscencia-recognize` (fase A ya
/// desplegada en el Worker, inerte sin este campo). Si falla el decode o el cálculo, la subida sigue
/// adelante SIN fingerprint: la publicación nunca se bloquea por esto.
///
/// El pipeline es: Opus → ffmpeg (ffmpeg_kit_flutter_new_audio) → WAV mono 16 kHz PCM 16-bit LE → Float32 →
/// `fingerprint()` de `lib/fingerprint.dart` (la misma función que ya usa el micrófono en el reconocedor).

/// Tope defensivo de hashes por canción. Una canción de 4 min a 16 kHz con fan-out=10 da ~37k hashes; 50 000
/// deja margen holgado para canciones largas sin saturar el payload ni el Worker.
const int kMaxFingerprintHashes = 50000;

/// Función que calcula la huella de un Opus ya convertido y devuelve el payload listo para el JSON
/// (`{hashes:[...], offsets:[...]}`), o null si no se pudo. Es inyectable para las pruebas.
typedef OpusFingerprinter = Future<Map<String, Object?>?> Function(String opusPath);

/// Implementación por defecto: decodifica el Opus a WAV 16 kHz mono con FFmpeg y llama a `fingerprint()`.
/// Nunca lanza: cualquier error devuelve null y se loguea con `debugPrint` (igual que el resto del upload).
Future<Map<String, Object?>?> computeOpusFingerprint(String opusPath) async {
  Directory? tempDir;
  try {
    tempDir = await getTemporaryDirectory();
  } catch (error) {
    debugPrint('huella: no se pudo abrir el temporal: $error');
    return null;
  }
  final wavPath = '${tempDir.path}/fp-${DateTime.now().microsecondsSinceEpoch}.wav';
  try {
    final session = await FFmpegKit.executeWithArguments([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-i',
      opusPath,
      '-ac',
      '1',
      '-ar',
      '$kFingerprintSampleRate',
      '-f',
      'wav',
      '-acodec',
      'pcm_s16le',
      wavPath,
    ]);
    final code = await session.getReturnCode();
    final wav = File(wavPath);
    if (!ReturnCode.isSuccess(code) || !await wav.exists()) {
      debugPrint('huella: ffmpeg no decodificó el opus (code $code)');
      return null;
    }
    final bytes = await wav.readAsBytes();
    final samples = wavMonoS16leToFloat32(bytes);
    return fingerprintToPayload(fingerprint(samples));
  } catch (error, stack) {
    debugPrint('huella: fallo inesperado al huellar el opus: $error\n$stack');
    return null;
  } finally {
    try {
      final f = File(wavPath);
      if (await f.exists()) await f.delete();
    } catch (_) {}
  }
}

/// Empaqueta la lista de hashes del `fingerprint()` en el payload JSON que espera el Worker.
/// Null si no hay ningún hash útil (ventana más corta que [kFingerprintWindowSize]). Aplica el tope
/// defensivo de [kMaxFingerprintHashes].
Map<String, Object?>? fingerprintToPayload(List<FingerprintHash> hashes) {
  if (hashes.isEmpty) return null;
  final count = hashes.length > kMaxFingerprintHashes
      ? kMaxFingerprintHashes
      : hashes.length;
  final outHashes = List<int>.filled(count, 0);
  final outOffsets = List<int>.filled(count, 0);
  for (var i = 0; i < count; i++) {
    outHashes[i] = hashes[i].hash;
    outOffsets[i] = hashes[i].offset;
  }
  return {'hashes': outHashes, 'offsets': outOffsets};
}

/// Lee un WAV mono PCM 16-bit LE a Float32 [-1, 1]. Busca el chunk `data` (algunos WAV meten chunks LIST/INFO
/// en medio); si no lo encuentra, tira del offset típico de 44 bytes. Mismo truco que `mic_capture.dart`.
Float32List wavMonoS16leToFloat32(Uint8List bytes) {
  var dataStart = 44;
  var dataEnd = bytes.length;
  // Fix auditoría 2026-12-23: el cap antiguo (`i + 8 < bytes.length - 4`) exigía 12 bytes libres; si el chunk
  // `data` empezaba cerca del final del fichero (WAV corto o truncado) no se encontraba y caíamos al offset
  // literal 44 con basura. Basta con 8 bytes para leer el tag + size.
  for (var i = 12; i + 8 <= bytes.length; i++) {
    if (bytes[i] == 0x64 &&
        bytes[i + 1] == 0x61 &&
        bytes[i + 2] == 0x74 &&
        bytes[i + 3] == 0x61) {
      final size =
          ByteData.sublistView(bytes, i + 4, i + 8).getUint32(0, Endian.little);
      dataStart = i + 8;
      dataEnd = dataStart + size;
      break;
    }
  }
  final pcm = bytes.sublist(dataStart, dataEnd.clamp(dataStart, bytes.length));
  return pcm16leToFloat32(pcm);
}
