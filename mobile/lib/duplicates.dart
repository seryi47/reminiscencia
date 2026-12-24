import 'package:flutter/foundation.dart';

// Regla común de «posible duplicado» (ADR-0026), igual que el backend (backend/sonidos/duplicados.py) y la web
// (frontend/web/js/duplicates.js). Los datos y los casos de prueba están en tests/contrato/duplicados.json, que
// comprueba mobile/test/duplicates_test.dart.
//
// Dos canciones son un posible duplicado si su título normalizado es igual y no está vacío y, además: si las dos
// tienen duración (mayor que 0), se diferencian como mucho en [kDuplicateToleranceS] segundos; si a alguna le falta,
// su artista normalizado es igual. El título de una también vale si es «artista título» de la otra (ADR-0032):
// entonces solo cuenta la duración. Solo avisa: nunca impide subir.

/// Diferencia máxima de duración, en segundos (valor base para temas <180 s).
const int kDuplicateToleranceS = 2;

/// Tabla ADAPTATIVA (ADR-0026 ampliado, 2026-12-23): la tolerancia crece con la duración más corta de las dos
/// canciones, para pillar remasters de 3-5 s en temas largos. [toleranceForDuration] consulta la tabla.
/// Entrada: [[upperExclusive, tolerance], ...]. Ordenada; el último entry cubre el resto con [double.infinity].
const List<List<num>> kDuplicateToleranceAdaptive = [
  [180, 2],
  [300, 3],
  [double.infinity, 5],
];

/// Separadores de nombres en un crédito de artista (2026-12-23): «A, B & C y D» → {a, b, c, d}.
const List<String> kCreditSigns = [',', '&', '+', '/'];
const List<String> kCreditWords = ['y', 'x', 'e', 'and', 'vs', 'feat', 'ft', 'featuring', 'con', 'with'];

/// Letras que se pliegan (posición a posición) a [kFoldTo].
const String kFoldFrom = 'áàäâãåāéèëêēíìïîīóòöôõøōúùüûūñçýÿ';
const String kFoldTo = 'aaaaaaaeeeeeiiiiiooooooouuuuuncyy';

/// Contenido de un paréntesis o corchete que se quita del título, ya normalizado.
const List<String> kDuplicateTags = [
  'official video',
  'official music video',
  'official animated music video',
  'official animated video',
  'animated music video',
  'official mv',
  'mv',
  'official audio',
  'official lyric video',
  'official visualizer',
  'lyric video',
  'lyrics video',
  'video lyric',
  'video lyrics',
  'video oficial',
  'videoclip oficial',
  'videoclip',
  'video',
  'audio oficial',
  'audio',
  'letra',
  'con letra',
  'lyrics',
  'lyric',
  'visualizer',
  'hd',
  'hq',
  '4k',
];

/// Marcas de featuring: un grupo que empieza por una se quita, y desde la primera (si no es la primera palabra) se
/// corta el resto del título.
const List<String> kFeaturingMarks = ['ft', 'feat', 'featuring'];

/// Dentro de un grupo `(...)`, además de ft/feat/featuring cuentan como featuring los enlaces en español/inglés
/// «con» y «with». NO se añaden a kFeaturingMarks top-level porque cortarían títulos legítimos tipo
/// «Hablando con Dios». Ampliación 2026-12-24 tras ver «Stay (con Mikky Ekko)» o «Blue Lights (con Dosseh)»
/// pasar como «nuevas» en Transferir música aunque la biblioteca tuviera «Stay» / «Blue Lights» ya.
const List<String> kFeaturingInGroups = ['ft', 'feat', 'featuring', 'con', 'with'];

/// Palabras-ruido sueltas: si TODAS las palabras del grupo están aquí, el grupo se elimina, aunque la frase
/// completa no coincida con ninguna etiqueta (p. ej. «(Official Video - Clean Version)» → `official`+`video`+
/// `clean`+`version` son todas ruido → se tira). «Live», «Remix», «Acoustic» NO entran aquí porque sí cambian
/// la grabación.
const List<String> kGroupNoiseWords = [
  'official', 'oficial', 'video', 'videoclip', 'music', 'mv', 'lyric', 'lyrics', 'audio', 'letra',
  'visualizer', 'hd', 'hq', '4k', 'clean', 'version', 'edit', 'original', 'animated',
];

