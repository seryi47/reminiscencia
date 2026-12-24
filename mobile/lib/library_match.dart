// Regla común (web + APK) de «¿esta pista de Spotify ya está en mi biblioteca?» para «Transferir música» (ADR-0046).
// Datos y casos en tests/contrato/biblioteca-match.json; el espejo en la web es frontend/web/js/library-match.js.
//
// Es MÁS TOLERANTE que la regla de duplicados (ADR-0026) a propósito: evita contar como «falta» una canción que ya tienes
// por diferencias menores (un «Remastered» en el título, un «feat.» de más en el artista o unos segundos de duración).
// Parte del título ya normalizado de duplicados (sin ruido ni «feat») y, encima, quita las etiquetas NEUTRAS (remaster,
// radio edit… = misma grabación) pero CONSERVA las de versión (live, remix, acústico…), que sí son otra grabación.

import 'duplicates.dart';

const double kLibraryMatchToleranceS = 8;
/// Tolerancia MÁS AMPLIA para cuando ya hay señal fuerte (cross ADR-0032 o fuzzy). Los vídeos de YouTube
/// llevan casi siempre intro/outro gráfico que añade 10-45 s al audio puro. Ampliación 2026-12-24.
const double kLibraryMatchToleranceLaxS = 45;

/// Etiquetas que NO cambian la grabación: se quitan de la clave de título para que «Clocks (Remastered)» = «Clocks».
const List<String> kNeutralVersionTags = [
  'remaster',
  'remastered',
  'remasterizado',
  'remasterizada',
  'remastered version',
  'radio edit',
  'radio version',
  'single version',
  'album version',
  'original mix',
];

const Set<String> _featuring = {'ft', 'feat', 'featuring', 'con', 'with'};
const String _year = r'(?:19|20)\d\d';
String _escapeRe(String text) => text.replaceAllMapped(RegExp(r'[.*+?^${}()|[\]\\]'), (m) => '\\${m.group(0)}');

/// Tags de versión que cambian la grabación (NO es la misma pista). Si aparecen en un lado y en el otro no, es
/// otra versión y el matcher debe decir false antes del fuzzy.
const Set<String> _versionChangingTags = {
  'live', 'directo', 'vivo', 'concierto', 'concert', 'unplugged', 'session', 'sesion',
  'acoustic', 'acustico', 'acustica',
  'remix', 'rmx', 'bootleg', 'flip', 'mashup', 'dub',
  'instrumental', 'karaoke',
  'cover', 'tribute', 'tributo',
  'acapella', 'acappella',
  'demo',
  'extended',
  'nightcore', 'slowed', 'sped',
};

Set<String> _versionTagsIn(String title) {
  if (title.isEmpty) return {};
  final key = normalizeDuplicateTitle(title);
  final out = <String>{};
  for (final w in key.split(' ')) {
    if (_versionChangingTags.contains(w)) out.add(w);
  }
  return out;
}

/// Stopwords del matcher fuzzy (2026-12-24). Mismo listado que `FUZZY_STOPWORDS` en js/library-match.js:
/// ruido que la normalización de duplicados no atrapa + artículos/preposiciones comunes.
const Set<String> _fuzzyStopwords = {
  'official', 'oficial', 'video', 'videoclip', 'music', 'mv', 'lyric', 'lyrics', 'audio', 'letra',
  'visualizer', 'hd', 'hq', '4k', 'clean', 'version', 'edit', 'original', 'animated', 'live', 'remaster',
  'remastered', 'remasterizado', 'remasterizada', 'radio', 'single', 'album', 'mix', 'bonus', 'track',
  'disco', 'completo', 'full', 'teaser', 'trailer',
  'de', 'del', 'la', 'las', 'el', 'los', 'un', 'una', 'y', 'o', 'a', 'al', 'en', 'the', 'an', 'of',
  'and', 'or', 'to', 'in',
};

