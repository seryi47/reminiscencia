# ADR-0021: Buscar en YouTube desde el buscador

- Estado: aceptada; implementada en la web y en la APK. Escuchar en la APK, validado en Android el 2026-12-29.
- Fecha: 2026-11-05.
- Relacionadas: ADR-0017 (subida para todos), ADR-0019 (playlists con álbum y artista), ADR-0020 (R2 y CSP).

## Contexto

Hasta ahora, para añadir una canción de YouTube había que salir del buscador, encontrar su URL y pegarla en «Homeostasia». Se quiere que, si la canción no está en la biblioteca, la persona pueda localizarla, escucharla y descargarla sin salir de Buscar.

## Decisión

1. **Orden.** Buscar sigue mostrando primero la biblioteca. Debajo aparece la sección «En YouTube». Si la biblioteca no tiene ninguna canción que coincida, la búsqueda en YouTube es automática (con espera de 700 ms tras la última tecla y mínimo 3 letras). Si tiene alguna, solo aparece el botón «Buscar «…» en YouTube», para no gastar consultas de más.
2. **Servidor.** `GET /api/youtube/search?q=` (`frontend/web/api/youtube/search.js`, lógica en `server/youtube-search.js`) devuelve hasta 8 vídeos `{id, url, title, artist, durationS}`. Lee primero la página de resultados de YouTube y, si falla, usa `yt-dlp` (`ytsearch`). Descarta vídeos de más de 20 minutos, sin duración o con id no válido. El artista sale del canal (sin « - Topic»). Caché de 1 hora en el borde.
   - **Solo lo que se puede usar en España** (desde el 2026-12-29). La función corre en Estados Unidos, y YouTube decide qué ofrece por el sitio desde el que se le pregunta, no por el país que se le pide: colaba vídeos que solo se ven allí y su descarga fallaba siempre. El Worker, que corre cerca de quien busca, pregunta por cada resultado (`worker/src/youtube-availability.js`, menos de 2 KB por vídeo) y quita los que YouTube dice que no se pueden usar. Si la pregunta falla, tarda más de 2,5 s o los quitaría todos, se enseñan como llegan. En 20 búsquedas (160 vídeos) quitó uno, el que fallaba, y ninguno bueno; la búsqueda no tarda más.
   - «Transferir música» no pasa por ese filtro (son muchas búsquedas en una petición, con tope de Cloudflare): si una versión no se puede usar, prueba otra.
3. **Descargar.** Es exactamente el flujo de pegar la URL en Homeostasia: el proxy de playlists lee título y artista, se convierte a WAV y se entrega a la cola de subidas, que pasa a Opus y publica en la biblioteca (ADR-0017). Web: `importYoutubeVideo` en `js/views/homeostasia.js`. APK: `YoutubeImporter.importPlaylist` y `uploadShared`, como `_importYoutube`. Un vídeo ya hecho o en marcha no se repite. Si no se puede, el motivo se dice en español y con qué hacer (`safeUpstreamMessage`, en `server/youtube-common.js`); el texto de yt-dlp se queda en los registros.
4. **Escuchar.** Suena en el reproductor de siempre y además inicia la descarga (si no estaba ya en marcha). Ni la web ni la APK abren nunca el reproductor de vídeo de YouTube.
   - Web (desde el 2026-12-29): suena el audio de la propia descarga, en cuanto ha llegado bastante para no pararse, y sigue en el mismo punto con el fichero completo cuando termina de bajar. Tarda lo que tarda el conversor, unos 12 s; el botón pone «Preparando…» y, si mientras tanto se pone otra canción, esa manda. Al acabar sigue con el resto de la biblioteca (`queueFrom`), y cuando se publica pasa a ser la de la biblioteca sin cortarse. Hasta esa fecha abría un vídeo de `youtube-nocookie.com` en una ventana flotante; la CSP lleva ahora `frame-src 'none'`.
   - APK (desde la 1.4.88): al tocar empieza la descarga y, a la vez, se pide a YouTube el audio directo. Suena lo que antes esté listo, por la cola normal (`PlaybackPort.playStream`), con notificación y controles, y al acabar sigue con el resto de la biblioteca. Si la canción ya está en ella, suena desde ahí.
     - **El audio directo** (`youtube_explode_dart`, en `lib/youtube_stream.dart`) llega en un segundo, pero YouTube solo lo da con 1 de cada 8 vídeos y tarda unos 10 en decir que no. Lo da a trozos pequeños: `lib/youtube_audio_source.dart` los pide uno detrás de otro y se los pasa al reproductor como un solo audio. Hasta la 1.4.86 le pasaba solo el primero y la canción acababa a los 30 segundos.
     - **El de la descarga** suena mientras llega, a los 12-16 segundos. `lib/arriving_audio.dart` espera a que haya bastante para no pararse (`enoughToPlay`, la regla de la web) y se lo da al reproductor desde un servidor que solo existe dentro del teléfono; si se salta más allá de lo que ha llegado, espera. Contesta siempre enseguida, aunque el audio tarde: si no, a los 8 segundos ExoPlayer vuelve a pedirlo desde donde estaba antes de saltar y suena otra parte. just_audio trae un servidor parecido, pero guarda en memoria lo que el reproductor aún no ha pedido: unos 200 MB con un vídeo de 20 minutos.
     - **Manda lo último que se pone.** `PlaybackPort.playOrders` cuenta las órdenes: si mientras se prepara se pone otra canción o se cierra el reproductor, la de YouTube no la interrumpe.
     - El WAV, de unos 40 MB, se borra cuando la canción ya está subida y no está en la cola. Lo que quede de una app cerrada a medias se borra al abrirla.

## Consecuencias y riesgos

- Reproducir y descargar de YouTube va contra sus condiciones de servicio. Es la misma vía que ya usa Homeostasia (ADR-0019) y la asume el proyecto; no se usa para nada comercial.
- La búsqueda y yt-dlp pueden fallar desde las IP de Vercel si YouTube las bloquea; la sección muestra el error con «Reintentar» y el resto del buscador no se ve afectado.
- `youtube_explode_dart` depende de cómo cambie YouTube; si deja de funcionar, suena el de la descarga, unos segundos más tarde. Dos pruebas de `mobile/integration_test/reproductor_test.dart` lo comprueban en Android: una contra un servidor que da el audio a trozos, como YouTube, y otra con la canción aún bajando.
- Sin conexión, la web no busca y lo dice.
