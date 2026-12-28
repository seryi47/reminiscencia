# ADR-0061: una canción oculta no sale del servidor

**Fecha:** 2026-12-28
**Estado:** Aceptado
**Corrige a:** ADR-0056 (daba por hecho que el catálogo ya no devolvía las canciones despublicadas)
**Relacionados:** ADR-0041 (eliminar = despublicar), ADR-0052 (catálogo en R2), ADR-0059 (el audio, antes que la canción)

## El problema

Despublicar una canción pone `public: false` en su fila. Desde ADR-0052 el Worker servía el catálogo tal cual, con esas filas
dentro, y ni la web ni la APK miran ese campo: dan una canción por retirada cuando deja de venir. Es decir, despublicar no
quitaba nada de la vista.

Se vio el 2026-12-28 al auditar la biblioteca: había 18 canciones ocultas y las 18 seguían saliendo en el móvil. Casi todas eran
las copias repetidas que se despublicaron el 25 de diciembre (ADR-0056). Por eso se seguían viendo dobles, y ese mismo día se
borró a mano desde el móvil la otra copia de casi todas. A 14 solo les quedaba la copia oculta: con el filtro puesto sin
mirarlo, habrían desaparecido.

## La decisión

- **El servidor no entrega las canciones ocultas.** Las quita `visibleCatalog` (`worker/src/catalog.js`) en
  `/api/catalogo/latest`, `/wait` y `/public.json`, en `/api/search` y en lo que `/api/catalogo/playlist-info` da por ya
  importado. Vale también para las aplicaciones ya instaladas.
- **Sin el campo `public`, la canción es pública.** Las antiguas no lo llevan. Es la misma regla con la que `commitCatalog`
  exige el audio.
- **Siguen en el catálogo guardado y en las copias de seguridad** (`/api/catalogo/snapshot/…`). Una canción vuelve con
  `publish_song`, o al subirla otra vez, salvo que sea copia de una que está a la vista.
- **Una copia se oculta diciendo de cuál es copia.** `unpublish_song` admite `duplicate_of`: el id de la que se queda, que
  tiene que ser otra y estar a la vista. Sin eso, importar otra vez la misma lista de YouTube enseñaba de nuevo todas las
  repetidas: el servidor reconocía el fichero, veía que estaba oculto y lo volvía a publicar al lado del bueno. Ahora contesta
  409 y dice cuál es la buena. Hace lo mismo, sin que nadie lo apunte, si otra canción a la vista tiene el mismo audio.
- **Ocultar no es hacer privada.** Su audio sigue en el bucket público y responde a quien tenga la dirección.

Los clientes ven el cambio con la siguiente versión del catálogo: con la que ya tienen, el servidor contesta 304.

### Qué se hizo con las 18

| Canciones | Qué se hizo |
| --- | --- |
| 14 cuya única copia era la oculta | Públicas otra vez, **antes** de poner el filtro |
| «Back To Black», «Cada Vez» y «Entre Poetas y Presos» | Pública otra vez la copia antigua, que tiene el título limpio y está en su álbum. Se oculta la importada el 24 de diciembre, con el mismo audio. El 25 se había elegido al revés |
| «Chills» (June) | Sigue oculta: es la misma grabación que «Chills» de Down With Webster |

Quedaron 711 a la vista y 4 ocultas.

### Las repetidas y las cortadas que quedaban

Ese mismo día se compararon las 711 por el sonido, todas contra todas. Salieron 44 copias de más y 19 canciones que acababan en
seco. Con el visto bueno del propietario:

| Caso | Qué se hizo |
| --- | --- |
| Repetidas | Se queda la ficha con el nombre limpio y su álbum, con el mejor audio de las dos. La otra se oculta con `duplicate_of` |
| Canción y videoclip (6) | Se queda la canción y se oculta el videoclip |
| Cortadas (19) | 17 se han vuelto a bajar enteras de la grabación oficial y una, «PAVOS REALES», lleva el audio de su copia, que sí lo estaba. «Satisfied» (Hamilton, en directo) sigue cortada: no se ha encontrado entera |
| «Underground» (Lindsey Stirling) | Sonaba otra canción, «Underground» de SIAMÉS, por una importación equivocada. Ahora lleva la suya |

