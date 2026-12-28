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

Quedan 711 a la vista y 4 ocultas.

## Consecuencias

- Al ocultar una canción, la web y la APK la quitan también de «Me gusta» y de las listas, y mostrarla otra vez no la devuelve a
  ellas. Pasar esas referencias a la copia que se queda (el `aliases` que apunta ADR-0056) sigue pendiente.
- Una copia con `duplicate_of` no se recupera subiéndola otra vez: hace falta `publish_song`, que además olvida de cuál lo era.
- Las copias estáticas de `frontend/web/data/` salen de `/api/catalogo/latest`, así que tampoco las llevan.
  `scripts/smoke_produccion.mjs` lo comprueba.

## Lo que se descartó

- **Filtrar en la web y en la APK.** Las aplicaciones ya instaladas las seguirían enseñando, y habría que repetir la regla en
  cada cliente.
- **Borrar las filas ocultas.** No se podría deshacer.

## Cómo se comprueba

`tests/web-unit/canciones-ocultas.test.mjs` y, sobre el motor real, `tests/worker-e2e/publicar.test.mjs`: ocultar, volver a
mostrar, y subir otra vez una oculta. Que una copia oculta no vuelva, en `tests/web-unit/publicar-con-audio.test.mjs`: por el
mismo fichero, por el nombre y por la huella.
