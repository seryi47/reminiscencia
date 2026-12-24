// Detecta en una playlist de YouTube las pistas que ya están en la biblioteca y las aparta antes de convertir, para no
// re-descargar lo que ya tenemos (ADR-0019 ampliado). Reusa la regla tolerante de `library_match.dart` (ADR-0046):
// ignora diferencias cosméticas (feat., remaster…) sin confundir una versión en directo o un remix con la de estudio.
//
// Entrada: la lista de `YoutubeTrack` que devuelve `YoutubeImporter.listPlaylist` + el catálogo actual como lista de
// `Song`. Salida: tres listas en el mismo orden original — `toDownload` (nuevas), `skipped` (ya las tienes) y la lista
// total devuelta por el proxy, para que la UI pueda mostrar el conteo completo. No llama a la red: se decide por los
// datos que ya tenemos en memoria.
//
// NOTA sobre la duración: el proxy `/api/youtube/playlist` del Worker normalmente no devuelve duración por pista
// (sólo título y artista), así que `isSameLibraryTrack` compara por título+artista en ese caso. `library_match` ya
// decide correctamente cuando falta la duración de una de las dos canciones comparadas (ver `library_match.dart`).

import 'package:flutter/foundation.dart' show compute;

import 'duplicates.dart';
import 'library_match.dart';
import 'song.dart';
import 'youtube_importer.dart';

/// Hosts legítimos que sirven el formato `youtu.be/<id>`. Igualdad estricta: `endsWith('youtu.be')` aceptaría
/// `evil-youtu.be/aaa` y permitiría colisionar con un videoId del catálogo, haciendo que el dedup «duro»
/// marque como «ya la tienes» una pista ajena (fix auditoría 2026-12-23).
const Set<String> _kYoutuBeHosts = {'youtu.be', 'www.youtu.be', 'm.youtu.be'};

/// Extrae el id del vídeo de YouTube de una URL típica (`https://www.youtube.com/watch?v=...` o
/// `https://youtu.be/...`), para dedup «duro» por videoId (ADR-0026 ampliado, 2026-12-23). Vacío si no se puede.
String youtubeVideoIdFromUrl(String url) {
  final uri = Uri.tryParse(url);
  if (uri == null) return '';
  final v = uri.queryParameters['v'];
  if (v != null && v.isNotEmpty) return v;
  if (_kYoutuBeHosts.contains(uri.host.toLowerCase()) && uri.pathSegments.isNotEmpty) {
    return uri.pathSegments.first;
  }
  return '';
}

/// Extrae el id de la playlist YouTube del parámetro `list=` de la URL (memoria entre importaciones,
/// 2026-12-23). Vacío si no se puede o la URL no es una playlist.
String youtubePlaylistIdFromUrl(String url) {
  final uri = Uri.tryParse(url);
  if (uri == null) return '';
  final list = uri.queryParameters['list'];
  if (list == null) return '';
  // Mismo rango que acepta el Worker (`[A-Za-z0-9_-]{1,64}`). Algo más largo o vacío → no es válido.
  if (!RegExp(r'^[A-Za-z0-9_-]{1,64}$').hasMatch(list)) return '';
  return list;
}

/// Resultado del filtrado por catálogo.
class YoutubeDedupResult {
  const YoutubeDedupResult({
    required this.all,
    required this.toDownload,
    required this.skipped,
  });

  /// Lista original devuelta por el proxy, sin orden alterado.
  final List<YoutubeTrack> all;

  /// Las que NO están en la biblioteca y deben convertirse y subirse.
  final List<YoutubeTrack> toDownload;

  /// Las que ya están en la biblioteca según `isSameLibraryTrack`.
  final List<YoutubeTrack> skipped;

  int get total => all.length;
  int get alreadyCount => skipped.length;
  int get newCount => toDownload.length;
}

/// Convierte una canción publicada de la biblioteca en un candidato para `isSameLibraryTrack`. Propaga el `youtubeId`
/// si la canción lo guarda en el catálogo (ADR-0026 ampliado, 2026-12-23): así el dedup «duro» cruza una pista nueva
/// contra la que YA tienes salida del MISMO vídeo, sin falsos negativos por metadatos distintos.
DuplicateCandidate candidateFromSong(Song song) => DuplicateCandidate(
      title: song.title,
      artist: song.artist,
      durationS: song.durationS,
      youtubeId: song.youtubeId,
    );

/// Convierte una pista de YouTube en un candidato para `isSameLibraryTrack`. El proxy de playlist del Worker no suele
/// devolver duración, así que `durationS` queda `null` y `library_match` decide por título + artista. El `youtubeId`
/// se extrae del propio `url`: con él, el dedup «duro» short-circuita contra canciones del catálogo que lleven el mismo.
DuplicateCandidate candidateFromYoutube(YoutubeTrack track) => DuplicateCandidate(
      title: track.title,
      artist: track.artist,
      // `expectedDurationS` sólo lo rellena el flujo de UNA pista (vídeo suelto o Spotify), nunca una playlist YouTube
      // vista por el proxy. Se pasa igual: si viene, ayuda; si es null, no estorba.
      durationS: track.expectedDurationS,
      youtubeId: youtubeVideoIdFromUrl(track.url),
    );

/// Parte la lista en «ya la tienes» vs «es nueva» mirando únicamente título, artista y (opcionalmente) duración.
YoutubeDedupResult filterYoutubePlaylist(List<YoutubeTrack> tracks, List<Song> librarySongs) {
  final library = <DuplicateCandidate>[
    for (final song in librarySongs) candidateFromSong(song),
  ];
  final toDownload = <YoutubeTrack>[];
  final skipped = <YoutubeTrack>[];
  for (final track in tracks) {
    final probe = candidateFromYoutube(track);
    final already = library.any((song) => isSameLibraryTrack(probe, song));
    if (already) {
      skipped.add(track);
    } else {
      toDownload.add(track);
    }
  }
  return YoutubeDedupResult(all: tracks, toDownload: toDownload, skipped: skipped);
}

// 2026-12-25: el cross de 200 pistas × 607 catálogo = 121.400 comparaciones fuzzy bloqueó el main isolate y
// disparó ANR «Reminiscencia no responde» al importar playlists grandes desde la APK (reproducido con la
// playlist PLINZpJvQaDXA). Fix: ejecutar el filtrado en un isolate aparte vía `compute()`.
YoutubeDedupResult _filterYoutubePlaylistIsolate(_FilterPlaylistArgs args) =>
    filterYoutubePlaylist(args.tracks, args.librarySongs);

class _FilterPlaylistArgs {
  const _FilterPlaylistArgs(this.tracks, this.librarySongs);
  final List<YoutubeTrack> tracks;
  final List<Song> librarySongs;
}

Future<YoutubeDedupResult> filterYoutubePlaylistAsync(
  List<YoutubeTrack> tracks,
  List<Song> librarySongs,
) {
  return compute(_filterYoutubePlaylistIsolate, _FilterPlaylistArgs(tracks, librarySongs));
}
