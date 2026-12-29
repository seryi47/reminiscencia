# ADR-0062: una carta para una sola persona

**Fecha:** 2026-12-29
**Estado:** Aceptado. La web ya la tiene; la APK, desde la 1.4.87, y el buzón de Inicio, desde la 1.4.88.
**Relacionados:** ADR-0015 (sin usuarios), ADR-0024 (bucket privado), ADR-0052 (el Worker, único escritor)

## Para qué

Dejarle a alguien una carta dentro de la aplicación: al abrirla encuentra un buzón con correo, lo toca, el sobre se abre y lee la
carta. Puede llevar un regalo: una lista de canciones elegidas para esa persona. La aplicación no tiene usuarios, y el repositorio,
el catálogo y la APK son públicos.

## La decisión

- **De la carta no hay nada en el repositorio, en el catálogo ni en la APK.** Aquí solo está el buzón. El texto y la foto están en el
  bucket privado (`sobres/`), y `worker/src/letters.js` es lo único que los lee.
- **Cómo sabe para quién es.** En la web, por un enlace secreto (`#/sobre/<enlace>`), que se abre las veces que haga falta. En la app,
  por el modelo del teléfono (`X-Modelo`), que solo se usa para contestar y no se guarda. El modelo lo puede decir cualquiera, así
  que por ese camino la carta **se abre una sola vez**: queda una hora más por si se corta la conexión a mitad y después ya no sale
  para nadie. El teléfono se guarda la suya.
- **Se abre como las de Animal Crossing:** un pueblo junto al mar, un bocadillo que se escribe letra a letra, el sobre que sale volando
  del buzón y un papel con cenefa de hojas y flores. Los dibujos (`frontend/web/carta/*.svg`) y el sonido son propios; del juego no
  hay nada. `scripts/web/generar_carta.mjs` hace el sonido y pasa los dibujos a la app. La letra es Nunito (SIL OFL 1.1) y en la web
  solo la descarga quien abre una carta.
- **Las canciones van en una lista de su teléfono o de su navegador**, con la foto de portada si la hay. Es suya: la puede cambiar o
  borrar, y nadie más la ve.
- **En la app sale sola una vez.** Al abrirla, después del aviso de versión nueva; si se cierra sin abrir la carta, vuelve a salir la
  próxima vez. Una vez leída se queda guardada en el teléfono.
- **Y se queda en un buzón pequeño, en la cabecera de Inicio** (`MiniMailbox`), para leerla con calma si se cerró deprisa. Con una
  carta sin abrir, el sobre asoma y el buzón da saltos; ya leída, se abre igual que la primera vez, con su escena y su sonido, sin
  pedírsela al servidor. Sin cartas no hay buzón. En «Tu biblioteca» están todas, y ahí se va directamente al papel.
- **Otra carta no necesita otra versión de la app.** Se guarda con `PUT /api/sobre` y se quita con `DELETE /api/sobre?id=…`, con
  `X-Auth`; `GET /api/sobre` con `X-Auth` dice si ya la han abierto. No tiene pantalla: los campos están en la cabecera de
  `letters.js`.

## Lo que se descartó

- **Una pregunta para abrirla**, que solo supiera contestar esa persona. Se hizo y se quitó el mismo día, a petición del usuario:
  la carta se abre tocándola.
- **Un álbum del catálogo:** lo verían todos, y el orden de un álbum (`track`) va en la canción, así que cambiaría el de su álbum.
- **El texto dentro de la APK:** es pública y haría falta una versión por carta.
- **Usuarios o cuentas:** ADR-0015 los retiró.

## Pruebas

`tests/worker-e2e/sobres.test.mjs` (el Worker de verdad), «Una carta para una sola persona» en `tests/web-e2e/funcional.e2e.mjs`
(Chrome, con el código del servidor y accesibilidad), `mobile/test/letters_test.dart` con `mobile/test/letter_page_test.dart` y, en un
Android de verdad, la última de `mobile/integration_test/subida_test.dart`.
