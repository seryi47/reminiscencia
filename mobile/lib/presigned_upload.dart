// Subida directa a R2 con URL firmada desde la APK (ADR-0052 ampliación 2026-11-26).
// El audio no pasa por el Worker: el móvil pide la URL en `/api/upload/presign`, sube con PUT directo y, solo si va en varias
// partes, lo cierra en `/api/upload/complete`. Si algo falla (el Worker responde 503 sin los secretos de R2, no hay
// contraseña, se corta la red…), SharedUploader sigue por trozos (`/api/subir`).

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;

import 'auth_store.dart';
import 'shared_http.dart';

class PresignedUploadException implements Exception {
  PresignedUploadException(this.message, {this.phase = 'unknown', this.statusCode = 0});
  final String message;
  final String phase;
  final int statusCode;
  @override
  String toString() => 'PresignedUpload[$phase/$statusCode]: $message';
}

class PresignedUploadResult {
  PresignedUploadResult({required this.r2Key, required this.sha256, required this.sizeBytes, required this.uploadId});
  final String r2Key;
  final String sha256;
  final int sizeBytes;
  // uploadId del presign (entrada/<uploadId>/<filename>). Se envía al Worker en el payload de buzonPublish
  // para que haga el move privado→público en O(1) en vez de escanear el bucket (ADR-0052 fix 2026-12-25 p.m.).
  final String uploadId;
}

/// Tiempo máximo de las peticiones cortas (firmar y confirmar).
const Duration kPresignTimeout = Duration(seconds: 30);

/// Tiempo máximo para subir [bytes]: con mala cobertura una canción cabe de sobra (20 KB/s, y nunca menos de minuto y
/// medio). Sin tope, una conexión muerta dejaba la subida en «Subiendo…» para siempre y con ella toda la cola.
Duration presignedPutTimeout(int bytes) =>
    Duration(seconds: 90 + bytes ~/ (20 * 1024));

class PresignedUploader {
  PresignedUploader({
    required this.baseUrl,
    required this.authStore,
    http.Client? httpClient,
  }) : _http = httpClient ?? sharedHttpClient,
       _ownsHttp = httpClient != null;

  final Uri baseUrl;
  final AuthStore authStore;
  final http.Client _http;
  final bool _ownsHttp;

  /// [title], [artist] y el álbum se guardan con la subida: si la app no llega a publicarla, el servidor la publica con ellos
  /// (ADR-0059). Son opcionales.
  Future<PresignedUploadResult> upload(
    File file, {
    String? fileName,
    String title = '',
    String artist = '',
    String? albumId,
    String? albumName,
  }) async {
    final bytes = await file.readAsBytes();
    final name = fileName ?? file.uri.pathSegments.last;
    return uploadBytes(
      bytes,
      fileName: name,
      title: title,
      artist: artist,
      albumId: albumId,
      albumName: albumName,
    );
  }

