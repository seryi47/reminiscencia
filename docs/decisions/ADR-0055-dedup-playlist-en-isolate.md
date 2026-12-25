# ADR-0055 — Dedup de playlist YouTube fuera del main isolate

Fecha: 2026-12-25.

## Contexto

Al importar una playlist de YouTube desde Homeostasia (APK), el cliente pide la lista al Worker (hasta 200 pistas devueltas por el proxy) y la cruza con el catálogo local usando `filterYoutubePlaylist(tracks, librarySongs)` en `mobile/lib/youtube_dedup.dart`. El filtro llama a `isSameLibraryTrack(probe, song)` (ADR-0046) para cada combinación `(track, song)` — es decir `O(tracks × library)` comparaciones fuzzy (normalización de título, tokens, duración, videoId).

Con el catálogo ya en 607 canciones y una playlist de 200, son **121.400 comparaciones** en el main isolate. Prueba manual en Samsung A26 con APK 1.4.74 reproduciendo la playlist `PLINZpJvQaDXA`: el hilo UI se bloquea 5+ segundos y Android dispara el diálogo del sistema «Reminiscencia no responde / Esperar / Cerrar». En logcat: `I/SurfaceFlinger: [Application Not Responding: es.orbitalabs.reminiscencia#…]`. Tras pulsar Esperar la operación termina y aparece el diálogo "Elige qué descargar" con el conteo correcto; el usuario podría pensar que la app está congelada y matarla.

El catálogo seguirá creciendo y las playlists de Spotify / YouTube suelen tener cientos de pistas. No es un caso borde.

## Decisión

Sacar el cross a un isolate aparte vía `compute()` de Flutter:

```dart
Future<YoutubeDedupResult> filterYoutubePlaylistAsync(
  List<YoutubeTrack> tracks,
  List<Song> librarySongs,
) => compute(_filterYoutubePlaylistIsolate, _FilterPlaylistArgs(tracks, librarySongs));
```

- `filterYoutubePlaylist` síncrona se conserva porque los tests (`homeostasia_dedup_test.dart`) no necesitan isolate.
- `mobile/lib/ui/homeostasia.dart` llama ahora a `await filterYoutubePlaylistAsync(...)`.
- El payload del isolate son listas de clases de datos planos (`YoutubeTrack`, `Song`, `DuplicateCandidate`), compatibles con la cola de `compute`.

## Consecuencias

- El main isolate solo se bloquea el tiempo de serializar las dos listas y arrancar el isolate (micros, no segundos).
- El coste real en el isolate se mantiene: ~121.400 comparaciones siguen ejecutándose, pero mientras tanto el usuario ve un spinner y la UI responde.
- Si en el futuro otra operación de escala similar aparece en Flutter (p.ej. matching batch de Spotify Transfer o un fuzzy_search sobre todo el catálogo), se aplica la misma regla: cualquier cross `O(N × M)` sobre datos del catálogo va a `compute()` o a un isolate dedicado.
- La variante síncrona sobrevive solo para tests; cualquier caller de producción debe usar la versión async.

## Validación

- `homeostasia_dedup_test.dart` 10/10 verde con la implementación compartida.
- `flutter analyze` No issues found.
- Prueba manual con APK 1.4.75 en Samsung A26 (misma playlist, mismo catálogo): el diálogo "Elige qué descargar" aparece sin que Android lance "No responde" y sin `Application Not Responding` en logcat.
