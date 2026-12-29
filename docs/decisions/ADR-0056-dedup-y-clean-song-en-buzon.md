# ADR-0056 · Dedup del catálogo y clean_song en el buzón del Worker

Fecha: 2026-12-25
Estado: aceptado

> **Corrección (2026-12-28, [ADR-0061](ADR-0061-una-cancion-oculta-no-sale-del-servidor.md)).** Despublicar no quitaba nada de la vista: el Worker seguía sirviendo las filas con `public: false`. Desde ADR-0061 no las sirve. De las copias retiradas aquí, 17 volvieron a ser públicas.

> **Ampliación (2026-12-29).** La regla no hacía nada si el artista ya venía, y de YouTube viene casi siempre (el nombre del canal): 110 canciones entraron como «KAROL G, Judeline, rusowsky - BbY WOW» de «KAROL G». Se han corregido, y ahora `cleanIncomingSong` quita del título lo que repite al artista, le pasa las colaboraciones («ft. SZA») y, si quien viene es un canal que no está en la biblioteca y el título empieza por un artista que sí, pone a ese (`knownArtists`). De las 110, 83 habrían entrado bien solas; las 668 que hay no cambian. Lo que no nombra a nadie conocido no se toca. Casos en `tests/web-unit/clean-incoming-song.test.mjs`.

## Contexto

A) **Duplicados en la biblioteca.** Una auditoría manual sobre v2540 encontró 21 grupos de canciones con la misma firma (título+artista normalizados) y 47 registros implicados. 10 grupos eran copias defectuosas (una completa + una truncada por >=20 s, p. ej. «Mr. Fear» SIAMÉS 247 s vs 200 s, «Cantando Bajo la Vida» SFDK 239 s vs 157 s), 10 eran la misma grabación con metadatos ligeramente distintos (misma duración ±3 s), y 1 era un título con "Remix" que la regex de limpieza previa colapsaba incorrectamente sobre el original.

Además, varias de las «truncadas» detectadas en la auditoría de duración del 2026-12-24 (78 candidatas) eran en realidad copias defectuosas de canciones ya completas y correctamente incorporadas — no canciones «huérfanas» a rescatar.

B) **Import YT guarda title+artist crudos.** Desde ADR-0052 el publish lo hace el Worker (`addBuzonSongs`), y el workflow `buzon.yml` retirado era quien aplicaba `backend/sonidos/titulos.py:clean_song` (regla ADR-0032). Sin esa limpieza, los vídeos de YouTube donde yt-dlp no expone un `artist` estructurado (la mayoría de subidas de usuario) entraban con el título entero del vídeo en `title` y el artista como `Desconocido`.

Reproducción con `https://youtu.be/eBSQug_xtwc`:
- `yt-dlp --flat-playlist --print "%(id)s\t%(title)s"` → `eBSQug_xtwc\tLos Del Espacio - LIT killah, Duki, Emilia, Tiago PZK, FMK, Rusherking, Maria Becerra, Big One` (sin artist).
- `/api/youtube/playlist` del Worker devolvía `{items: [{url, title}]}` sin `channel`.
- El buzón lo guardaba con `artist: "Desconocido"` y `title` enorme.

## Decisión

**Dedup manual del catálogo actual** (fase única, v2541 → v2563):
- Detector en `scratchpad/dedup_detect.py` que normaliza título/artista, agrupa por firma y clasifica en 4 cubos: `exact_sha`, `bad_vs_good`, `metadata_dup`, `legitimate_versions`. Keeper decidido por mayor duración, ausencia de clipping (true_peak ≤ 0.5 dBFS), presencia de `gain_db` y antigüedad.
- Per-song se decide `unpublish` (hash igual al keeper, duración ≤ keeper − 20 s, o duración ≈ keeper ±3 s) vs `review` (diferencia moderada 3-20 s, posible edición legítima).
- Se despublicaron 22 copias defectuosas (`unpublish_song`), no se borró nada; reversible.

**Guardias permanentes en `addBuzonSongs` (worker/src/catalog-actions.js)**:
1. **`cleanIncomingSong`** nuevo en `frontend/web/server/clean-incoming-song.js`: port mínimo de `clean_song`. Tres pasos: (a) quita grupo final entre paréntesis si todo su contenido son TAG_WORDS, (b) parte por el PRIMER « - » cuando artist está vacío/«Desconocido», usando `channel` (si llega) o la cuenta de separadores de crédito (comas, &, feat, x) para decidir qué lado es el artista, (c) si artist sigue vacío, lo rellena con `channel`. Nunca pisa un artist real; nunca deja el título vacío.
2. **Anti-duplicados por título+artista**: antes de crear una canción nueva, se busca con `isPossibleDuplicate` (regla común ADR-0026) cualquier canción pública ya existente con la misma firma. Si existe, se rechaza con 409 e información de la existente (id, título, artista); si existe despublicada, se republica (igual que el camino sha256 + fingerprint).

**Proxy YouTube**:
- `youtube-playlist.js:runYtdlp` imprime ahora `%(id)s\t%(title)s\t%(channel)s`.
- `extractPlaylist` admite tanto el formato nuevo como el antiguo (tolerante).
- `readVideoMeta` nuevo (sustituye `readVideoTitle`) lee título y `channel` por oEmbed → HTML → yt-dlp con tres fuentes complementarias.
- `handlePlaylist` devuelve `channel` en cada item cuando está disponible.
- `homeostasia.js` y `app.js` propagan `channel` hasta el payload de publish. El Worker lo usa como pista al limpiar.

## Consecuencias

### Positivas

- 22 canciones defectuosas retiradas; las listas/favoritos de los clientes que las referenciaban siguen funcionando hoy (los IDs no se han borrado), y la keeper buena de cada grupo aparece en búsquedas y reproduce bien.
- «Los del Espacio» y, en general, todo vídeo YouTube con título `Artista - Canción` o `Canción - Artista1, Artista2, ...` entra ya con title/artist correctos sin intervención del usuario.
- La misma grabación re-subida con otro sha256 (o sin huella en D1) se detecta por título+artista normalizados y evita duplicados nuevos.

### Negativas / compromisos

- Las referencias cliente-side (listas y favoritos en IndexedDB/SharedPreferences) a canciones despublicadas quedan apuntando a un ID que el catálogo ya no devuelve como pública. Mitigación actual: la APK/web ignoran IDs desconocidos sin romperse. Mitigación futura (no incluida aquí): añadir campo `aliases: {old_id: keeper_id}` al catálogo y redirigir al cargar listas.
- El anti-dup por título+artista corre contra todas las canciones públicas de cada entrada (O(N·M) con M ≈ 750). CPU por batch ~1 s en el peor caso (Spotify transfer 300 pistas). Dentro del presupuesto del plan Paid; si crece la biblioteca, convendrá precomputar normalizaciones en un pase.
- El port de `clean_song` a JS es DELIBERADAMENTE MÍNIMO (~80 LOC) y no cubre todos los pasos del original Python (ADR-0032): sin number-of-track stripping, sin VEVO suffix, sin known-artists lookup. Lo que no pille aquí se queda tal cual en el catálogo hasta que el usuario lo edite.

## Rollback

Para revertir el dedup: `publish_song` sobre los 22 IDs en `scratchpad/dedup_apply.jsonl`.
Para revertir el clean_song: borrar las tres líneas en `catalog-actions.js` que llaman a `cleanIncomingSong` y volver a `trimmed(incoming?.title)` / `trimmed(incoming?.artist)`.