  Future<PresignedUploadResult> uploadBytes(
    Uint8List bytes, {
    required String fileName,
    String title = '',
    String artist = '',
    String? albumId,
    String? albumName,
  }) async {
    final shaHex = sha256.convert(bytes).toString();
    final sizeBytes = bytes.length;
    final auth = await authStore.withAuth();
    final headers = <String, String>{'Content-Type': 'application/json', ...auth};
    final presign = await _postJson(
      path: '/api/upload/presign',
      headers: headers,
      body: {
        'filename': fileName,
        'sizeBytes': sizeBytes,
        'contentType': 'audio/ogg',
        if (title.isNotEmpty) 'title': title,
        if (artist.isNotEmpty) 'artist': artist,
        if (albumId != null && albumName != null) 'album': {'id': albumId, 'name': albumName},
      },
      phase: 'presign',
    );
    if (presign['ok'] != true) {
      throw PresignedUploadException(presign['error']?.toString() ?? 'Respuesta sin ok', phase: 'presign-shape');
    }
    final mode = presign['mode'] as String? ?? 'simple';
    final r2Key = presign['r2Key'] as String? ?? '';
    List<Map<String, dynamic>> partsOut = [];
    if (mode == 'simple') {
      final uploadUrl = presign['uploadUrl'] as String;
      final put = await _put(uploadUrl, bytes, phase: 'put-simple');
      if (put.statusCode < 200 || put.statusCode >= 300) {
        throw PresignedUploadException('PUT simple falló', phase: 'put-simple', statusCode: put.statusCode);
      }
    } else {
      final chunkBytes = (presign['chunkBytes'] as num).toInt();
      final parts = (presign['parts'] as List).cast<Map<String, dynamic>>();
      for (final part in parts) {
        final n = (part['partNumber'] as num).toInt();
        final start = (n - 1) * chunkBytes;
        final end = (start + chunkBytes).clamp(0, bytes.length);
        final slice = bytes.sublist(start, end);
        final put = await _put(part['uploadUrl'] as String, slice, phase: 'put-multipart');
        if (put.statusCode < 200 || put.statusCode >= 300) {
          throw PresignedUploadException('PUT multipart parte $n falló', phase: 'put-multipart', statusCode: put.statusCode);
        }
        final etag = put.headers['etag'] ?? put.headers['ETag'];
        if (etag == null) {
          throw PresignedUploadException('PUT multipart parte $n sin ETag', phase: 'put-multipart-etag');
        }
        partsOut.add({'partNumber': n, 'etag': etag});
      }
    }
    // Con un solo PUT no hay nada que cerrar: el audio ya está. Pedirlo igual hacía que un corte justo ahí lo mandara entero
    // otra vez, por trozos.
    if (mode == 'multipart') {
      await _postJson(
        path: '/api/upload/complete',
        headers: headers,
        body: {'r2Key': r2Key, 's3UploadId': presign['s3UploadId'], 'parts': partsOut},
        phase: 'complete',
      );
    }
    // uploadId es la segunda parte de r2Key = entrada/<uploadId>/<filename>. El Worker lo garantiza en presign.
    final parts = r2Key.split('/');
    final uploadId = parts.length >= 2 ? parts[1] : (presign['uploadId'] as String? ?? '');
    return PresignedUploadResult(r2Key: r2Key, sha256: shaHex, sizeBytes: sizeBytes, uploadId: uploadId);
  }

  Future<http.Response> _put(String url, Uint8List bytes, {required String phase}) async {
    try {
      return await _http.put(Uri.parse(url), body: bytes).timeout(presignedPutTimeout(bytes.length));
    } on TimeoutException {
      throw PresignedUploadException('La subida se quedó parada.', phase: '$phase-network');
    }
  }

  Future<Map<String, dynamic>> _postJson({
    required String path,
    required Map<String, String> headers,
    required Map<String, dynamic> body,
    required String phase,
  }) async {
    final uri = baseUrl.replace(path: path);
    http.Response response;
    try {
      response = await _http
          .post(uri, headers: headers, body: jsonEncode(body))
          .timeout(kPresignTimeout);
    } on SocketException catch (e) {
      throw PresignedUploadException('Error de red: ${e.message}', phase: '$phase-network');
    } on TimeoutException {
      throw PresignedUploadException('El servidor no responde.', phase: '$phase-network');
    }
    if (response.statusCode == 503) {
      throw PresignedUploadException('Subida directa no configurada en el servidor.', phase: '$phase-503', statusCode: 503);
    }
    if (response.statusCode == 401) {
      throw PresignedUploadException('Falta la contraseña del Worker.', phase: '$phase-auth', statusCode: 401);
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw PresignedUploadException('HTTP ${response.statusCode}', phase: '$phase-http', statusCode: response.statusCode);
    }
    try {
      return (jsonDecode(response.body) as Map).cast<String, dynamic>();
    } catch (_) {
      throw PresignedUploadException('Respuesta no es JSON.', phase: '$phase-parse');
    }
  }

  void close() {
    if (_ownsHttp) _http.close();
  }
}
