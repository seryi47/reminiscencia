# ADR-0062: una carta para una sola persona

**Fecha:** 2026-12-29
**Estado:** Aceptado. La web ya la tiene; la APK, desde la 1.4.87; el buzón de Inicio, desde la 1.4.88, y su número, desde la 1.4.89.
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
- **O para todos los teléfonos con la app, hasta un día** (`everyoneUntil`, a un mes como mucho). Entonces no se gasta: cada teléfono
  abre la suya. A cambio la puede leer cualquiera que tenga la app, así que lleva fecha de fin para que no se quede puesta por olvido.
  El índice guarda a qué horas se ha abierto (`openings`), sin decir en qué teléfono. La web no la enseña sin su enlace.
- **En la app sale sola una vez, y antes que nada.** Si además hay una versión nueva, no se ofrece ese día: se ofrece al volver a la app.
  Hasta la 1.4.88 el aviso de la versión iba primero. Si se cierra sin abrir la carta, vuelve a salir la próxima vez. Una vez abierta se
  queda guardada en el teléfono.
- **Y se queda en un buzón pequeño, en la cabecera de Inicio** (`MiniMailbox`), para leerla con calma si se cerró deprisa. Mientras quede
  alguna por leer lleva un globo rojo con cuántas son, el sobre asoma y el buzón da saltos. Una carta deja de contar cuando se ha llegado
  al final y ha dado tiempo a leerla (diez palabras por segundo): cerrada a la mitad, o bajando de un tirón, sigue pendiente. Se abre
  siempre igual que la primera vez, con su escena y su sonido, sin pedírsela al servidor. Sin cartas no hay buzón. En «Tu biblioteca»
  están todas, y ahí se va directamente al papel.
- **Las versiones anteriores a la 1.4.87 no saben de cartas:** hay que actualizarlas. Lo único que enseñan del servidor es el número de la
  versión nueva («Versión … disponible»), y lo leen quedándose con las cifras. Por eso, detrás del número, `latest-<arquitectura>.json`
  puede llevar una frase («1.4.89, que trae una carta para ti 💌, ya está»), que se pone a mano en R2 y desaparece con la siguiente
  versión que publique la CI. Con más cifras o puntos en la frase, el número se leería mal.
- **Se puede avisar con una notificación** (`POST /api/push/aviso`, con `X-Auth`). La enseña Android con la app cerrada, también en las
  versiones que no saben de cartas, y al tocarla se abre la app. FCM no guarda aquí los teléfonos uno a uno, así que va a todos los que
  tienen la app (`to: 'all'`) o a uno del que se sepa el token, para probarla antes. Quien escribe la carta ve el texto antes de que salga.
  La imagen es `frontend/web/carta/aviso.jpg`.
- **Otra carta no necesita otra versión de la app.** Se guarda con `PUT /api/sobre` y se quita con `DELETE /api/sobre?id=…`, con
  `X-Auth`; `GET /api/sobre` con `X-Auth` dice si ya la han abierto. No tiene pantalla: los campos están en la cabecera de
  `letters.js`.

## Lo que se descartó

- **Una pregunta para abrirla**, que solo supiera contestar esa persona. Se hizo y se quitó el mismo día, a petición del usuario:
  la carta se abre tocándola.
- **Un álbum del catálogo:** lo verían todos, y el orden de un álbum (`track`) va en la canción, así que cambiaría el de su álbum.
- **El texto dentro de la APK:** es pública y haría falta una versión por carta.
- **Contarla como leída nada más abrirla.** Así era en la 1.4.88: a quien la cerraba enseguida, el buzón ya no le decía nada.
- **Usuarios o cuentas:** ADR-0015 los retiró.

## Pruebas

`tests/worker-e2e/sobres.test.mjs` (el Worker de verdad), `tests/web-unit/fcm.test.mjs` (la notificación), «Una carta para una sola persona» en `tests/web-e2e/funcional.e2e.mjs`
(Chrome, con el código del servidor y accesibilidad), `mobile/test/letters_test.dart` con `mobile/test/letter_page_test.dart` y, en un
Android de verdad, la última de `mobile/integration_test/subida_test.dart`.