final RegExp _combining = RegExp('[̀-ͯ]');
final RegExp _signs = RegExp(r'[^\p{L}\p{N}]+', unicode: true);
final RegExp _group = RegExp(r'[(\[]([^()\[\]]*)[)\]]');
final Set<String> _tags = kDuplicateTags.toSet();
final Set<String> _featuring = kFeaturingMarks.toSet();
final Set<String> _featuringInGroups = kFeaturingInGroups.toSet();
final Set<String> _noiseWords = kGroupNoiseWords.toSet();

/// Minúsculas, sin marcas combinantes (U+0300 a U+036F) y con las letras de [kFoldFrom] plegadas a [kFoldTo]. Lo usan
/// también la búsqueda (lib/fuzzy_search.dart, ADR-0028) y la web (foldText de js/catalog.js).
String foldText(String text) {
  final lower = text.toLowerCase().replaceAll(_combining, '');
  final buffer = StringBuffer();
  for (final rune in lower.runes) {
    final char = String.fromCharCode(rune);
    final index = kFoldFrom.indexOf(char);
    buffer.write(index < 0 ? char : kFoldTo[index]);
  }
  return buffer.toString();
}

List<String> _words(String text) => text
    .replaceAll(_signs, ' ')
    .split(' ')
    .where((word) => word.isNotEmpty)
    .toList();

/// Título comparable: sin mayúsculas, acentos, signos, etiquetas como «(Official Video)» ni featuring.
String normalizeDuplicateTitle(String title) {
  final grouped = foldText(title).replaceAllMapped(_group, (match) {
    final inner = match.group(1)!;
    final words = _words(inner);
    if (words.isEmpty) return ' ';
    if (_tags.contains(words.join(' '))) return ' ';
    if (_featuringInGroups.contains(words[0])) return ' ';
    if (words.every(_noiseWords.contains)) return ' ';
    return ' $inner ';
  });
  var words = _words(grouped);
  for (var i = 1; i < words.length; i++) {
    if (_featuring.contains(words[i])) {
      words = words.sublist(0, i);
      break;
    }
  }
  return words.join(' ');
}

/// Artista comparable: sin mayúsculas, acentos ni signos, con espacios simples.
String normalizeDuplicateArtist(String artist) =>
    _words(foldText(artist)).join(' ');

final RegExp _creditSigns = RegExp(
  r'\s*[' + kCreditSigns.map(RegExp.escape).join('') + r']\s*',
);
final RegExp _creditWords = RegExp(
  r'\s+(?:' + kCreditWords.join('|') + r')\s+',
);

/// Los nombres independientes de un crédito de artista (ADR-0026 ampliado, 2026-12-23): «Rihanna, Mikky Ekko»
/// → {'rihanna', 'mikky ekko'}. Si el split por separadores no deja nada, se devuelve el artista entero normalizado.
Set<String> artistCredits(String artist) {
  final full = normalizeDuplicateArtist(artist);
  if (full.isEmpty) return <String>{};
  final result = <String>{};
  for (final part in foldText(artist).split(_creditSigns)) {
    for (final name in ' $part '.split(_creditWords)) {
      final normalized = _words(name).join(' ');
      if (normalized.isNotEmpty) result.add(normalized);
    }
  }
  return result.isEmpty ? {full} : result;
}

/// ¿Los créditos de los dos comparten algún nombre? Dos vacíos → true (misma política de antes); uno vacío → false.
bool artistCreditsOverlap(String a, String b) {
  final ca = artistCredits(a);
  final cb = artistCredits(b);
  if (ca.isEmpty && cb.isEmpty) return true;
  if (ca.isEmpty || cb.isEmpty) return false;
  return ca.any(cb.contains);
}

/// Tolerancia adaptativa en segundos para la más corta de las dos duraciones (2026-12-23).
int toleranceForDuration(double durationS) {
  if (!durationS.isFinite || durationS <= 0) {
    return kDuplicateToleranceAdaptive.first[1].toInt();
  }
  for (final entry in kDuplicateToleranceAdaptive) {
    if (durationS < entry[0]) return entry[1].toInt();
  }
  return kDuplicateToleranceAdaptive.last[1].toInt();
}

/// Lo que se compara de una canción: título, artista, duración (null si no se conoce) y, opcional, el videoId de
/// YouTube de donde salió (ADR-0026 ampliado, 2026-12-23): si dos candidatos comparten youtubeId, es LA MISMA.
@immutable
class DuplicateCandidate {
  const DuplicateCandidate({
    required this.title,
    this.artist = '',
    this.durationS,
    this.youtubeId = '',
  });

  final String title;
  final String artist;
  final double? durationS;
  final String youtubeId;
}

double? _duration(double? value) =>
    value != null && value.isFinite && value > 0 ? value : null;

