// Decisiones puras de reproducción y sincronización. No dependen de plugins, así se prueban en Dart.

import 'song.dart';

/// Si una canción puede sonar sin red: local (su fichero está en este teléfono) o ya guardada.
bool playableOffline({required Song song, required bool cached}) =>
    song.local || cached;

/// Cola para una canción encontrada buscando: ella, las que la siguen en [songs] y, al llegar al final, las de antes. Así no se para
/// sola aunque sea de las últimas (las recién añadidas lo son), y cada una suena una vez. Igual en la web (`queueFrom`).
List<Song> queueFrom(List<Song> songs, Song song) {
  final at = songs.indexWhere((item) => item.id == song.id);
  return at < 0 ? [song] : [...songs.skip(at), ...songs.take(at)];
}

/// Índice de la siguiente canción que puede sonar después de [from], o null si no queda ninguna.
/// [playable] dice por posición si la canción puede sonar. [order] es el orden en que suena la cola cuando no es el de la
/// lista (aleatorio): «siguiente» es la que tocaría después, no la de debajo.
int? nextAvailableIndex(
  List<bool> playable,
  int from, {
  bool wrap = false,
  List<int>? order,
}) {
  final natural = order == null || !order.contains(from);
  final start = natural ? from : order.indexOf(from);
  int at(int step) => natural ? step : order[step];
  final length = natural ? playable.length : order.length;
  for (var step = start + 1; step < length; step += 1) {
    if (playable[at(step)]) return at(step);
  }
  // Con repetir-todo (wrap) también se mira desde el principio hasta [from], para no reportar «no quedan canciones»
  // cuando hay descargadas ANTES de la que falló.
  if (wrap) {
    for (var step = 0; step < start; step += 1) {
      if (playable[at(step)]) return at(step);
    }
  }
  return null;
}

/// Siguiente dirección desde la que reintentar una canción que se transmitía y ha fallado, antes de saltarla, o null
/// si no hay que reintentar (ADR-0031): la primera de [sources] (LibraryStore.audioUris: Worker, r2.dev y la web; sin
/// Worker, r2.dev y la web) que no está en [tried] (las ya probadas en esta cola). Solo las de la biblioteca que no
/// están en el teléfono (ni locales ni guardadas) y con audio en la web (las de YouTube no tienen).
Uri? nextFallbackUri({
  required Song song,
  required bool cached,
  required List<Uri> sources,
  required Set<Uri> tried,
}) {
  if (song.local || cached || song.audio.isEmpty) return null;
  for (final uri in sources) {
    if (!tried.contains(uri)) return uri;
  }
  return null;
}

/// Ids cuyo audio guardado puede borrarse: los que ya no están en el catálogo y no están sonando ni en la cola.
/// Las canciones del catálogo nunca se borran; las locales no entran aquí (viven en otra carpeta).
Set<String> prunableAudioIds({
  required Set<String> cached,
  required Set<String> catalog,
  required Set<String> inUse,
}) {
  return cached.difference(catalog).difference(inUse);
}

/// Si hay que sincronizar al volver a primer plano: solo si ha pasado [minAge] desde la última sincronización.
/// No hay temporizadores en segundo plano; esta comprobación es la única vía de sincronizar sin tocar nada.
bool shouldSyncOnResume({
  required DateTime? last,
  required DateTime now,
  Duration minAge = const Duration(minutes: 10),
}) {
  if (last == null) return true;
  return now.difference(last) >= minAge;
}
