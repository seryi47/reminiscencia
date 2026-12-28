# ADR-0057: Move privado→público en el buzón por `upload_id` explícito

**Fecha:** 2026-12-25 (tarde)
**Estado:** Sustituido por [ADR-0059](ADR-0059-el-audio-antes-que-la-cancion.md) (2026-12-28): mover el audio DESPUÉS de publicar dejaba
canciones sin audio. Se conserva como registro; nada de este código sigue en el Worker.
**Commits:** `189c5ab` (filtro por size) + `625c569` (uploadId explícito end-to-end) + `d81b47f` (fix body-clone + r2_key GET directo — el fix REAL)
**Relacionados:** [[ADR-0052]] (catálogo en R2), [[ADR-0017]] (buzón)

## Contexto

Desde ADR-0052 el audio sube en dos pasos:

1. **PUT al bucket privado**: `/api/subir` (chunked, legacy) o `/api/upload/presign` + PUT directo a R2
   (presigned). El audio queda en `entrada/<upload_id>/<filename>`.
2. **Publish al catálogo**: `POST /api/buzon/publish` con los metadatos. El Worker crea el song con
   `audio = "audio/<song_id>.opus"`.

Entre ambos pasos **faltaba el move** del privado al público. Hasta el 2026-12-24 nadie lo hacía: las
canciones aparecían en el catálogo pero el audio devolvía 404 al reproducirlo.

El commit `d6a1587` (2026-12-24) introdujo `matchAndMoveOrphanedUploads`: tras cada publish,
escaneaba todo el bucket privado, calculaba sha256 de cada huérfana y la movía si coincidía con
alguna canción recién publicada. Funcionaba cuando había 1-5 huérfanas.

El 2026-12-25 por la mañana, con **40 huérfanas acumuladas (~100 MB)**, las 8 canciones subidas desde
la APK quedaron publicadas pero con `/audio/<id>.opus` → 404. Al investigar con `wrangler tail`
observamos `cpuTime=40ms` y **cero logs** del bloque de move: el código estaba desplegado pero NO SE
EJECUTABA.

**Causa raíz real** (descubierta tarde con `wrangler tail`): el bloque post-publish hacía
`request.clone().json()` **DESPUÉS** de que `withLockedWrite` había consumido el stream con
`parseJsonBody`. En `fetch` de Workers, `.clone()` posterior a consumir el body devuelve `null`;
el `catch` silencioso lo convertía en `songsIn = []`, y por tanto `explicit=[]` y `bySha={}` — nada
que mover. Los fixes anteriores (`d6a1587`, `189c5ab`) operaban correctamente sobre el array vacío
y no hacían nada.

## Decisión

Dos caminos coexistentes, elegidos por canción:

### 1. Explícito (clientes modernos) — `moveExplicitUploads`

La APK y la web mandan `upload_id` en cada canción del payload. El Worker va **directo** a
`entrada/<upload_id>/`, encuentra el fichero, verifica sha256 y mueve. Coste por canción:

- 1 `LIST` con prefix `entrada/<upload_id>/` (típicamente 1 objeto, como mucho 2-3)
- 1 `GET` del fichero
- 1 cálculo de sha256 (1-4 MB)
- 1 `HEAD` del público (idempotencia)
- 1 `PUT` al público
- 1-2 `DELETE` del privado

**O(1) por canción, independiente del nº de huérfanas en el bucket.** No lee ficheros de otras canciones.

### 2. Fallback (compat, barrido) — `matchAndMoveOrphanedUploads`

Para canciones sin `upload_id` (subidas antiguas en cola, clientes viejos que no se han actualizado,
publicaciones desde backend). Escanea `entrada/` con **filtro por size**: solo lee y hashea los
objetos cuyo `size` coincide con el `size_bytes` de alguna canción del batch. Antes del fix hacía
sha256 de **todas** las huérfanas.

Con el filtro de size, si el batch tiene 1 canción de 1.5 MB única, solo se lee 1 fichero del
privado (en el caso típico donde los tamaños son pocos y únicos).