/// «artista título» normalizado (ADR-0032), para comparar con un archivo «Artista - Título»; vacío si falta alguno.
String titleWithArtist(DuplicateCandidate song) {
  final artist = normalizeDuplicateArtist(song.artist);
  final title = normalizeDuplicateTitle(song.title);
  return artist.isNotEmpty && title.isNotEmpty ? '$artist $title' : '';
}

/// ¿Parecen la misma canción? Los títulos coinciden si sus normalizados son iguales y no vacíos (sin las dos
/// duraciones decide el artista), o si el de una es «artista título» de la otra («Bad Bunny - Monaco.mp3» frente a
/// «Monaco» de «Bad Bunny»; ADR-0032), y entonces el artista ya coincide: solo cuenta la duración.
bool isPossibleDuplicate(DuplicateCandidate a, DuplicateCandidate b) {
  // Dedup «duro» por videoId YT: si ambos lo tienen y coinciden, es la misma canción (2026-12-23).
  if (a.youtubeId.isNotEmpty && a.youtubeId == b.youtubeId) return true;
  final titleA = normalizeDuplicateTitle(a.title);
  final titleB = normalizeDuplicateTitle(b.title);
  final sameTitle = titleA.isNotEmpty && titleA == titleB;
  final crossed =
      (titleA.isNotEmpty && titleA == titleWithArtist(b)) ||
      (titleB.isNotEmpty && titleB == titleWithArtist(a));
  if (!sameTitle && !crossed) return false;
  final da = _duration(a.durationS);
  final db = _duration(b.durationS);
  if (da != null && db != null) {
    final tolerance = toleranceForDuration(da < db ? da : db);
    return (da - db).abs() <= tolerance;
  }
  return crossed || artistCreditsOverlap(a.artist, b.artist);
}

/// Las de [others] que parecen la misma canción que [candidate], en su orden.
List<T> possibleDuplicates<T extends DuplicateCandidate>(
  DuplicateCandidate candidate,
  Iterable<T> others,
) => [
  for (final other in others)
    if (isPossibleDuplicate(candidate, other)) other,
];

/// Aviso de una canción que se va a subir y parece repetida.
@immutable
class UploadDuplicate {
  const UploadDuplicate({
    required this.index,
    required this.matchTitle,
    required this.matchDurationS,
    required this.inBatch,
  });

  /// Posición del archivo en la tanda.
  final int index;

  /// Título de la canción de la biblioteca (o del otro archivo de la tanda) a la que se parece.
  final String matchTitle;
  final double? matchDurationS;

  /// True si se parece a otro archivo anterior de la misma tanda; false si a una canción de la biblioteca.
  final bool inBatch;

  /// «Parece que ya está en la biblioteca: «X» (3:21). ¿Subirla igualmente?»
  String get message {
    final duration = _duration(matchDurationS);
    final when = duration == null ? '' : ' (${_clock(duration)})';
    final where = inBatch
        ? 'Parece repetida en esta subida'
        : 'Parece que ya está en la biblioteca';
    return '$where: «$matchTitle»$when. ¿Subirla igualmente?';
  }
}

String _clock(double seconds) {
  final total = seconds.floor();
  final h = total ~/ 3600;
  final m = (total % 3600) ~/ 60;
  final s = (total % 60).toString().padLeft(2, '0');
  return h > 0 ? '$h:${m.toString().padLeft(2, '0')}:$s' : '$m:$s';
}

/// Para cada archivo de [batch], el primer parecido: antes una canción de [library]; si no, un archivo anterior de la
/// misma tanda. Solo devuelve los archivos que se parecen a algo, en orden.
List<UploadDuplicate> findUploadDuplicates(
  List<DuplicateCandidate> batch,
  List<DuplicateCandidate> library,
) {
  final found = <UploadDuplicate>[];
  for (var i = 0; i < batch.length; i++) {
    final candidate = batch[i];
    final inLibrary = possibleDuplicates(candidate, library);
    if (inLibrary.isNotEmpty) {
      found.add(
        UploadDuplicate(
          index: i,
          matchTitle: inLibrary.first.title,
          matchDurationS: inLibrary.first.durationS,
          inBatch: false,
        ),
      );
      continue;
    }
    final earlier = possibleDuplicates(candidate, batch.sublist(0, i));
    if (earlier.isNotEmpty) {
      found.add(
        UploadDuplicate(
          index: i,
          matchTitle: earlier.first.title,
          matchDurationS: earlier.first.durationS,
          inBatch: true,
        ),
      );
    }
  }
  return found;
}
