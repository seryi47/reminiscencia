# ADR-0059: el audio, antes que la canción

**Fecha:** 2026-12-28
**Estado:** Aceptado
**Sustituye a:** ADR-0057 (mover el audio después de publicar) y a la parte de ADR-0058 que publicaba la fila antes que el
audio. El reconciliador de ADR-0058 sigue, con la regla nueva.
**Relacionados:** ADR-0052 (catálogo en R2), ADR-0036 (errores del reproductor), ADR-0033 (descargas sin conexión)

## El problema

Al descargar una canción desde la APK, se ponía a sonar y salía «Error de reproducción: «…» no está guardada y no hay
conexión». Se dio por arreglado varias veces y volvió, también con la 1.4.84. El 2026-12-27, con el registro del móvil y el
del servidor delante, se encontraron cuatro causas. Ninguna de las correcciones anteriores tocaba la primera.

1. **El servidor publicaba canciones que no tenían audio.** `POST /api/buzon/publish` escribía la fila en el catálogo y
   *después* buscaba el fichero en el bucket privado para copiarlo a `audio/<id>.opus`. Si no lo encontraba, respondía 200
   igualmente y lo dejaba para el reconciliador, que pasa cada 5 minutos: 98 y 218 segundos de 404 medidos en producción. Y
   con la APK no lo encontraba **nunca**: `shared_upload.dart` mandaba como `upload_id` el identificador que se inventa la
   app, no el que da el servidor al firmar la subida.
2. **La app borraba la parte descargada de la canción que estaba sonando.** Al empezar cada tanda de descargas,
   `LibraryStore` limpiaba los `.part` huérfanos, y entre ellos el del reproductor (`<id>.opus.part`).
3. **El mensaje mentía.** Cualquier fallo de audio decía «no hay conexión», también con red.
4. **La fila «Publicándose…» no se iba.** Desde ADR-0052 el servidor ponía a cada canción un id al azar, pero la web y la
   APK esperaban `S` + los 16 primeros hexadecimales del sha256 (lo que dice `docs/datos/DATABASE.md` y hacía el backend),
   así que ningún cliente reconocía su propia canción. Además, en la web, si la publicación fallaba se mandaba un evento que
   no existe y la fila se quedaba igual.

## La decisión

### Regla

**Una canción no aparece pública en el catálogo si `audio/<id>.opus` no está ya en el bucket público.** La comprueba
`commitCatalog` (`worker/src/catalog-commit.js`), que es el único sitio donde se escribe el catálogo: publicar, editar y el
reconciliador pasan por él. Volver a una versión anterior (`rollback`) deja ocultas las canciones que hoy no tengan audio.

### Publicar (`POST /api/buzon/publish`)

1. Plan sobre el catálogo actual: qué entra, con qué id y qué está repetido.
2. Copia del audio a `audio/<id>.opus`. R2 comprueba la suma al escribir (opción `sha256` de `put`): si no es la que dice el
   cliente, no se escribe nada. El fichero se busca por la clave (`r2_key`), por la subida (`upload_id`) y, si no, entre las
   subidas del mismo tamaño, por su suma. Lo último hace que funcionen las APK ≤1.4.84 sin actualizarse.
3. Escritura del catálogo, con el candado puesto y la regla comprobada.
4. Limpieza del bucket privado, ya respondida la petición.

| Respuesta | Significa | Qué hace el cliente |
| --- | --- | --- |
| 200 | La canción está **y suena**. `songs[i]` = `{ id, title, artist, status }` | Reconoce su canción por el id |
| 409 `duplicate` | Ya estaba: `existing` = `{ id, title, artist }` | La da por puesta, con ese id |
| 424 `audio_missing` | El fichero no ha llegado, o llegó estropeado. El catálogo no se ha tocado | Vuelve a subirlo |
| 412, 423, 503 | Ocupado o fallo pasajero | Repite la misma petición |

Repetir es seguro: si la petición anterior llegó y solo se perdió la respuesta, el servidor contesta 200 con la misma canción
(`status: existing`, `event.already_there`). La ventana es de 15 minutos; después, una subida igual es un duplicado (409).

### Identificadores

El id vuelve a salir del contenido: `S` + 16 primeros hexadecimales del sha256 del fichero subido. Las canciones que ya
tenían un id al azar lo conservan. Si el id está ocupado (una canción que se recortó después y conserva el suyo), uno al azar:
por eso manda siempre el que devuelve el servidor.

### Reconciliador

Misma regla y mismo código que publicar. Cambia además: deja 10 minutos al cliente antes de publicar por su cuenta con el
nombre del fichero (el cliente sabe el título, el artista y el álbum); si aun así se adelanta, los datos del cliente
sustituyen a los suyos durante 24 h; pone la duración, el artista y el álbum que consten en el fichero y el manifiesto; no
publica subidas por trozos a medias; y una repetida rechazada se marca (`duplicada.json`) en vez de reintentarse cada 5
minutos. Lo que no tiene arreglo ya no ocupa sitio en el tope de 10 por pasada.

### Lo que se retira

`/api/admin/rescate/{preparar,finalizar}` y los scripts `rescatar_subidas_atascadas*.py` (ponían audio sin comprobar que
fuera el de la canción; lo hace el reconciliador) y `/api/admin/rescate/descartar-basura` (borraba toda subida de menos de
5 MB sin manifiesto, que es como llegan hoy casi todas).

### Web y APK

- **Web:** al responder el servidor, la fila pasa a «Publicada» en el momento, por el id. Si falla, pasa a «Error» con
  «Reintentar».
- **APK (1.4.85):** manda el `upload_id` y la clave de verdad; la copia que ya tiene en el teléfono se queda como descarga de
  la canción publicada, así que no hay nada que volver a bajar; si el servidor pide el fichero otra vez (424), lo reenvía
  sola; la limpieza de restos no toca lo que se está usando; y el reproductor reintenta y dice lo que pasa de verdad.

## Cómo se comprueba

- `tests/worker-e2e/publicar.test.mjs`: el Worker de verdad sobre workerd y R2 de Miniflare (`scripts/servidor_local.mjs`),
  sin tocar producción. Un vigilante lee el catálogo sin parar y pide el audio de cada canción nueva en cuanto la ve: con el
  código anterior encuentra 404; con este, ninguno.
- `tests/web-unit/publicar-con-audio.test.mjs`: lo mismo en cada escritura del catálogo, por todos los caminos.
- En producción, sin escribir nada: `GET /api/catalogo/auditoria` y `GET /api/admin/salud-subidas`.

## Lo que se descartó

- **Que el cliente compruebe con HEAD y reintente.** Tapa el síntoma en un cliente y deja el 404 para los demás.
- **Pasar el reconciliador a cada minuto.** Acorta el fallo, no lo quita.
- **Ocultar la canción hasta que tenga audio.** Son dos escrituras del catálogo y un estado intermedio más que se puede quedar
  a medias.

## Pendiente

- Las subidas marcadas como repetidas se quedan en el bucket privado: no se borra nada que no esté publicado. Se ven en
  `salud-subidas` (`entries_rejected`).
- 504 canciones de antes de ADR-0052 no tienen `sha256` en el catálogo. No se les ha añadido: su id sale del fichero original,
  no del Opus que se sirve.