Quedan 667 a la vista y 48 ocultas. Reglas que salieron de ahí:

- **Que suene mejor se mide, no se supone por los kbps.** Se compararon las dos copias con el audio original. La importada el 24
  de diciembre (87–115 kbps) ganaba en todas, pero en «Poblado» y «L-Gante» la de 70 kbps no mejoraba a la de 49, y esas no
  se tocaron.
- **Una canción solo se sustituye si es la misma grabación.** Se comprueba tramo a tramo por la huella, además del título, el
  artista, el canal oficial y la duración del disco. Así se vio que «Satisfied» y «Underground» no lo eran.
- **Antes de pisar un audio se guarda el anterior.** `replace_audio` escribe encima, y ocultar se deshace pero eso no.
- **El volumen va con el audio:** al cambiarlo hay que medir otra vez `gain_db` y `true_peak_db`.

### Que las ocultas no estorben

Las filas ocultas siguen en el catálogo del servidor, y tres sitios las contaban como si se vieran:

- **Ordenar un álbum.** `reorder_folder` pedía la lista exacta de sus canciones, y la app no conoce las ocultas: con una dentro
  contestaba 400. Les pasaba a «Buga» y a «Mix». Ahora solo cuentan las que están a la vista. Además, el Worker guardaba el
  orden en `track_index`, un campo que nadie lee, así que ordenar no hacía nada en ningún álbum desde el ADR-0052. Ahora lo
  guarda en `track`, el del ADR-0026.
- **Borrar la buena.** `delete_song` se lleva también sus copias ocultas (`copies` en el evento). Si se quedaran, al importar
  otra vez la canción volvería una de ellas, con su nombre y su audio de antes.
- **«Reconocer canción».** La base de huellas va por detrás del catálogo y tiene 7 de las ocultas. Si da con una,
  `/api/recognize` contesta con la que está a la vista (`keptSong`).

## Consecuencias

- Al ocultar una canción, la web y la APK la quitan también de «Me gusta» y de las listas, y mostrarla otra vez no la devuelve a
  ellas. Pasar esas referencias a la copia que se queda (el `aliases` que apunta ADR-0056) sigue pendiente.
- Una copia con `duplicate_of` no se recupera subiéndola otra vez: hace falta `publish_song`, que además olvida de cuál lo era.
- Las copias estáticas de `frontend/web/data/` salen de `/api/catalogo/latest`, así que tampoco las llevan.
  `scripts/smoke_produccion.mjs` lo comprueba.

## Lo que se descartó

- **Filtrar en la web y en la APK.** Las aplicaciones ya instaladas las seguirían enseñando, y habría que repetir la regla en
  cada cliente.
- **Borrar las filas ocultas.** No se podría deshacer, y las repetidas volverían. Se probó con el catálogo del 28 de diciembre,
  importando otra vez el vídeo de cada una de las 48: ocultas vuelve 1 (la que no es copia de ninguna) y borradas vuelven hasta
  39, porque la guardia por título no reconoce «ZOO - TOBOGAN (Llepolies, 2021)» como «Tobogan». Ocupan 120 MB.

## Cómo se comprueba

`tests/web-unit/canciones-ocultas.test.mjs` y, sobre el motor real, `tests/worker-e2e/publicar.test.mjs`: ocultar, volver a
mostrar, y subir otra vez una oculta. Que una copia oculta no vuelva, en `tests/web-unit/publicar-con-audio.test.mjs`: por el
mismo fichero, por el nombre y por la huella. Que no estorben, en los dos ficheros de `web-unit`.
