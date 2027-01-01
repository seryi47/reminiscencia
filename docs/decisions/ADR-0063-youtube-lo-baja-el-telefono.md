# ADR-0063: las canciones de YouTube las baja el propio teléfono

**Fecha:** 2027-01-01
**Estado:** Aceptado
**Cambia a:** ADR-0021 (cómo suena «Escuchar» en la APK) y ADR-0054 (quién convierte, en la APK)
**Relacionados:** ADR-0039 (descarga que se reanuda sola), ADR-0046 (canciones cortadas), ADR-0062

## El problema

Todo lo que la APK sacaba de YouTube dependía de que hubiera un ordenador encendido. El 1 de enero, con el Mac dormido, no se
podía escuchar, descargar ni importar nada. Eran tres cosas a la vez:

1. **El servidor no usaba la reserva.** El Mac dormido contesta 530 y el Worker lo daba por «vídeo rechazado». Corregido ese
   mismo día (ADR-0054).
2. **La reserva no basta.** A un servidor, YouTube le pide que demuestre que no es un bot. El de Render consigue 1 de cada 8 vídeos.
3. **El audio directo de la app tampoco.** La librería que lo pedía (`youtube_explode_dart`) se presentaba como reproductores que
   YouTube ya casi no atiende.

Otro servidor habría tenido el mismo problema que Render: desde Cloudflare se probaron 36 visitantes anónimos distintos y YouTube
rechazó a los 36. A una conexión de casa, en cambio, sí le da el audio. Y esa la tiene el teléfono. Con los datos del
móvil no se ha medido todavía.

## La decisión

**En la APK, el audio lo baja el teléfono** (`mobile/lib/youtube_direct.dart`). «Escuchar», «Descargar», «Homeostasia» y «Transferir
música» son la misma descarga. El servidor (ADR-0054) queda para cuando YouTube no se lo dé al teléfono. Si fallan los dos, se
cuenta el motivo de YouTube: el del servidor puede ser solo que está apagado.

- **Se presenta como el reproductor de las gafas de Apple** (visionOS), que da el audio sin ejecutar JavaScript ni pedir un token.
  Son tres peticiones: un visitante anónimo, como el de un navegador sin sesión; dónde está el audio; y el audio, en trozos de
  512 KB. Entero, de una vez, YouTube no lo da. No se usa la cuenta de nadie.
- **Si un visitante solo consigue el primer minuto, se cambia.** A unos 4 de cada 10 recién creados YouTube les corta (403) a partir
  del primer minuto de cada canción. No depende del vídeo ni de la dirección y no cambia esperando; los demás las reciben enteras. No
  hay forma de saberlo antes, así que se prueba con otro y se sigue por el mismo byte, mientras suena el principio. El bueno se
  conserva para las demás canciones hasta que se cierra la app. Tras 10 seguidos se da por imposible y se pide al servidor.
- **Si no atiende a nadie, espera y lo vuelve a intentar.** En una de las pruebas YouTube no dio nada durante unos 15 segundos, con
  ningún visitante, y poco después volvió a dar canciones. Si entonces tampoco puede el servidor, la app espera 10, 20 y 40 segundos
  entre intento e intento antes de dar un error. Si ni así, durante 5 minutos ya no espera con las demás: una lista larga no
  acabaría nunca. El motivo que dé YouTube queda en el registro del teléfono (`adb logcat`, líneas «YouTube: …»).
- **La identidad se cambia sin APK nueva.** Tras tres negativas, la app lee
  [`youtube-app.json`](../../frontend/web/youtube-app.json) de la web y, si dice otra cosa que ella, usa esa.
- **Suena mientras llega**, con `ArrivingAudio` (ADR-0021), en cuanto hay 10 segundos y llega al doble de velocidad de lo que se
  escucha. Es el Opus original, de 4 o 5 MB; el WAV del servidor ocupaba unos 40.
- **Aguanta los cortes.** Si se va la cobertura a media canción, insiste durante un minuto y sigue por donde iba.
- **Va despacio con las listas largas:** las 6 primeras peticiones enseguida y después una cada 3 segundos.

**La web no puede hacerlo.** El navegador no deja leer las respuestas de YouTube a otra página (CORS), así que sigue dependiendo del
servidor. Con el Mac apagado, la mayoría de los vídeos contestan: «YouTube no deja bajar esa canción desde el servidor ahora mismo. En
la app del móvil, con la última versión, sí funciona.»

## Lo que se midió

| Prueba | Resultado |
| --- | --- |
| 30 visitantes nuevos desde casa | A 11, solo el primer minuto. Diez de los 30 (cinco de cada clase), probados otra vez minutos después con otra canción, seguían igual |
| 36 visitantes nuevos desde Cloudflare | Ninguno: «confirma que no eres un bot» |
| 12 aperturas de la app, cada una con una canción | 12 enteras, en 1,4-5,9 s. El cambio de visitante costó 0,4 s |
| Una lista de 16 canciones, de dos en dos, con un solo visitante | 16 enteras en 31 s |
| «Escuchar» en Android, sin ningún conversor | Suena a los 2 o 3 s de tocar (antes, 12-16) y está publicada en 5-10 |
| Importar 3 canciones en Android | 3-5 s, también cuando tocó cambiar de visitante |

## Consecuencias

- Con YouTube cerrado de verdad para esa conexión, el error tarda más en salir: uno o dos minutos, con «esperando a que YouTube deje
  bajar» a la vista.
- La APK ya no necesita ningún ordenador encendido para YouTube. Buscar y leer las listas lo sigue haciendo el servidor, que nunca
  ha dependido del Mac.
- Depende de que YouTube siga dando el audio así. Si la app deja de poder:
  1. Comprobarlo desde una conexión de casa: `dart run tool/youtube_directo.dart <vídeo>`, en `mobile/`.
  2. Buscar otra identidad (las que usa yt-dlp son la referencia), probarla con `--identidad=fichero.json` y publicarla en
     `frontend/web/youtube-app.json`. Las apps instaladas la toman solas.
  3. Si no hay ninguna que sirva sin token, mientras tanto responde el servidor.
- Bajar de YouTube va contra sus condiciones de uso. Es lo mismo que ya asumía ADR-0021, y no se usa para nada comercial.
- La app es más pequeña por dentro: fuera `youtube_explode_dart`, `youtube_stream.dart` y `youtube_audio_source.dart`.

## Alternativas descartadas

- **Pedir que el Mac esté siempre encendido.** Es justo lo que se quería evitar.
- **Poner la sesión de YouTube de alguien en el servidor de reserva.** Funcionaría, pero deja una cuenta personal en manos de un
  tercero, y YouTube puede cerrarla.
- **Un servidor que genere los tokens de YouTube, o pagar conexiones de casa de alquiler.** Más piezas que mantener, con coste, y se
  rompen a menudo.
- **El reproductor de YouTube dentro de la app.** No da un fichero que guardar, y se decidió que no se abra nunca (ADR-0021).
