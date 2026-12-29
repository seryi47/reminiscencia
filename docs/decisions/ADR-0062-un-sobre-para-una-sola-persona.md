# ADR-0062: un sobre para una sola persona

**Fecha:** 2026-12-29
**Estado:** Aceptado. La web ya lo tiene; la APK, desde la 1.4.87.
**Relacionados:** ADR-0015 (sin usuarios), ADR-0024 (bucket privado), ADR-0052 (el Worker, único escritor)

## Para qué

Dejarle a alguien una carta dentro de la aplicación: al abrirla encuentra un sobre cerrado con su nombre, lo abre, lee la carta
con una canción de fondo y al final tiene una lista de canciones elegidas para esa persona. La aplicación no tiene usuarios, y el
repositorio, el catálogo y la APK son públicos.

## La decisión

- **De la carta no hay nada en el repositorio, en el catálogo ni en la APK.** Aquí solo está el sobre. El texto, la foto, la
  pregunta y las respuestas están en el bucket privado (`sobres/`), y `worker/src/letters.js` es lo único que los lee.
- **Se abre con una respuesta** que solo conoce esa persona. Sin ella el servidor enseña lo de fuera (para quién es, de quién y la
  pregunta), nunca el contenido. No distingue tildes, mayúsculas, signos ni letras repetidas, y si la respuesta no es, contesta con
  la pista.
- **Cómo sabe para quién es.** En la web, por un enlace secreto (`#/sobre/<enlace>`). En la app, por el modelo del teléfono
  (`X-Modelo`), que solo se usa para contestar y no se guarda. El modelo lo puede decir cualquiera, así que tras 30 respuestas
  malas ese camino se cierra y ya solo vale el enlace.
- **Las canciones van en una lista de su teléfono o de su navegador**, con la foto de portada. Es suya: la puede cambiar o borrar,
  y nadie más la ve.
- **En la app sale sola una vez.** Al abrirla, después del aviso de versión nueva; si se cierra sin abrir, vuelve a salir la próxima
  vez. Una vez leída se queda guardada en el teléfono y se puede releer desde «Tu biblioteca».
- **Otra carta no necesita otra versión de la app.** Se guarda con `PUT /api/sobre` y se quita con `DELETE /api/sobre?id=…`, con
  `X-Auth`. No tiene pantalla: los campos están en la cabecera de `letters.js`.
- **La letra manuscrita es Caveat** (SIL OFL 1.1). En la web solo la descarga quien abre un sobre.

## Lo que se descartó

- **Un álbum del catálogo:** lo verían todos, y el orden de un álbum (`track`) va en la canción, así que cambiaría el de su álbum.
- **El texto dentro de la APK:** es pública y haría falta una versión por carta.
- **Usuarios o cuentas:** ADR-0015 los retiró, y aquí basta con saber una respuesta.

## Pruebas

`tests/worker-e2e/sobres.test.mjs` (el Worker de verdad), «Un sobre para una sola persona» en `tests/web-e2e/funcional.e2e.mjs`
(Chrome, con el código del servidor y accesibilidad) y `mobile/test/letters_test.dart` con `mobile/test/letter_page_test.dart`.
