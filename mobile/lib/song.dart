import 'covers.dart';

/// Una canción del catálogo público (https://reminiscencia.cometia.es/data/songs.json).
class Song {
  const Song({
    required this.id,
    required this.title,
    required this.artist,
    required this.year,
    required this.tags,
    required this.folderId,
    required this.durationS,
    required this.license,
    required this.audio,
    this.cover,
    this.local = false,
    this.uploadStatus,
    this.track,
    this.gainDb,
    this.pendingEdit = false,
    this.youtubeId = '',
    this.sha256 = '',
  });

  final String id;
  final String title;
  final String artist;
  final int? year;
  final List<String> tags;
  final String? folderId;
  final double durationS;
  final String license;

  /// Ruta relativa a la web, por ejemplo "audio/S123.opus". En una canción local (ADR-0013) es la ruta absoluta del fichero.
  final String audio;

  /// Portada publicada, relativa a la web (`covers/<id>.jpg`). Null si no tiene o si la ruta no es válida.
  final String? cover;

  /// True si la canción se subió desde este teléfono. Nunca viene del catálogo público.
  final bool local;

  /// Estado de una canción recién subida desde este teléfono que todavía no está en el catálogo público
  /// («Publicándose…» o «Error»). Suena desde su copia Opus local. Null en el resto de canciones.
  final String? uploadStatus;

  /// Número de pista dentro de su álbum (ADR-0026): entero desde 1. Null si no tiene álbum o el catálogo no lo trae.
  final int? track;

  /// Ganancia de normalización de volumen en dB (ADR-0046): puede ser negativa (atenuar) o positiva; null si no se conoce.
  final double? gainDb;

  /// True si se ve con un cambio enviado que todavía no ha llegado al catálogo (ADR-0027, «Pendiente»).
  final bool pendingEdit;

  /// Id del vídeo de YouTube de donde salió esta canción (ADR-0026 ampliado, 2026-12-23), o vacío si no se conoce.
  /// Lo usa el dedup «duro»: dos canciones con el mismo youtubeId son LITERALMENTE la misma, sin mirar nada más.
  /// Se publica en el catálogo como `youtube_video_id` (top-level; el campo `source` del catálogo es una URL).
  final String youtubeId;

  /// SHA-256 hex del fichero Opus publicado (64 chars minúsculas), o vacío si el catálogo no lo trae.
  /// Añadido 2026-12-25 (1.4.84) para que `UploadTracker._matchByContent` pueda resolver el fantasma
  /// «Publicándose…» por contenido real, en vez de derivar un id (`S` + sha[:16]) que no coincidía
  /// con el id aleatorio que `nextId('S')` genera en el Worker.
  final String sha256;

  /// True si es una subida que todavía no se ha publicado.
  bool get provisional => uploadStatus != null;

  factory Song.fromJson(Map<String, dynamic> json) {
    return Song(
      id: json['id'] as String,
      title: json['title'] as String,
      artist: (json['artist'] as String?) ?? '',
      year: (json['year'] as num?)?.toInt(),
      tags: ((json['tags'] as List?) ?? const [])
          .map((e) => e.toString())
          .toList(),
      folderId: json['folder_id'] as String?,
      durationS: (json['duration_s'] as num?)?.toDouble() ?? 0,
      license: (json['license'] as String?) ?? '',
      audio: json['audio'] as String,
      cover: cleanCoverPath(json['cover']),
      track: cleanTrack(json['track']),
      gainDb: cleanGain(json['gain_db']),
      youtubeId: _extractYoutubeId(json['youtube_video_id']),
      sha256: _extractSha256(json['sha256']),
    );
  }
}

/// SHA-256 hex válido (64 caracteres, 0-9a-f) o cadena vacía.
String _extractSha256(Object? value) {
  if (value is! String) return '';
  final trimmed = value.trim().toLowerCase();
  if (trimmed.length != 64) return '';
  for (final rune in trimmed.runes) {
    final ok = (rune >= 0x30 && rune <= 0x39) || (rune >= 0x61 && rune <= 0x66);
    if (!ok) return '';
  }
  return trimmed;
}

/// Extrae el id del vídeo YT del campo top-level `youtube_video_id` del catálogo (ADR-0026 ampliado, 2026-12-23).
String _extractYoutubeId(Object? value) => value is String ? value.trim() : '';

/// Número de pista válido (entero desde 1) o null. Un 2.0, un texto o un booleano no valen.
int? cleanTrack(Object? value) => value is int && value >= 1 ? value : null;

/// Ganancia de normalización válida (número finito, puede ser negativa) o null (ADR-0046).
double? cleanGain(Object? value) =>
    value is num && value is! bool && value.toDouble().isFinite ? value.toDouble() : null;

/// Canciones de un álbum en su orden (ADR-0026): primero las que tienen número de pista, de menor a mayor (a igualdad,
/// en el orden en que llegan), y después las que no lo tienen, en el orden en que llegan (el de hoy).
List<Song> sortByTrack(Iterable<Song> songs) {
  final indexed = songs.toList().asMap().entries.toList();
  indexed.sort((a, b) {
    final ta = a.value.track;
    final tb = b.value.track;
    if (ta != null && tb != null && ta != tb) return ta.compareTo(tb);
    if (ta != null && tb == null) return -1;
    if (ta == null && tb != null) return 1;
    return a.key.compareTo(b.key);
  });
  return [for (final entry in indexed) entry.value];
}

/// Álbum del catálogo (https://reminiscencia.cometia.es/data/folders.json). En los datos se llama «carpeta» (folder).
class Folder {
  const Folder({
    required this.id,
    required this.name,
    required this.parentId,
    this.artist = '',
    this.cover,
    this.pendingEdit = false,
  });

  final String id;
  final String name;
  final String? parentId;

  /// Artista del álbum. Vacío si no se conoce.
  final String artist;

  /// Portada publicada, relativa a la web (`covers/<id>.jpg`). Null si no tiene.
  final String? cover;

  /// True si se ve con un cambio enviado que todavía no ha llegado al catálogo (ADR-0027, «Pendiente»).
  final bool pendingEdit;

  factory Folder.fromJson(Map<String, dynamic> json) => Folder(
    id: json['id'] as String,
    name: json['name'] as String,
    parentId: json['parent_id'] as String?,
    artist: json['artist'] is String ? (json['artist'] as String).trim() : '',
    cover: cleanCoverPath(json['cover']),
  );
}