Set<String> _contentTokens(String text) {
  if (text.isEmpty) return {};
  final key = libraryTitleKey(text);
  final out = <String>{};
  for (final w in key.split(' ')) {
    if (w.isEmpty) continue;
    final isDigits = RegExp(r'^\d+$').hasMatch(w);
    if (w.length < 3 && !isDigits) continue;
    if (_fuzzyStopwords.contains(w)) continue;
    out.add(w);
  }
  return out;
}

bool _fuzzySubsetMatch(Set<String> a, Set<String> b, {double minOverlap = 0.75, int minShared = 2}) {
  final small = a.length <= b.length ? a : b;
  if (small.length < minShared) return false;
  final big = identical(small, a) ? b : a;
  bool inBig(String t) {
    if (big.contains(t)) return true;
    if (t.length < 4) return false;
    for (final v in big) {
      if (v.length >= 4 && (v.contains(t) || t.contains(v))) return true;
    }
    return false;
  }
  var shared = 0;
  for (final t in small) { if (inBig(t)) shared += 1; }
  final ratio = shared / small.length;
  return shared >= minShared && ratio >= minOverlap;
}

/// Clave de título para comparar presencia en biblioteca: la normalización de duplicados (minúsculas, sin acentos, sin ruido
/// ni «feat») y, encima, quitar las etiquetas NEUTRAS (remaster, radio edit…) con un año pegado si lo llevan, PERO
/// conservando las de versión (live, remix…). Se quita solo la etiqueta, no el grupo entero, para no tirar un «Live» que vaya
/// junto a un «Remastered».
String libraryTitleKey(String title) {
  var key = normalizeDuplicateTitle(title);
  final tags = [...kNeutralVersionTags]..sort((a, b) => b.length - a.length);
  for (final tag in tags) {
    final re = RegExp('(?:^|\\s)(?:$_year\\s+)?${_escapeRe(tag)}(?:\\s+$_year)?(?=\\s|\$)');
    key = key.replaceAll(re, ' ');
  }
  return key.replaceAll(RegExp(r'\s+'), ' ').trim();
}

List<String> _artistTokens(String artist) => normalizeDuplicateArtist(artist)
    .split(' ')
    .where((word) => word.isNotEmpty && !_featuring.contains(word))
    .toList();

bool _isSubset(List<String> x, List<String> y) => x.every(y.contains);
bool _sameArtistSet(List<String> x, List<String> y) => x.length == y.length && _isSubset(x, y) && _isSubset(y, x);

double? _duration(double? value) =>
    value != null && value.isFinite && value > 0 ? value : null;