### Seguridad

En ambos caminos se verifica `sha256` antes del `PUT` al público. Si no coincide, **NO** se mueve:
nunca se asocia un fichero incorrecto a un `song_id`, aunque el cliente mienta sobre `upload_id`.

En el explícito, si el sha mismatch, la huérfana queda en el privado para investigación. Nunca se
limpia sin comprobación.

### Idempotencia

Si `/audio/<song_id>.opus` ya existe en el público (p. ej. porque un rescate manual lo puso antes),
**no se sobrescribe**. Solo se limpia el privado.

## Propagación del `upload_id`

- **Worker presign** (`upload-presign.js`): ya devolvía `uploadId` en la respuesta de
  `/api/upload/presign`. Sin cambios.
- **APK** (`mobile/lib/presigned_upload.dart`): `PresignedUploadResult` ahora incluye `uploadId`
  (extraído del `r2Key`).
- **APK** (`mobile/lib/shared_upload.dart`): `_trySendPresigned` devuelve `String?` con el
  uploadId del Worker; `_sendFile` devuelve `storageUploadId` (el del presigned o, si cae al
  chunked, el UUID v7 del cliente que viaja en `X-Subida-Id`).
- **APK** (`mobile/lib/upload_tracker.dart`): mete `upload_id` en el payload de
  `/api/buzon/publish` cuando está disponible.
- **Web** (`frontend/web/js/cuidador/subida-estado.js`): extrae `storageUploadId` del `r2Key`
  cuando el flujo fue presigned, o del `entry.uploadId` cuando fue chunked.
- **Web** (`frontend/web/js/app.js`): mete `upload_id` en el payload.

## Alternativas descartadas

- **Guardar sha256 como metadata de R2 al subir**: evitaría recalcularlo en el move, pero la
  metadata de R2 no se puede escribir en el PUT presignado desde el cliente sin firmarla también.
  Añade complejidad para poco beneficio: con `upload_id` explícito, el sha256 solo se calcula
  una vez (al confirmar) y basta.
- **Mover en `/api/upload/complete`**: implicaría hablar con el catálogo desde ahí para saber el
  `song_id`, pero `complete` corre antes de `buzonPublish`. Romper el orden es más riesgo que
  beneficio.
- **Hash incremental server-side**: Workers R2 no tiene streaming hash API barata; una canción
  entera entra en memoria del Worker igualmente.

## Pruebas

`tests/web-unit/matchAndMoveOrphans.test.mjs` (6 casos):

1. **Explícito con 40 huérfanas acumuladas**: publica 1 canción, verifica 1 LIST + 1 GET + 1 HEAD
   + 1 PUT. Las otras 39 huérfanas quedan intactas.
2. **Fallback con size-filter**: publica 1, verifica 1 GET en el bucket con 40 huérfanas.
3. **Fallback con colisiones de size**: 3 huérfanas del mismo tamaño pero sha distinto; se hashea
   todas pero solo mueve la correcta.
4. **Explícito con sha mismatch**: NO mueve, deja la huérfana.
5. **Explícito con upload_id inexistente**: no revienta, pasa al siguiente.
6. **Explícito idempotente**: no sobrescribe si el audio ya existe.

Si alguien vuelve a introducir un escaneo completo, el test falla con `"esperaba 1 GET, obtuvo 40"`.

## Incidente que motivó el ADR

8 canciones subidas desde la APK la mañana del 25-dic (SUDORES FRÍOS, Dembow, Traductor, Ride,
Skyfall, Problems, Rumors, Pronto Llegará): todas publicadas al catálogo, todas con
`/audio/<id>.opus` → 404. Rescatadas manualmente con `/api/admin/rescate/{preparar,finalizar}`.

Adicionalmente **Los Del Espacio** y **No Pasarán** llevaban rotas desde antes y también se
rescataron. Las 10 están ahora en el público respondiendo 200.
