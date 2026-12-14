# ADR-0053 — Recortador de audio en el navegador

Fecha: 2026-12-14.

## Contexto

Hay canciones en la biblioteca con intros, outros o trozos del medio no deseados (anuncios, aplausos, dedicatorias). Hasta hoy la única manera de limpiarlos era re-subir la canción, con la pérdida de «Me gusta», listas, portada y gain de normalización asociados a su `id`. Queremos un botón «Recortar audio» que deje:

- Reemplazar el audio **en su sitio** (mismo `song.id`, misma `r2Key`, mismos favoritos y listas).
- Marcar **una o varias** regiones a borrar (principio, medio y final).
- No pedir una contraseña nueva: reusar el `X-Auth` que ya tiene la sesión principal (ADR-0052).

## Decisión

Un editor **100 % cliente** que:

1. Descarga el `.opus` original ya pintado en el reproductor.
2. Pinta la onda con **WaveSurfer.js v7** y su plugin `Regions` (CDN unpkg).
3. Deja marcar regiones rojas; calcula los segmentos a conservar como complementario.
4. Corta con **ffmpeg-wasm v0.12.15** usando `-c copy`: _lossless a nivel de página Ogg Opus_ (~20 ms de granularidad, imperceptible). Si hay varios segmentos, concatena con `-f concat -c copy`.
5. Sube el fichero resultante con `POST /api/song/<id>/replace_audio` al Worker, que:
   - Valida que es Ogg Opus (cabecera `OggS` + `OpusHead`).
   - Calcula `sha256`, `size_bytes` y `duration_s` (granule del último page a 48 kHz).
   - Sobreescribe `audio/S<id>.opus` en el bucket público de R2.
   - Dispara la acción nueva `replace_song_audio` sobre el catálogo (ADR-0052): actualiza `sha256`, `duration_s`, `size_bytes` y pone `audio` en `audio/S<id>.opus?v=<primeros 8 hex del sha256>`.

La query `?v=<hash8>` es el **cache-buster**: `/audio/` sirve con `Cache-Control: immutable`, así que el navegador no revalidaría nunca. El Worker ignora la query al mapear a R2 (`audioKeyOf(pathname)` usa solo el pathname), pero el navegador la trata como URL distinta y descarga la versión nueva.

### Seguridad

- `/api/song/<id>/replace_audio` **exige `X-Auth`** (misma política que el resto de escrituras del catálogo). La UI _no_ pide una contraseña nueva: usa la que ya guarda `localStorage['reminiscencia.auth']`. Quien no tenga provisionado `#auth=...` recibe un aviso y no puede recortar.
- El fichero se valida antes de llegar a R2: si no es Ogg Opus, se rechaza con 415 y R2 no se toca.
- Tope duro de 100 MB por fichero.
- Se apoya en el rate limit de `[[ratelimits]]` del Worker (900 peticiones/min por IP sobre `/api/*`, suficiente para frenar inundaciones sin estorbar).

### CSP

ffmpeg-wasm necesita `wasm-unsafe-eval` y crea blobs para el core y el worker interno; WaveSurfer no tiene exigencias extra pero comparte CDN. `_headers` añade:

- `script-src 'self' 'wasm-unsafe-eval' blob: https://unpkg.com`
- `worker-src 'self' blob:`
- `connect-src … https://unpkg.com`

La política de otros recursos (`media-src`, `img-src`, `object-src 'none'`, etc.) se mantiene igual que antes.

## Alternativas descartadas

1. **Server-side con ffmpeg en el Worker:** no hay binarios nativos en Workers y mandar `.opus` a `yttowav`/ffmpeg externos quema cupos. Cliente-side es gratis y escala por sí solo.
2. **Web Audio API + MediaRecorder:** fácil, pero el único codec exportable con cobertura amplia es `audio/webm;codecs=opus`, que cambia el contenedor y rompe la convención `S<id>.opus`. ffmpeg-wasm mantiene Ogg Opus 48 k mono.
3. **Reencode con `-c libopus`:** permite corte sample-exact, pero introduce una micropérdida y multiplica el tiempo de proceso. `-c copy` es imperceptible para el uso real (recortar aplausos, intros).
4. **Guardar el recorte como canción aparte:** el usuario pidió explícitamente reemplazar en el sitio para no perder las listas y «Me gusta» que ya apuntan a la canción.

## Riesgos y mitigaciones

- **El CDN unpkg se cae.** Mitigación: añadir a `frontend/web/vendor/` las dos librerías con `npm pack` si pasa. Hoy no se self-hostean para no inflar el bundle.
- **ffmpeg-wasm pesa ~10 MB.** Mitigación: carga perezosa (`import()` sólo al abrir el editor). Un usuario que nunca recorta no paga nada.
- **Clientes viejos con PWA cacheada ven el audio antiguo aunque el catálogo ya tenga `?v=`:** mitigación natural, el catálogo nuevo (via `/api/catalogo/latest`) ya devuelve la URL con query y el service worker trata la query como URL nueva.
- **Si tras subir el `.opus` a R2 el Worker falla al escribir el catálogo**, el fichero queda en R2 con `sha256` que no está en el catálogo. Mitigación: la respuesta del endpoint lo indica (`audio_uploaded: true`) y el próximo intento del usuario sobreescribe el fichero sin coste.

## Alcance

- `worker/src/catalog-actions.js`: acción `replace_song_audio`.
- `worker/src/replace-audio.js` (nuevo): endpoint.
- `worker/src/index.js`: router.
- `frontend/web/js/audio-editor.js` (nuevo): editor modal.
- `frontend/web/js/app.js`: `ctx.trimAudio`.
- `frontend/web/js/views/components.js`: ítem «Recortar audio» en el menú contextual.
- `frontend/web/_headers`: CSP.
- Pruebas: `tests/web-unit/replace-audio.test.mjs`.

## Fuera de alcance

- APK: no se toca. Cuando el catálogo se refresque, la APK bajará el audio con la nueva query (`sync detecta cambios por audio field`). Si la APK no detecta cambios por URL, la sincronización semanal ya sí los descargará por `updated_at`.
- Normalización de volumen (`gain_db`): se mantiene el valor original. Un recorte no cambia el LUFS medio de forma apreciable; si cambia mucho, el ADR-0046 ya tiene su cron de backfill.