/// ¿Esta pista ya está en la biblioteca? Simétrica. Misma lógica que isSameLibraryTrack de la web.
/// - mismo videoId YT (si ambos lo tienen) → misma canción, sin más (ADR-0046 ampliado, 2026-12-23);
/// - mismo título normalizado → luego artistas: mismo artista exacto → misma grabación aunque la duración difiera
///   (radio edit); solape parcial (uno es «feat» del otro) → solo si la duración cuadra (±tolerancia); artistas
///   distintos → no; falta algún artista → decide la duración o, sin ella, basta el título;
/// - cross ADR-0032 (2026-12-23): el título de un lado es «Artista - Título» del otro («Adele - Skyfall» de YouTube
///   vs «Skyfall» + artist «Adele» del catálogo). Antes el matcher fallaba y la playlist de 304 vídeos daba
///   «todas nuevas» aunque ~190 ya estuvieran. Si cruzó por aquí, el artista ya está incrustado en el título cruzado,
///   así que basta con que la duración (si se conoce en ambos) encaje; sin duración, confía en el cross.
bool isSameLibraryTrack(DuplicateCandidate a, DuplicateCandidate b) {
  // Dedup «duro» por videoId YT: si ambos lo tienen y coinciden, es LA MISMA — se salta la regla tolerante.
  if (a.youtubeId.isNotEmpty && a.youtubeId == b.youtubeId) return true;
  final keyA = libraryTitleKey(a.title);
  final keyB = libraryTitleKey(b.title);
  if (keyA.isEmpty) return false;
  final bool sameTitle = keyA == keyB;
  final String keyBExp = b.artist.isNotEmpty ? libraryTitleKey('${b.artist} ${b.title}') : '';
  final String keyAExp = a.artist.isNotEmpty ? libraryTitleKey('${a.artist} ${a.title}') : '';
  final bool crossA = keyBExp.isNotEmpty && keyA == keyBExp;
  final bool crossB = keyAExp.isNotEmpty && keyB == keyAExp;
  final da = _duration(a.durationS);
  final db = _duration(b.durationS);
  final bool? durationOk = da != null && db != null ? (da - db).abs() <= kLibraryMatchToleranceS : null;
  final bool? durationOkLax = da != null && db != null ? (da - db).abs() <= kLibraryMatchToleranceLaxS : null;

  if (sameTitle || crossA || crossB) {
    if (!sameTitle && (crossA || crossB)) return durationOkLax ?? true;
    final ta = _artistTokens(a.artist);
    final tb = _artistTokens(b.artist);
    if (ta.isNotEmpty && tb.isNotEmpty) {
      if (_sameArtistSet(ta, tb)) return true;
      if (!(_isSubset(ta, tb) || _isSubset(tb, ta))) return false;
      return durationOk ?? true;
    }
    return durationOk ?? true;
  }

  // Antes del fuzzy: descartar por asimetría de tags de versión (live/remix/acoustic/…).
  final vtA = _versionTagsIn(a.title);
  final vtB = _versionTagsIn(b.title);
  if (vtA.length != vtB.length) return false;
  for (final t in vtA) { if (!vtB.contains(t)) return false; }

  // Segunda puerta: matching FUZZY por tokens de contenido (2026-12-24). EXIGIMOS ≥2 tokens de TÍTULO
  // compartidos (no basta solo el nombre del artista en el título) y ≥1 token de ARTISTA compartido para
  // no cruzar canciones distintas del mismo artista. Quitamos del título los tokens que coincidan con el
  // artista para que «Eladio Carrión - Mbappe» y «Eladio Carrión - Si La Calle Llama» NO cuenten
  // {eladio, carrion} en titleShared.
  final titleARaw = _contentTokens(a.title);
  final titleBRaw = _contentTokens(b.title);
  final artistA = _contentTokens(a.artist);
  final artistB = _contentTokens(b.artist);
  final artistTokensAll = <String>{...artistA, ...artistB};
  bool _isArtistToken(String t) {
    if (artistTokensAll.contains(t)) return true;
    if (t.length < 4) return false;
    for (final a in artistTokensAll) {
      if (a.length >= 4 && (a.contains(t) || t.contains(a))) return true;
    }
    return false;
  }
  final titleA = titleARaw.where((t) => !_isArtistToken(t)).toSet();
  final titleB = titleBRaw.where((t) => !_isArtistToken(t)).toSet();
  var titleShared = 0;
  for (final t in titleA) { if (titleB.contains(t)) titleShared += 1; }
  bool _substringMatch(String x, String y) {
    if (x == y) return true;
    if (x.length < 4 || y.length < 4) return false;
    return x.contains(y) || y.contains(x);
  }
  var artistShared = 0;
  for (final t in artistA) {
    for (final u in artistB) { if (_substringMatch(t, u)) { artistShared += 1; break; } }
    if (artistShared > 0) break;
  }
  // Fallback: artista del catálogo mencionado como token en el título crudo del otro lado.
  if (artistShared == 0) {
    bool mentions(Set<String> titleTokens, Set<String> artistTokens) {
      for (final t in artistTokens) {
        for (final w in titleTokens) { if (_substringMatch(t, w)) return true; }
      }
      return false;
    }
    if (mentions(titleARaw, artistB) || mentions(titleBRaw, artistA)) artistShared = 1;
  }
  if (titleShared < 2 || artistShared < 1) return false;
  final bagA = <String>{...titleA, ...artistA};
  final bagB = <String>{...titleB, ...artistB};
  if (!_fuzzySubsetMatch(bagA, bagB)) return false;
  if (durationOkLax == false) return false;
  return true;
}
