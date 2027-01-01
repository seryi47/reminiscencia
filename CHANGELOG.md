## 2027-01-01: APK 1.4.91, YouTube funciona con el ordenador apagado (ADR-0063)

- **Escuchar, descargar e importar de YouTube ya no dependen de ningún ordenador.** El audio lo baja el propio teléfono. Antes lo hacía un ordenador de casa y, si estaba apagado o dormido, fallaba todo. Solo si YouTube no se lo da al teléfono se le pide al servidor.
- **«Escuchar» suena a los 2 o 3 segundos**, no a los 12-16, y la canción está en la biblioteca antes de 10.
- **Gasta menos datos:** unos 5 MB por canción en vez de 40.
- **Si se va la cobertura a media descarga, sigue por donde iba.** Y si YouTube no atiende en ese momento, espera un poco y lo vuelve a intentar sola antes de dar un error.
- **Si YouTube cambia y la app deja de poder, se puede arreglar sin sacar otra versión**: la app lee en la web con qué reproductor presentarse.
- **La web sigue necesitando el servidor**, porque el navegador no deja hacerlo de otra manera. Con el ordenador apagado ahora prueba con el de reserva, que solo consigue algunos vídeos, y si no puede lo dice claro.

## 2026-12-29: la búsqueda de YouTube solo enseña lo que se puede descargar (web y todas las versiones de la APK)

- **Ya no salen vídeos que en España no se pueden usar.** La búsqueda la hace un servidor de Estados Unidos y ofrecía alguno que solo se ve allí: al escucharlo o descargarlo fallaba siempre, con «yt-dlp exit 1 … Video unavailable». Ahora el servidor lo comprueba antes de enseñar la lista. Funciona sin actualizar la app.
- **Si una descarga no se puede hacer, el motivo se entiende**: «YouTube no deja usar ese vídeo desde aquí. Prueba con otro vídeo de la misma canción.», en vez del texto en inglés del programa que descarga.

## 2026-12-29: APK 1.4.90, al tocar la notificación sale la carta y su regalo puede ser un álbum (ADR-0062)

- **Al tocar la notificación sale la carta, siempre.** Antes solo salía si estaba sin abrir: a quien ya la había leído se le abría la app y nada más. Si la notificación llega con la app delante, donde Android no la enseña, sale la carta.
- **El regalo puede ser un álbum de la biblioteca** (web y APK). Lo que se cambie en él le llega a todo el mundo, también a quien ya había abierto la carta, y la lista que le había dejado el regalo desaparece.
- **La misma carta mandada dos veces cuenta como una.**

## 2026-12-29: APK 1.4.89, la carta sale antes que la actualización y el buzón dice cuántas quedan por leer (ADR-0062)

- **Si hay una carta, sale la carta.** El aviso de versión nueva espera a que vuelvas a la app. Antes salía él primero.
- **El buzón de Inicio lleva un globo rojo con el número de cartas por leer.** Era un punto rosa que casi no se veía encima del buzón.
- **Una carta cerrada deprisa sigue pendiente.** El número no se va al abrirla, sino al llegar al final y haberle dado tiempo a leerla.
- **Una carta puede ser para todos los teléfonos con la app**, hasta el día que se diga. Cada uno abre la suya.
- **Y se puede avisar con una notificación**, que sale aunque la app esté cerrada o sin actualizar.

## 2026-12-29: APK 1.4.88, el buzón se queda en Inicio y «Escuchar» suena con cualquier vídeo de YouTube

- **Un buzón pequeño en Inicio, arriba, mientras el teléfono tenga una carta** (ADR-0062). La carta sigue saliendo sola al abrir la app, pero si se cierra deprisa ya no hay que buscarla: el buzón da saltos con el sobre asomando y se abre desde ahí. Una vez leída sigue dentro, para volver a abrirla entera, con su sobre y su sonido, las veces que haga falta. Sin cartas, no hay buzón.
- **«Escuchar» de YouTube suena solo con cualquier vídeo** (ADR-0021). YouTube solo deja leer el audio directo de 1 de cada 8; con los demás, la app avisaba de que sonaría al publicarse y no sonaba. Ahora suena la propia descarga mientras llega, a los 12-16 segundos, y después sigue con el resto de la biblioteca, como en la web. El botón pone «Preparando…» mientras tanto.
- **La descarga empieza al tocar.** Antes esperaba primero la respuesta de YouTube, que tarda unos 10 segundos en decir que no.
- **Manda lo último que pones.** Si mientras se prepara tocas otra canción, la de YouTube no la interrumpe.
- **Lo que baja se borra del teléfono en cuanto deja de hacer falta**, también si la app se cierra a medias: son unos 40 MB por canción.

## 2026-12-29: APK 1.4.87, una carta para una sola persona (web y APK, ADR-0062) y «Escuchar» de YouTube entero

- **Una carta dentro de la aplicación, solo para quien es.** Sale un buzón junto al mar con correo dentro; al tocarlo, el sobre sale volando, se abre y aparece la carta en su papel, como en Animal Crossing. Puede llevar un regalo, que al abrirlo le crea su propia lista de canciones. El contenido está en el servidor, en privado: ni en el repositorio, ni en el catálogo, ni en la APK.
- **En la web se llega con su enlace; en la app sale sola al abrirla**, una vez. Después se queda guardada en «Tu biblioteca», para volver a leerla.
- **«Escuchar» de YouTube suena entero en la app** con los vídeos de los que YouTube deja leer el audio (los demás, desde la 1.4.88). Se cortaba a los 30 segundos, más o menos: el reproductor recibía solo el primer trozo del audio y para él la canción acababa ahí. Pasaba desde que existe el botón.
- **Y al acabar ya no se para:** sigue con el resto de la biblioteca, como en la web.

## 2026-12-29: «Escuchar» de YouTube sin ventana de vídeo, y las descargas llegan enteras (web)

- **«Escuchar» ya no abre el vídeo de YouTube.** En la web salía una ventana flotante con su reproductor, y la música se paraba al acabar. Ahora suena en el reproductor de siempre a los 12 segundos, más o menos, y después sigue con el resto de la biblioteca. El botón pone «Preparando…» mientras tanto; si pones otra canción, esa manda.
- **Una canción de YouTube ya no puede entrar cortada.** El servidor contaba el audio trozo a trozo y Cloudflare lo cortaba al pasarse de tiempo, sin dar error: de 8 descargas seguidas llegaron a medias 6, y lo que llegaba parecía una canción más corta. Ahora el audio pasa tal cual y con su tamaño, y la web comprueba que está entero y, si no, lo vuelve a pedir.
- **110 títulos limpios.** «KAROL G, Judeline, rusowsky - BbY WOW» de «KAROL G» es ahora «BbY WOW» de «KAROL G, Judeline, rusowsky», y así con todas las que repetían el artista, llevaban «(Official Video)» o tenían de artista un canal. Las nuevas entran ya limpias (ADR-0056).

## 2026-12-29: una canción encontrada sigue con las demás, y «Vaciar historial» vacía de verdad (web y APK 1.4.86)

- **Si buscas una canción y la pones, la música ya no se para al acabar.** Sigue con el resto de la biblioteca, como si la hubieras tocado en «Todas las canciones», y al llegar al final empieza por el principio: las recién añadidas son las últimas y casi no tenían nada detrás. «Buscar en esta colección» hace lo mismo sin salirse del álbum o de la lista. Antes la cola era solo lo encontrado. En la web y en la app.
- **«Vaciar historial» de «Tus subidas» (web) vacía a la primera y pregunta con la ventana de la app**, no con la del navegador. Antes, con el primer clic las canciones seguían en la lista hasta recargar la página.
- **Ya no se lleva por delante las canciones que solo están en ese navegador.** Borraba la base entera, no solo las subidas sin publicar.
- **Lo que quitas no se publica.** También se borra del servidor lo que hubiera llegado: si no, a los 10 minutos lo publicaba él (ADR-0058). Si el servidor no responde, la web lo dice.
- **«Publicándose…» solo sale, en verde, si la subida está en marcha.** Si nadie la sigue o lleva más de 10 minutos, pone «Sin publicar».

## 2026-12-28: las canciones ocultas no estorban (ADR-0061)

- **Ordenar un álbum vuelve a funcionar.** En «Buga» y «Mix» fallaba por tener dentro una copia oculta, y en los demás el orden se guardaba donde ni la web ni la APK lo leen.
- **Al borrar una canción se van también sus copias ocultas.** Si la importas otra vez, entra como nueva, con el nombre y el audio que llegan.
- **«Reconocer canción» ya no propone una copia oculta**, que no se podía abrir: propone la que está a la vista.

## 2026-12-28: sin repetidas ni canciones cortadas (ADR-0061)

- **44 copias de más, ocultas.** Se han comparado las 711 canciones por el sonido, todas contra todas. De cada repetida se queda la que tiene el nombre limpio y su álbum, con el mejor audio de las dos; si había canción y videoclip, la canción. Quedan 667 a la vista.
- **18 canciones que acababan en seco, enteras otra vez:** «Yo Te Esperaré», «Columbia», «Lone Digger», «PAVOS REALES», «Wave»… Se han bajado de la grabación oficial y se ha comprobado por el sonido que son la misma. «Satisfied» (Hamilton, en directo) sigue cortada porque no aparece entera.
- **Mejor sonido en otras 27.** Llevan el audio de la copia repetida, a unos 96 kbps en vez de 48.
- **«Underground» de Lindsey Stirling sonaba con otra canción.** Ya lleva la suya.
- **Una repetida que se oculta ya no vuelve al importar otra vez la misma lista.** El servidor reconocía el fichero, veía que estaba oculto y lo enseñaba de nuevo al lado del bueno. Ahora, al ocultarla se apunta de cuál es copia (`duplicate_of` en `unpublish_song`) y contesta que ya la tienes. También lo hace, sin apuntarlo, si otra canción a la vista tiene el mismo audio.

## 2026-12-28: APK 1.4.85, el reproductor no se queda parado ni miente (ADR-0060)

- **La canción recién descargada suena a la primera.** La app le decía al servidor un identificador que no era el de su subida, y el audio no aparecía: es la causa de «no está guardada y no hay conexión». Además, la copia que ya tiene el teléfono se queda guardada como descarga de la canción publicada, así que no hay nada que volver a bajar.
- **«Publicándose…» se quita sola** en cuanto contesta el servidor, sin cerrar la app, y la fila «Publicada» se va a los 30 segundos. Si algo falla a medias, la app lo repite sola, también después de cerrarla, y repetir no crea canciones dobles. Si no vuelve a abrirse, la publica el servidor con su título, su artista y su álbum: se guardan al empezar la subida, y antes solo tenía el nombre del fichero.
- **Ninguna canción que falla bloquea a las demás.** Tocar otra canción de la misma lista cuyo audio fallaba, o un servidor que aceptaba la conexión y no contestaba, dejaban la app sin poder reproducir nada hasta cerrarla. En los últimos 5 segundos, con la siguiente rota, se quedaba en «Cargando audio…» para siempre. Ahora toda espera tiene un plazo y lo último que se toca es lo que manda.
- **El aviso dice lo que pasa de verdad.** «No hay conexión» solo sale sin conexión. Si es la biblioteca la que falla, se vuelve a intentar varias veces antes de pasar a otra, y con la biblioteca caída ya no recorre la cola entera.
- **Tras un corte de red, la canción sigue por donde iba.** Volvía a empezar desde el principio.
- **En aleatorio, la lista y «Siguiente» siguen el mismo orden.** Al acabarse la lista, el botón vuelve a «Reproducir» y funciona. Al tocar una canción de otra lista, la barra cambia a la vez que el título.
- **Sincronizar ya no borra la descarga de la canción que está sonando.**
- **Una canción que ocupa poco también cuenta como guardada.** Una voz con pausas o algo grabado muy bajo se daba por cortado, y con «escuchar sin conexión» se borraba y se volvía a bajar en cada sincronización. Ahora se mira si el fichero termina bien.
- **El mismo archivo subido dos veces ya no hace dos canciones.** La conversión en el teléfono da siempre el mismo fichero.
- **Menos batería y menos ruido:** los datos de la canción se mandan a Android una vez por canción, no varias por segundo; los cortes de red normales ocupan una línea en el registro de errores.
- **Publicar versiones, arreglado.** La 1.4.83 y la 1.4.84 llegaron a los teléfonos, pero no a la página de versiones de GitHub, y podían salir con las pruebas en rojo. Ahora la CI espera a que las pruebas de ese mismo commit estén en verde antes de publicar nada.
- **Pruebas en Android de verdad** (`mobile/integration_test/`): 30 del reproductor contra una biblioteca que falla a propósito y 6 de subir, publicar y escuchar contra el servidor de verdad en local, pasadas en un teléfono. **Corrección:** las pruebas «contra el móvil real» que se anunciaron con la 1.4.84 se ejecutaron en el ordenador, no en el móvil.

## 2026-12-28: una canción no se publica hasta que suena (ADR-0059)

- **Servidor: el audio, antes que la canción.** `POST /api/buzon/publish` escribía la canción en el catálogo y después buscaba su fichero; si no lo encontraba, contestaba que todo había ido bien. Con la APK no lo encontraba nunca (mandaba un `upload_id` que no era el de la subida) y la canción daba 404 hasta que pasaba el reconciliador: 98 y 218 segundos medidos. Ahora copia primero el audio, con la suma comprobada por R2, y solo entonces publica. La regla se comprueba en el único sitio donde se escribe el catálogo (`worker/src/catalog-commit.js`). Las APK ya instaladas quedan arregladas sin actualizarse.
- **Ids que salen del contenido, otra vez.** `S` + 16 hexadecimales del sha256, como dice el modelo de datos. Con los ids al azar ninguna aplicación reconocía la canción que acababa de subir y la fila «Publicándose…» no se iba.
- **Publicar se puede repetir.** Si se pierde la respuesta, la misma petición devuelve la misma canción. Respuestas nuevas: 424 (falta el audio), 503 (fallo del almacén) y, en el 409, qué canción es la que ya estaba.
- **Reconciliador:** deja 10 minutos al cliente antes de publicar por su cuenta con el nombre del fichero, pone duración, artista y álbum, y no reintenta sin fin las repetidas.
- **Retirado:** los scripts `rescatar_subidas_atascadas*.py` y los endpoints `/api/admin/rescate/{preparar,finalizar,descartar-basura}`. El último borraba casi cualquier subida reciente.
- **Web:** la fila pasa a «Publicada» en cuanto contesta el servidor; si falla, «Reintentar» funciona.
- **Pruebas sobre el motor real de Cloudflare**, en local y sin tocar producción (`tests/worker-e2e/`, `scripts/servidor_local.mjs`): 13. Con el código anterior fallan 9.
- **CI de la web en verde otra vez:** llevaba en rojo desde el 25 de diciembre por el patrón `/releases/*` de `wrangler.toml`.
- **Corregida la duración de 6 canciones.** El 25 de diciembre se rehízo su audio, que estaba cortado, pero la ficha se quedó con la duración de antes. Comprobadas las 711 contra su audio.
- **Una canción oculta ya no le llega a nadie (ADR-0061).** El servidor seguía entregando las canciones despublicadas y ni la web ni la app miran ese campo, así que las copias repetidas que se ocultaron el 25 de diciembre se seguían viendo. Ahora las quita el servidor. Antes se han vuelto a publicar las 17 que hacían falta: 14 a las que solo les quedaba esa copia, y 3 que eran la buena de su pareja.

## Sin publicar: buzon auto-create folder + pool de conversores + «Vaciar historial» (2026-12-14 / 2026-12-19)

- **Render.com añadido al pool de conversores como 2º upstream** (commit `a102f45`, 2026-12-19). Pool final: `[Mac convert.cometia.es, Render reminiscencia-convert.onrender.com, yttowav api.yttowav.org]`. Docker con yt-dlp + ffmpeg en Render free tier (750 h/mes = 24/7); el cron horario del Worker `/api/admin/convert-pool-health` mantiene despierto el servicio (free tier duerme a los 15 min sin tráfico). Primer upstream caído (p. ej. Mac apagado) → Render en &lt;5 s; cold start ~50 s solo si lleva &gt;1 h sin tocar (poco probable con el cron).
- **README principal con sección «Conversor de YouTube»** (commit 2026-12-19). Diagrama de los 3 upstreams + cuándo se usa cada uno + endpoint admin para debug + enlace a ADR-0054 y `convert-server/README.md`.
- **ADR-0054 — Auto-creación de carpeta en `buzon_publish` + pool de upstreams de conversión.** Documenta el bug del 14-dic con el import de playlist YouTube (`PLINZpJvQaDXA`, 96 pistas) que dejó 191 entradas huérfanas en R2 privado por 404 "no existe el álbum", y los cinco fixes aplicados.
- **Worker: auto-crea la carpeta al publicar si no existe** (commit `6245919`). Antes rechazaba con 404 cuando el `folder_id` del payload no matcheaba ninguna carpeta del catálogo; ahora la añade con `id = folder_id` (validado contra `[A-Za-z0-9_-]{1,64}`) y guarda `youtube_playlist_id` si parece un PL/OL/RD/UU/FL.
- **Cliente envía `folder_name` real** (commit `fe89f38`, web + APK). Sin esto, la carpeta auto-creada quedaba con el id crudo como nombre (horrible).
- **Cliente no traga errores del publish** (commit `3ea06b2`, web `subida-estado.js` + APK `upload_tracker.dart`). Clasifica: `409` duplicado → silencio OK; `423/503/504/429/red` → 3 reintentos con backoff 1-2-4 s; resto → fail retryable visible con botón «Reintentar» que relanza el publish. APK: `BuzonDuplicateException` → `UploadStage.published` (antes `failed` mal mapeado); resto → `UploadStage.failed` con mensaje real (antes polling silencioso).
- **Pool de upstreams de conversión con failover 5 min** (commits `a34e7a3` + `bfe4b09`). `env.CONVERT_UPSTREAMS` coma-separada en `wrangler.toml`; default `[yttowav]`. `encodeConverterJobId(index, raw)` prefija el jobId con el índice del upstream; `/status` y `/download` decodifican. Para añadir un segundo conversor (p. ej. yt-dlp local vía Cloudflare Tunnel) basta con cambiar la variable — sin tocar código.
- **Botón «Vaciar historial» en la vista «Tus subidas»** (commit `fa9cd71`; corregido el 2026-12-29). Limpia `localStorage['reminiscencia.subidas']` + `indexedDB['reminiscencia-audio-local']` + estado en memoria. Reemplaza los 20 líneas de JavaScript en consola que hacía falta pegar antes.
- **Rescate de forks que crasheron por hiccup del API server el 14-dic** (commit `a34e7a3`): `subida-estado.js` persiste el `sha256` completo de cada subida (antes solo `expectedId = sha256[:16]`) para que el polling matchee por sha256 completo cuando el catálogo lo expone; `youtube-common.js` recibe la infra del pool de conversores (helpers puros, sin cambiar comportamiento).

## Sin publicar: Vercel retirado + recortador de audio en navegador (2026-12-14)

- **Vercel se retira como hosting activo** (commit `1582535`). Tras el bloqueo del 7-nov y la restauración del 7-dic, Vercel volvía a servir el shell del 6-nov (deployment previo al bloqueo) con CSP obsoleta: visitantes con `reminiscencia.vercel.app` en favoritos veían la web pero sin audio y sin descargas (CSP vieja bloqueaba `blob:`, `cometia.es` y `*.r2.cloudflarestorage.com`). Solución: `vercel.json` ahora es solo un redirect 301 catch-all a `reminiscencia.cometia.es` preservando el path. La CSP de la web vive únicamente en `frontend/web/_headers` (ADR-0034); `cabeceras.test.mjs` reescrito para validar _headers directamente.
- **Worker: `YOUTUBE_UPSTREAMS` queda solo con Netlify** (commit `cadf156`). Con el redirect 301 anterior, dejar `reminiscencia.vercel.app` como primer upstream creaba bucle (Vercel → cometia.es → Worker → Vercel). `DEFAULT_YOUTUBE_UPSTREAMS` en `worker/src/index.js` también a `[NETLIFY_ORIGIN]`. Si Netlify cae, el Worker tiene fallback propio por scraping (`server/youtube-scrape.js`, ADR-0038 ampliado 2026-11-24/25). Tests `worker.test.mjs` y `netlify.test.mjs` adaptados: retirados los casos de failover Vercel→Netlify y "vuelta automática al 7-dic".
- **Recortador de audio en el navegador** (ADR-0053, commit `6f6cab0`). Nueva opción «Recortar audio» en el menú contextual (⋯) de cada canción. Modal con waveform (WaveSurfer.js 7.11) donde se dibujan regiones rojas de "borrar": principio, final y cualquier punto del medio. Procesado con `ffmpeg-wasm` 0.12.15 en el propio navegador (lazy load desde `unpkg`), corte lossless con `-c copy` (overhead ~46 ms por corte, imperceptible). Reemplaza el `.opus` en R2 preservando calidad (endpoint nuevo `POST /api/song/<id>/replace_audio`) y actualiza el catálogo con nueva duración, tamaño y sha256. Cache-busting por `?v=<sha256[:8]>` en la URL del audio. Sin contraseña nueva: reusa `X-Auth` existente. CSP ampliada en `_headers` para admitir `wasm-unsafe-eval`, `blob:` en `script-src` y `worker-src`, y `unpkg.com`.
- **Rescate de canciones atascadas en "Publicándose…"** (commits `798d66c`, `cfa0821`). Entre el 7-nov y el 13-dic, ~119 subidas quedaron en estado intermedio al romperse el callback de finalización por la migración Vercel→Netlify. El script `rescate v2` publica una a una con tolerancia a sha256 duplicados.

## Sin publicar: APK 1.4.20+44 — versos de poesía en el diálogo de actualización (2026-11-21)

- **Diálogo de actualización, texto: versos de poesía romántica con autor.** El updater ya no muestra el body técnico de la release ("qué se ha arreglado"); en su lugar enseña un verso al azar de `mobile/lib/versos_romanticos.dart` (80 entradas de Neruda, Octavio Paz, Bécquer, Benedetti, Lorca, Miguel Hernández, Alfonsina Storni, Pizarnik, Sabines, Pedro Salinas, García Márquez, Dulce María Loynaz, Mistral, Cortázar, Cernuda, Alberti, Machado, Aleixandre, Lope de Vega, Rubén Darío, Juan Ramón Jiménez, Blas de Otero, Jorge Guillén, Luis Rosales, entre otros). Formato: `Verso. — Autor`. Un verso distinto cada vez que vuelve a aparecer el diálogo.
- **Android CI: APK universal firmada también en cada release** (ADR-0047). El job de producción ahora compila también `flutter build apk --release` universal además de los splits per-ABI. Los 4 artefactos se descargan y los 5 APKs se publican en la release (debug + arm64-v8a + armeabi-v7a + x86_64 + universal). Garantiza que el updater siempre encuentra `universal` como primera opción: Android rechaza splits si la instalada era universal (perdería librerías nativas), lo que causó el "no compatible" al actualizar desde 1.4.17 universal a 1.4.18 solo-splits.
- **`verify_apk.sh`** acepta formatos antiguos y modernos de `apksigner` (`Signer #N certificate SHA-256 digest:`, `Signer #N SHA-256 digest:`, `cert[N] SHA-256 digest:`, `SHA-256 Fingerprint:`). Si no se extrae ninguna huella, imprime la salida cruda y falla (no se relaja la verificación).
- **APK 1.4.18+42 primera release oficial firmada en CI** con `~/.android-keys/sonidos-recordar-upload.jks` (huella SHA-256 `8f305105...e46b657c`). Hasta hoy la firma faltaba por secrets no configurados en el repo.

## Sin publicar: APK 1.4.18+42 — buscador, reconocedor, tests y auditoría de artistas (2026-11-21)

- **APK 1.4.18+42, release oficial en Releases:** firmada con el keystore de producción (`~/.android-keys/sonidos-recordar-upload.jks`, huella SHA-256 `8f305105...e46b657c`). Primera release publicada por el workflow de CI tras la 1.2.0; hasta hoy la firma faltaba por secrets no configurados. Asset por arquitectura (`reminiscencia-1.4.18-arm64-v8a.apk` 43,2 MB, `-armeabi-v7a.apk` 40,4 MB, `-x86_64.apk` 46,1 MB) + debug universal + `SHA256SUMS.txt`.
- **Resolver Spotify → YouTube, rescate individual (web + APK):** en el flujo real de una playlist de 100 pistas, el upstream dejaba ~3 % con `tier=baja, alternatives=[]` por rate-limit silencioso aunque la canción es trivial de encontrar. Tras el bucle de páginas, el cliente ahora relanza `/api/spotify/resolve` UNA a UNA solo con esas pistas (concurrencia 2, URL del track). Las mismas que vuelven vacías aisladas siempre salen `tier=alta`. `SHELL_VERSION 50→51` para invalidar el caché del shell. Tests `tests/web-unit/spotify-transfer.test.mjs` cubren el rescate, el no-reintento con `error`, y el no-reintento en `compareOnly`.
- **Worker: upstream reordenado + reintentos con backoff (ADR-0046 ampliado):** `spotifySearch` llama primero al upstream (yt-dlp vía Vercel/Netlify); YouTube Music solo si yt-dlp da menos de 3 candidatos (era la causa raíz del rate-limit por IP del Worker). Concurrencia interna 2 en `/resolve`, 5 reintentos 500/1500/4000 ms en el resolver y un fallback de 8 s + query mínima si siguen vacías.
- **Reconocer canción — anti falsos positivos:** `recognize-core.js` ahora exige `minVotes≥60`, `minRatio≥1.5` (top-1 debe doblar al top-2) y `minShare≥0.05`. Si cualquiera falla → `matched:false`. Antes `minVotes=25` sobre 1200 hashes era ruido estadístico: Rolling in the Deep se identificaba como "7 rings" (26 votos). Trade-off honesto: con la D1 actual el recall es bajo, pero mejor "no reconocido" que mentir. La regeneración de D1 con parámetros coherentes (`stride=1`, `maxPerHashSong 10-20`) queda para cuando se renueve la cuota writes/día de Cloudflare D1.
- **Reconocer canción — Worker ya no revienta:** `/api/recognize` pasó de 503 "Worker exceeded resource limits" en ~90 % de llamadas a ~7 %. Tope `MAX_UNIQUE_HASHES=1200` (antes 5825 enviados por el móvil, sin dedupe ni muestreo) + `PER_HASH_LIMIT=30` + muestreo uniforme sobre los 8 s de audio. Base D1 regenerada el 2026-11-19 con las huellas del Opus 48k actual (4.359.010 filas para 579 canciones).
- **Tests del CI Android estabilizados:** `youtube_background_download_test waitState` 3 s → 15 s (flake real de timing). 3 tests en `audio_handler_test`/`offline_sync_test` corregidos de raíz: bug del `FakeAudioPlayer` (seek sobre índice error devolvía Future sin completar), 2 tests obsoletos tras ADR-0049 reescritos contra la invariante vigente, 1 test obsoleto por la nueva política de caché del servidor. `flutter analyze` 0 issues, suite completa verde.
- **Auditoría de artistas (46 correcciones):** MusicBrainz como fuente de verdad (Spotify sin token disponible). 46 incompletas con confianza alta aplicadas automáticamente vía `/api/editar` (abre incidencia `biblioteca` → el bot procesa y hace commit). Ejemplos: "Bichiyal" Bad Bunny → Bad Bunny, Yaviah; "Agua Pasá" SFDK → SFDK, Kaze; "8 AM" Nicki Nicole → Nicki Nicole, Young Miko. 2 pendientes de revisión humana. 413 no encontradas en MB (típico de rap/trap español poco catalogado).
- **`verify_apk.sh`:** awk con 4 patrones para extraer huella SHA-256 de apksigner (formatos antiguo + moderno + keytool-like). No se relaja la verificación: si no se extrae ninguna huella imprime la salida cruda y falla; si no coinciden, imprime las encontradas y falla.
- **Pruebas:** web 1087 en verde (3 tests de resolver nuevos, 4 de `spotify-transfer` nuevos, 8 de `recognize` nuevos, 2 de `spotify-match` nuevos). APK verde con los 3 tests actualizados. `flutter analyze` 0 issues.
- **`.gitignore`:** patrones `*~`, `*.swp`, `*.swo`, `.vscode/` para evitar ficheros fantasma por tecla mal pulsada.

## Sin publicar: Transferir música — matcher más preciso y autónomo (2026-11-11)

- **Paridad APK:** la APK marca en su navegador las listas que no son tuyas ("no es tuya (de X): vía pública, máx 100",
  usando el campo `mine`) y refresca el catálogo antes de comparar («ya la tienes» al día). El arreglo del álbum, la unión
  por nombre, la importación de públicas por embed y el matcher ya le llegaban por el servidor; la recolocación de huérfanos
  también, porque el catálogo es compartido (se recoloca desde la web y la APK lo ve).
- **Importar listas públicas que solo sigues (vía embed):** como la API en dev mode no da el contenido de listas ajenas
  (ni el token de app: 403), para una lista PÚBLICA se leen sus pistas de la página pública `open.spotify.com/embed/playlist/<id>`
  (`server/spotify-embed.js`): título, artista y duración de hasta ~100 canciones. Así pegar el enlace de una lista que
  sigues (p. ej. Car Music) la importa (parcial si tiene más de 100). `fetchCollection` usa este respaldo cuando la API
  devuelve 0 pistas.
- **Listas que solo sigues (no tuyas) marcadas:** en «development mode» Spotify solo deja leer el contenido de listas
  propias o colaborativas; las que solo sigues (p. ej. «Car Music» de Future House Cloud, o una «Fiesta» ajena) devuelven
  metadatos pero 0 pistas → daban «no hay canciones accesibles». Ahora `listMine` trae tu id (`/v1/me`) y si cada lista es
  colaborativa, marca cada una como tuya/importable (`mine`), y la interfaz **deshabilita las que no son tuyas con un aviso**
  («No es tuya (de X): Spotify no deja importarla»), en vez de dejar que fallen al analizar.

- **Arreglo crítico: las canciones importadas no entraban en su álbum.** `albumOf` generaba el id del álbum con dos puntos
  (`spotify:playlist:<id>`), que la validación `[A-Za-z0-9_-]` rechazaba (en `cleanAlbum`, `upload-core` y el backend), así
  que el álbum se descartaba y la canción se publicaba **sin carpeta** (`folder_id: null`). Ahora el id va con guiones bajos
  (`spotify_<type>_<id>`) y pasa las tres validaciones. Es server-side (cubre web y APK).
- **Álbumes se unen por NOMBRE (no se duplican):** `youtube_album` empareja primero por id de fuente y, si no, por nombre
  (casefold+trim), así importar un álbum/lista se une al que ya tengas con ese nombre (aunque viniera de otra fuente) en vez
  de crear un duplicado; si no existe, lo crea. Cumple «si el álbum ya existe, que vaya todo ahí».
- **Recolocar al transferir (web):** al analizar, las canciones que ya tienes pero **sueltas o en otro álbum** se mueven a
  su álbum si existe uno con el nombre de la lista (`move_songs` por `/api/editar`). Recupera las que quedaron sin carpeta
  por el bug anterior, sin volver a descargar; funciona incluso cuando no hay nada nuevo que importar. El catálogo es
  compartido, así que recolocar desde la web arregla también lo que se ve en la APK.

- **Búsqueda mejorada:** además de la búsqueda normal de YouTube (yt-dlp, por artista+título), ahora se piden
  candidatos **oficiales de YouTube Music** (canales «Topic»/«Art Track», con artista y duración limpios) y se combinan
  (music primero). Módulo propio `server/youtube-music.js` (sin `node:child_process`, así lo usa también el Worker); es
  aditivo: si YouTube Music falla, se usa solo la búsqueda normal.
- **YouTube Music con el filtro «Canciones»:** la búsqueda usaba la página mixta de YouTube Music, de la que apenas se
  extraía un resultado (y a veces el remix en vez del original). Ahora pide el **filtro «Canciones»** (`params` de
  InnerTube) y devuelve la lista limpia de grabaciones oficiales con duración exacta, con la mejor casi siempre la
  primera. Para listas largas, las credenciales de InnerTube se **cachean ~30 min** (una recarga por tanda, no una por
  canción) para no provocar el throttling que dejaba sin candidatos «Topic» a media playlist.
- **Tolerancia de duración realista:** Spotify y YouTube difieren varios segundos (intros, silencios) para la MISMA
  grabación. El margen de «aceptar sola» pasa de **±2 s a ±8 s** (y la puntuación gradúa ±3/±8/±15 s). Así «Mala Mujer»
  (Spotify 223 s vs vídeo oficial 220 s) y muchas otras vuelven a ser **coincidencia alta** en lugar de «revisar».
- **Menos «revisar» cuando no hace falta:** ya **no se exige ventaja sobre el segundo** candidato para autoaceptar.
  Cuando hay dos subidas de la misma canción (vídeo oficial + lyric video), se toma la primera; lo que descarta un
  candidato sigue siendo que sea OTRA versión (directo/remix/extendida/cover), vía la penalización de versión.
- **Puerta de artista (precisión):** un candidato con título+duración exactos pero de OTRO artista ya **no se autoacepta**
  (se degrada a «baja», queda como alternativa) salvo fuente oficial o ISRC exacto. Evita colar canciones equivocadas.
- **Autonomía:** las coincidencias **alta y media** entran ya **pre-elegidas con la mejor versión** (antes «media» salía
  sin elegir y obligaba a ir canción por canción); solo «baja» pide elección.
- **Antiduplicados reforzado:** detecta lo ya presente en un álbum también por **título+artista** (aunque difiera la
  duración), y `buildTransferPlan`/`_buildPlan` no repiten una canción entre varias listas ni dentro de la tanda.
- **Interfaz de revisión rediseñada** y shell del service worker a v40 (web) para que el nuevo diseño reemplace al
  cacheado; en la APK, el buscador manual de YouTube se oculta tras un toggle por fila, como la web (paridad de UX).
- **Subida incremental por tandas (robustez en listas largas):** el conversor externo (yttowav) hace throttling (503)
  cuando se le lanzan cientos de conversiones seguidas, y antes se convertía TODA la lista antes de subir nada → si se
  atascaba a mitad, no se había publicado ninguna. Ahora, en la web, cada tanda convertida (4) se sube al momento
  (`convertirPlaylist` con callback `onBatch`); las WAV siguen cacheadas en IndexedDB, así que reintentar no reconvierte.
  Además, la web hace **varias pasadas sobre la lista** (`transferPasses`): tras cada pasada reintenta SOLO las pistas que
  el conversor rechazó, con una espera entre pasadas para que yttowav se recupere; lo ya subido se omite al instante. Así
  una lista larga (p. ej. 252 canciones) termina subiéndose **entera sin intervención**.
  En la APK, un fallo puntual de una pista de un lote ya **no tira el lote entero ni borra lo descargado** (antes
  `importTracks` lanzaba y borraba toda la carpeta temporal); se omite esa pista y se siguen las demás.
- **Cortacircuitos del conversor:** yttowav (gratuito) tiene un tope de conversiones por ventana; al superarlo rechaza en
  cadena. Antes la tanda seguía machacándolo durante horas con cada reintento. Ahora, si fallan `CONFIG.circuitBreak` (15)
  conversiones SEGUIDAS, se corta la tanda: lo ya convertido queda subido y el resto queda pendiente para un reintento
  posterior (que por caché salta lo hecho). Las pasadas también se cortan si una no logra ninguna conversión nueva.
- **Auto-reanudar (manos libres, web + APK):** el tope del conversor es de YouTube (anti-abuso) y no se elimina en gratis.
  En vez de dejarlo al usuario, la transferencia **se reintenta sola**: cuando una tanda termina con fallos (tope alcanzado),
  muestra una cuenta atrás, espera ~10 min para que el tope se recupere y vuelve a intentar **solo lo que falta**, en bucle
  hasta completar o hasta un tope de seguridad de ciclos. Botón **«Parar»** para cortar. El usuario solo deja la pestaña/app
  abierta. En la APK se añadió una **guardia anti-duplicados** (set persistente de vídeos ya subidos en `SharedPreferences`
  + `importTracks(skipVideoIds:)`) para que los ciclos no repitan lo ya hecho; en la web ya existía por caché.
- **Comparación consciente de lo recién subido:** la comparación con tu biblioteca contaba solo lo **publicado**, así que
  justo tras una transferencia grande ofrecía como «nuevas» las que acababas de subir (aún en cola de publicación). Ahora
  también cuenta como «ya la tienes» lo recién subido/en cola (`isUploadedRecently` en web; set `done` en la APK).
- **Comparación con tu biblioteca (álbum a álbum):** al revisar, se resume cuántas canciones son **nuevas** y cuántas **ya
  tienes** por cada lista/álbum (con "✓ Ya la tienes entera"), un resumen global, y un aviso **"no hay nada nuevo que
  importar"** cuando ya lo tienes todo. Reintentar una lista grande solo trae lo que falta. (web + APK)
- **Pruebas:** web 995, APK 607. Set «dorado» del matcher (con el patrón «Mala Mujer» y la tolerancia de duración),
  parser de YouTube Music con filtro de canciones y caché de credenciales (fetch simulado), tolerancia de lote en la
  APK, dedup y plan.

## Sin publicar: «Transferir música» desde Spotify (web + APK) (2026-11-10)

- **Nueva funcionalidad en desarrollo** ([ADR-0044](docs/decisions/ADR-0044-transferir-musica-desde-spotify.md)): transferir canciones/álbumes/playlists de Spotify a Reminiscencia por el recorrido **Spotify → YouTube → biblioteca**, con mejor precisión que TuneMyMusic.
- **Investigación:** la importación de YouTube actual ya es solo un front-end que entrega audio al pipeline genérico de subida→publicación, así que el importador de Spotify se engancha en el mismo punto (`addUploads`/`uploadShared`) y hereda descarga, Opus, álbum/orden, dedup, publicación y segundo plano. Spotify cerró las señales acústicas (2024): la identificación es por **metadatos** (duración exacta, título, artista, versión, ISRC).
- **Etapa 1 — motor de identificación** (`frontend/web/server/spotify-match.js`, en el servidor para que web y APK compartan una sola implementación): puntúa candidatos de YouTube por duración (±2 s), título y artista normalizados (reutiliza `catalog.js`), **consistencia de versión** (estudio vs directo/acústico/remix/instrumental/karaoke/cover/…), fuente oficial («Topic»/VEVO) e ISRC. Devuelve confianza **alta** (aceptar solo), **media** (elegir) o **baja** (revisión manual).
- **Pruebas:** set «dorado» (`tests/web-unit/spotify-match.test.mjs`, 15 casos) con el ejemplo *The Scientist* y los casos difíciles (directo, cover, tributo que nombra al artista original, karaoke, remix, instrumental, colisión de subcadena/demo, acentos, feat., ambigüedad, ISRC decisivo, sin coincidencia). Web **922** verde.
- **Implementada en web y APK** (etapas 2-6): OAuth PKCE (sin secreto, solo Client ID público, ya configurado), ingesta de Spotify (parseo/normalización/transporte con paginación), resolver + endpoints `/api/spotify/{login,token,refresh,resolve,callback}` enrutados en Worker/Vercel/Netlify, y las dos interfaces:
  - **Elegir de tu biblioteca:** tras conectar, se listan tus **playlists** y tus **«Canciones favoritas»** con casillas y buscador (como TuneMyMusic) para elegir varias a la vez; o pegar un enlace de álbum/canción (`/api/spotify/mine` lee `/v1/me/playlists` + `/v1/me/tracks`).
  - **Web** (`js/views/transferir.js` + `js/spotify-transfer.js`): en el menú «Crear» → conectar → elegir → analizar → revisar (confianza, alternativas, búsqueda manual, «ya en tu biblioteca») → transferir. Enlaza con el pipeline (`importYoutubeTracks` → `addUploads`).
  - **APK** (`lib/ui/spotify_transfer_page.dart` + `lib/spotify_transfer.dart`): en el menú «+» (Crear), login de Spotify en un WebView que intercepta la vuelta; misma lista + revisión; enlaza con `importTracks` → `uploadShared`.
  - Reutiliza descarga/Opus/álbum/orden/dedup/segundo plano del pipeline existente. El Worker se auto-despliega al hacer push: los endpoints quedan vivos en cometia.
- **Pruebas:** web 974 (motor, ingesta, OAuth, transporte, resolver, endpoints, worker, cliente), APK 603 (servicio, importTracks). Pendiente: la verificación de extremo a extremo en vivo (login real + descarga + publicación, web y APK), que hace el usuario. El login web funciona servido desde cometia (ver ADR-0044).

## Sin publicar: el buzón publica en dos jobs, con los secretos por paso (2026-11-10)

- **Menos arranques de runner = publicación más rápida** ([ADR-0043](docs/decisions/ADR-0043-buzon-dos-jobs-secretos-por-paso.md)). Tras quitar ffmpeg (ADR-0042), lo que quedaba eran los arranques de los **cuatro** runners del buzón y el traspaso de artefactos entre ellos.
- **`autorizar` + `recoger` + `procesar` se fusionan en un job `preparar`**, y se elimina el artefacto intermedio `buzon-entrada`. Quedan **dos jobs** (`preparar` y `publicar`).
- **Se toca seguridad lo mínimo, con autorización del usuario:** los secretos van **por paso**, no por job. El token de **lectura** solo en los pasos de permiso y de pendiente; las claves de R2 (solo lectura) solo en el de recoger; y el paso que ejecuta **`buzon.py`** (código sobre subidas ajenas) **sin ningún secreto**. El token de **escritura** sigue **aislado en otro runner** (`publicar`), que no ejecuta nada del procesado: lo único cuya fuga tomaría el repositorio no se mueve.
- **Pruebas:** `test_buzon_workflow.py` reescrito para dos jobs, con una invariante nueva y explícita (el paso de procesado no tiene ningún secreto en su entorno). Backend **1430** verde. El tiempo real y el funcionamiento de extremo a extremo se confirman en la **siguiente subida real** (las ejecuciones de Actions no se pueden correr desde aquí). Sin afirmar un número sin medir (lección de ADR-0042).

## Sin publicar: avisos de subida que se descartan deslizando (2026-11-10)

- **Los avisos de subida/publicación se pueden descartar con un gesto** (punto 4 del encargo):
  - APK: el aviso (SnackBar) se descarta **deslizando a un lado** (`DismissDirection.horizontal`) y el nuevo **sustituye** al anterior (`clearSnackBars`), así no se apilan ni se duplican.
  - Web: el aviso (toast) se descarta con un **toque o deslizándolo**; ya reemplazaba el anterior (no se apila) y se oculta solo a los 4 s (no se queda pegado).
- El aviso de «Publicándose…» ya desaparecía solo al publicarse: el tracker sondea el catálogo y, cuando la canción aparece en `data/songs.json`, la marca como publicada (reconcile) y deja de verse «Publicándose». No queda nada pendiente de una canción ya publicada.

## Sin publicar: eliminar canciones desde la app = despublicar (2026-11-10)

- **Eliminar una canción desde la web y la APK** ([ADR-0041](docs/decisions/ADR-0041-eliminar-canciones-despublicar.md)): menú de canción → «Eliminar de la biblioteca», con confirmación. Desaparece al instante y deja de verse para todos, **sin que el usuario toque GitHub** (el Worker lo hace con su token, por el flujo de edición de ADR-0022).
  - Es **despublicar** (reversible): el audio sigue en el bucket privado (fuente de verdad) y se puede volver a publicar; `sync_public`/`sync_r2` la quitan de `data/songs.json` y del bucket público.
  - Nueva op común `unpublish_song` (backend `issue_request.py`/`ci_library.py`; web `edit-core.js`/`incidencias.js`; APK `LibraryRequest.unpublishSong`). Las ediciones pendientes la ocultan al momento (`edit-pending.js`, `pending_edits.dart`) y la confirman cuando deja de estar en el catálogo. Sin registros obsoletos.
  - «Añadidas recientemente» lo refleja solo (la canción sale del catálogo; la vista es reactiva en ambas plataformas).
- **Pruebas:** backend 1430, web 907, APK 599 (contrato común web+APK+backend, apply/reflected, factoría y cuerpo de la petición). Pendiente verificar en un dispositivo el ciclo completo en la APK.

## Sin publicar: publicación rápida — las subidas en Opus no instalan ffmpeg (2026-11-10)

- **Corrige el diagnóstico anterior.** Midiendo una ejecución real (`gh run view`), el «+3 min» no era la arquitectura ni la seguridad: era **un solo paso, «Instalar ffmpeg» = 419 s** (de 431 de `procesar`), por una **caché de `.deb` rota** que re-descargaba ffmpeg de un mirror lento. El audio ya está en R2 (subirlo tarda 5 s); moverlo no influía. [ADR-0042](docs/decisions/ADR-0042-publicacion-rapida-sin-ffmpeg-para-opus.md).
- **Las subidas de la web y la APK (Opus) ya no necesitan ffmpeg:** se leen los metadatos del Ogg Opus en **Python puro** (sin `ffprobe`), se **copia el fichero** (sin remuxear) y el workflow **salta la instalación de ffmpeg** para `repository_dispatch`. **La publicación baja de ~8 min a ~1 min**, sin tocar seguridad.
- La vía por la página de GitHub (`push`/`workflow_dispatch`, formatos variados) y las importaciones por incidencia (`biblioteca.yml`) ya **no usan apt**: instalan un **ffmpeg estático de BtbN (GitHub), fijado por SHA256 y cacheado** (`~/ffmpeg-bin`). Una descarga la primera vez; luego, segundos. Se acabó el apt lento para todas las vías.
- **Pruebas:** backend **1431** (el `.opus` publicado es idéntico al subido; procesar una subida Opus no llama a ningún subproceso de ffmpeg/ffprobe; lector Opus comprobado contra ffprobe ±6 ms).

## Sin publicar: publicación sin recodificar el Opus ya subido (2026-11-10)

- **El buzón ya no recodifica el audio que sube la app** ([ADR-0040](docs/decisions/ADR-0040-publicacion-mas-rapida-y-sin-recodificar.md)).
  - La web y la APK convierten a Ogg Opus en el propio dispositivo, pero el buzón volvía a codificarlo a `opus-64k` (`transcode`): una **segunda pasada con pérdida** que empeoraba la calidad y agrandaba el archivo. Ahora, si el original ya es Opus, se **copia el flujo tal cual** (`-c:a copy`, sin recodificar); los demás formatos (WAV/MP3/FLAC subidos por GitHub o importados) se siguen transcodificando. Lógica común `sonidos.compression.produce_opus` en `buzon.py` y `pipeline.py`.
  - El id (`S…`) y la deduplicación salen del archivo subido: no cambian. El `.opus` publicado queda idéntico al que reproduce la app en local.
- **Análisis del tiempo de publicación (+3 min):** lo domina el overhead de GitHub Actions (4 jobs en runners nuevos, checkouts, `setup-python`, ffmpeg y 2 traspasos de artefactos), más la cola si hay otra publicación. **El suelo (~1,5–2,5 min) es estructural:** los 4 jobs están separados a propósito por seguridad (el token de GitHub y las credenciales de R2 nunca coinciden con el código que procesa subidas ajenas, ADR-0024); juntarlos aceleraría algo pero concentraría los secretos. No se toca.
- **Pruebas:** `backend/tests/test_buzon.py` (md5 del flujo: el audio publicado es idéntico al subido = copiado, no recodificado). Backend entero verde (1427).

## Sin publicar: el aleatorio de un álbum se queda dentro del álbum (2026-11-10)

- **Bug corregido: pulsar «Aleatorio» en un álbum podía reproducir canciones de otros álbumes.**
  - Web: el botón «Aleatorio» del álbum llamaba a `toggleShuffle()`, que solo conmutaba el aleatorio **global** sobre la cola que hubiera cargada (p. ej. toda la biblioteca). Ahora llama a `shufflePlayContext(contextId)`: activa el aleatorio y reproduce **solo las canciones de ese álbum** (la cola pasa a ser ese contexto), empezando en una pista al azar. `js/app.js`, `js/views/collection.js`.
  - APK: el álbum ya reproducía con la cola acotada (`playAt`), pero no tenía botón propio de aleatorio. Se añade uno (`collection-shuffle`) para paridad con la web: carga el álbum como cola y baraja dentro (`lib/ui/collection_page.dart`).
  - Siguiente/anterior y el aleatorio siguen operando sobre esa cola, así que nunca se cuelan otros álbumes. El aleatorio general de la biblioteca sigue igual.
- **Pruebas:** e2e web real en Chrome (`tests/web-e2e/funcional.e2e.mjs`: abrir álbum A con otra cosa sonando, pulsar aleatorio → suena una canción de A y A es el contexto) y widget en la APK (`test/album_shuffle_test.dart`: la cola queda exactamente con las canciones del álbum). Suites verdes (web-unit 904, móvil + e2e del caso).

## Sin publicar: la descarga de YouTube en la APK es persistente y se reanuda sola (2026-11-10)

- **APK, la descarga de YouTube ya no se pierde al cerrar la app** ([ADR-0039](docs/decisions/ADR-0039-descarga-youtube-persistente.md)):
  - Antes, si Android mataba el proceso a media descarga (al mandar la app a segundo plano, o bajo presión de memoria), la importación desaparecía «como si nunca hubiera pasado» y nada la reanudaba. La mitad de «subir» ya era persistente; el hueco estaba en la de «importar» (convertir + descargar el WAV).
  - Ahora las importaciones en curso se guardan en `biblioteca-local/importaciones-youtube` (`lib/youtube_imports_store.dart`) y, al abrir la app, `home_shell` las reanuda (`youtubeDownloads.restore`) hasta entregarlas a la cola de subidas, que las publica.
  - El cambio de pestaña NO era la causa (las pestañas mantienen su estado); la causa era el cierre del proceso sin persistencia.
  - Sin servicio en primer plano nuevo: con la app abierta termina al momento; si el sistema la cierra en segundo plano, se completa al reabrir. APK 1.2.7+11.
- **Pruebas:** `test/youtube_imports_store_test.dart` y `test/youtube_background_download_test.dart`. Suite de móvil entera verde (595). Pendiente de verificar en un dispositivo real que, tras un cierre, la canción acaba apareciendo en Tu biblioteca.

## Sin publicar: el visor de YouTube en Netlify ahora y en Vercel al volver (2026-11-10)

- **El visor de YouTube** («En YouTube» del buscador y «Homeostasia») vuelve a funcionar con Vercel bloqueado ([ADR-0038](docs/decisions/ADR-0038-youtube-en-netlify-con-failover.md)), repartido por capacidad:
  - **El Worker ejecuta `convert`, `status` y `download`** (proxies `fetch` puros al conversor): dejan de depender de Vercel/Netlify, no gastan Fast Origin Transfer y la descarga del WAV no choca con el límite de 10 s de Netlify.
  - **Netlify ejecuta `search` y `playlist`** como funciones propias (`netlify/functions/youtube-*.mjs`), con el mismo núcleo que Vercel. `youtube-dl-exec` va externo y sin el binario: la ruta HTML cubre el caso normal; con Vercel de vuelta, respaldo completo.
  - **El Worker reenvía `search`/`playlist`** a `YOUTUBE_UPSTREAMS` (por defecto Vercel y luego Netlify) y usa el primero **en pie**: un 2xx (aunque no lleve la cabecera-marca `X-Reminiscencia-Youtube`) o un error con la marca; el 402 de Vercel pausado, o un error sin la marca, = caída (se recuerda unos minutos). Vercel pausado → pasa a Netlify. **Cuando Vercel se desbloquee (2026-12-07) vuelve a usarse solo, aunque sirva el código anterior sin la marca** (un 200 basta para considerarlo en pie).
- `netlify.toml`: funciones para `search`/`playlist`, redirección al Worker de `convert`/`status`/`download`, y la regla `ignore` también cubre `netlify/functions` y `frontend/web/server`.
- **Pruebas:** `tests/web-unit/worker.test.mjs` (nativo + failover + memoria de caídos) y `tests/web-unit/netlify.test.mjs` (funciones, redirecciones, `YOUTUBE_UPSTREAMS`). Suite web verde (902).

## Sin publicar: segunda dirección de la web en Netlify (2026-11-10, rama `feature/web-en-netlify`)

- **https://reminiscencia.netlify.app**, mientras Vercel está bloqueado ([ADR-0037](docs/decisions/ADR-0037-web-en-netlify.md)):
  - Netlify sirve solo los ficheros de la web.
  - Los datos y las portadas se piden al Worker (siempre al día), el audio se redirige al Worker, el API se llama directamente en el Worker (CORS) y `/api/youtube/*` pasa por el Worker hacia Vercel.
  - Sin funciones ni variables de entorno en Netlify.
- `netlify.toml` (nuevo, en la raíz):
  - publica `frontend/web` con la misma lista de exclusiones que Cloudflare (`.assetsignore`);
  - solo despliega si cambia el código de la web, para que los commits del buzón no gasten los 300 créditos mensuales del plan gratuito (15 por despliegue de producción).
- `worker/wrangler.toml`: `ALLOWED_ORIGINS` admite el origen de Netlify.
- **Panel de Netlify** (por la API): el sitio pasa a llamarse `reminiscencia`, la producción es pública (antes pedía iniciar sesión en Netlify) y se permiten los despliegues de esta rama.
- Vercel no cambia.
- **Pruebas:** `tests/web-unit/netlify.test.mjs`. En producción (2026-11-10), el comprobador da 620 OK contra Netlify y Chrome reproduce, descarga y suena sin conexión.

## Sin publicar: apertura propia y reproductor estable (2026-11-10, rama `feature/estabilidad-apk`)

- **APK, cierres tras 30–40 minutos** ([ADR-0036](docs/decisions/ADR-0036-estabilidad-del-reproductor.md)):
  - La causa: una llamada en segundo plano sacaba el servicio de primer plano y Android 12+ no le dejaba volver, así que el sistema acababa matando la app.
  - Ahora una llamada para la música sin salir de primer plano y, al colgar, sigue sola.
  - La recuperación de errores no se ejecutaba nunca (just_audio 0.10 da los errores por `errorStream`). Ahora prueba el fichero, otra dirección del audio o la siguiente canción que pueda sonar, y las órdenes ya no se quedan colgadas.
  - Tras 15 minutos sin sonar se cierran el servicio y la notificación.
- **APK, canción fantasma al abrir:** ya no se carga la biblioteca entera como cola al arrancar. No hay nada cargado hasta tocar una canción, la cola empieza por la tocada (también sin conexión) y parar deja el reproductor vacío.
- **Canciones guardadas:**
  - En la APK suenan siempre desde el fichero, también las guardadas después de empezar la cola.
  - Una descarga cortada a medias ya no se da por buena (`Content-Length`).
  - En la web, el service worker ya las servía sin red; ahora además se pide almacenamiento persistente con prueba.
- **Red colgada:** en la web y en la APK, una canción transmitida que se queda 15 s sin datos se reintenta una vez desde el mismo punto y después pasa a la siguiente con aviso.
- **Web, versión nueva:** con una canción cargada ya no se recarga sola; avisa «Hay una versión nueva de Reminiscencia.» con «Recargar». Las preferencias del reproductor solo se guardan al cambiar. `SHELL_VERSION = 34`.
- **APK, pantalla de apertura propia** ([ADR-0035](docs/decisions/ADR-0035-pantalla-de-apertura.md)):
  - Sustituye a la foto: emblema y nombre vectoriales sobre `#121212`, generados por `scripts/splash/generar_splash.py`.
  - Usa la caja de Android 12+ y la misma composición en versiones anteriores.
  - Sin fotograma blanco en modo claro.
- **APK, registro de errores** en `files/registro/` (`lib/error_log.dart`) y un solo cliente HTTP para YouTube.
- APK 1.2.6+10.
- **Pruebas:**
  - Flutter 585 (nuevas: el handler real con just_audio simulado, el registro de errores y las descargas cortadas); `flutter analyze` sin avisos.
  - Web: 890 unitarias y 218 de extremo a extremo (nuevas en `estabilidad.e2e.mjs`).
  - Backend: 1426 (12 nuevas de la pantalla de apertura en `test_splash.py`).
  - En el emulador (Android 15): 5 arranques en frío, 3 llamadas con `am kill`, modo avión, descargas mientras suena y 50 minutos seguidos sin crecer la memoria (113–125 MB) ni los hilos o descriptores.
  - Sin probar en un teléfono real.

## Sin publicar: la web en Cloudflare (2026-11-08, rama `feature/web-en-cloudflare`)

- **Motivo:** Vercel ha bloqueado el equipo Hobby (HTTP 402 `DEPLOYMENT_DISABLED`) hasta el 2026-12-07. Se mueve a Cloudflare todo lo que se puede tal como está, sin funciones nuevas ([ADR-0034](docs/decisions/ADR-0034-web-en-cloudflare.md)).
- **Un solo dominio, https://reminiscencia.cometia.es:** el Worker `reminiscencia-api` sirve también la web estática (`[assets]` de `worker/wrangler.toml`, con `run_worker_first` solo para `/api/*` y `/audio/*`). Sigue en `workers.dev` para las APK instaladas.
- Se publica solo la web: `frontend/web/.assetsignore` deja fuera las funciones de Vercel, `server/`, `package.json` y `vercel.json`. La CSP de `vercel.json` pasa también a `frontend/web/_headers`.
- **YouTube sigue en Vercel:** el Worker reenvía `/api/youtube/*` tal cual a https://reminiscencia.vercel.app. Mientras dure el bloqueo, «En YouTube» y Homeostasia fallan.
- **Direcciones:** `WORKER_API_BASE` de la web, `kLibraryBase`, `kWorkerApiBase` y `kEmbedOrigin` de la APK y la redirección y la CSP de `vercel.json` pasan al dominio propio. El Worker admite ese origen con CORS (y sigue admitiendo `vercel.app`). `scripts/smoke_produccion.mjs` comprueba por defecto el dominio propio.
- **Despliegue continuo:** Cloudflare Workers Builds despliega con cada push a `main` (se configura en el panel; pasos en el ADR). Sin workflows ni secretos nuevos en GitHub.
- `SHELL_VERSION = 33`; APK 1.2.5+9.
- **Pruebas:** web 873 unitarias (nuevas: web estática, reenvío de YouTube con un Vercel simulado, CORS del dominio propio, `_headers`, `wrangler.toml` y `.assetsignore`) y 214 de extremo a extremo; Flutter 554; `flutter analyze` sin avisos; backend 1414 de 1415 (falla `test_the_real_catalog_cleans_once_and_then_nothing`, ya fallaba en `main`: el catálogo ya se limpió con la incidencia #58). Siguen sin tocar producción: Chrome de las E2E tampoco resuelve `cometia.es`, `vercel.app` ni `api.github.com`, y las de Flutter mandan esos nombres a un proxy inexistente.

## Sin publicar: descargas y subidas en el móvil (2026-11-07, rama `feature/descargas-movil`)

- **Escuchar sin conexión, más rápido** ([ADR-0033](docs/decisions/ADR-0033-descargas-y-subidas-en-movil.md)):
  - La web y la APK bajan 4 canciones a la vez y no vuelven a bajar lo que ya está guardado.
  - El progreso se ve así: «Descargando 3 de 8 · 2,4 MB». Pulsando el anillo se cancela, y lo ya guardado se queda.
  - En la web, la descarga sigue al cambiar de pantalla y tras recargar la página (`js/offline-downloads.js`, `reminiscencia.descargas`).
  - Medido en la web: un álbum de 8 canciones pasa de 5,4 s a 1,8 s.
- **Arreglos visuales en el teléfono:**
  - La barra de acciones del álbum ya no se sale ni se monta a 320–360 px.
  - La línea de progreso no mueve la tabla.
  - Los metadatos ya no se parten.
  - En la APK, el saludo de Inicio ya no salta al descargar.
- **Subir canciones:**
  - Los estados pasan a «Esperando para subir» y «Subiendo…», en vez de «Subiendo… 0 %».
  - «Reintentar» va debajo del texto.
  - En el teléfono, «Publicándose N canciones» aparece en Tu biblioteca.
  - La hoja respeta la barra de gestos.
  - En la APK se pueden elegir más archivos y reintentar mientras otros se suben (cola de tandas).
  - El panel ya no repinta toda la biblioteca en cada trozo.
- `SHELL_VERSION = 32`.
- **Pruebas:** backend 1415; web 863 unitarias y 213 de extremo a extremo (nuevas: `movil.e2e.mjs` y 3 pantallas de accesibilidad); Flutter 552; `flutter analyze` y `actionlint` sin avisos. Comprobado que no tocan producción.

## Sin publicar: títulos limpios (2026-11-06, rama `feature/titulos-limpios`)

- **Títulos limpios** ([ADR-0032](docs/decisions/ADR-0032-titulos-limpios.md)): las canciones nuevas del buzón entran limpias.
  - Sin las etiquetas de YouTube («(Official Video)», «(Letra)», «[HD]»…) ni lo que va detrás.
  - Sin número de pista.
  - Con «Artista - Título» separado en artista y título.
  - Los títulos escritos enteros en mayúsculas pasan a formato normal.
- **Canales de YouTube como artista** (con VEVO, Music, Archivos, TV…, o nombres de letras y cifras): el artista real sale de «Artista - Título», y el sufijo VEVO se quita.
- **Dónde está la regla:** en `backend/sonidos/titulos.py`, con casos en `tests/contrato/titulos.json`.
- **Operación nueva `clean_titles`:** limpia todas las canciones, o las indicadas en `song_ids` (de 1 a 100). Es atómica e idempotente, y también se puede pedir por `/api/editar`. Para ver antes qué cambiaría: `scripts/vista_previa_titulos.py`. A 2026-11-06 cambiarían 77 de 305 canciones.
- **Aviso de duplicado:** reconoce «Artista - Título.mp3» frente a la canción ya limpia, en la web, la APK y el buzón. `SHELL_VERSION = 31`.
- **Pruebas:** backend 1415; web 850 unitarias y 200 de extremo a extremo; Flutter 534; `flutter analyze` y `actionlint` sin avisos. Comprobado que no tocan producción.

## Sin publicar: el audio por el Worker de Cloudflare (2026-11-06, rama `feature/audio-por-worker`)

- **Audio público por el Worker** ([ADR-0031](docs/decisions/ADR-0031-audio-por-el-worker.md)): `GET`/`HEAD /audio/<id>.opus` desde el bucket público por binding, con rangos (206 y 416), ETag y 304, y caché de un año. Así desaparece el límite de velocidad de `r2.dev`, sin necesidad de dominio propio.
- **Web:** el service worker pide el audio al Worker; si falla, a `r2.dev`, y si también falla, al propio origen. `vercel.json` redirige `/audio/:file` al Worker y la CSP `media-src` lo admite. `SHELL_VERSION = 30`.
- **APK:** el audio va por el Worker (`ApiRoutes.audioBase`, derivado de `kWorkerApiBase`), con `r2.dev` y la web de respaldo tanto al descargar como al escuchar sin descargar. `kAudioBase` pasa a llamarse `kR2AudioBase`.
- **`scripts/smoke_produccion.mjs`:** opción `--concurrencia=N` (6 por defecto), comprobación de un rango e informe de cuánto audio sirve el Worker; pruebas nuevas en `tests/web-unit/smoke-produccion.test.mjs`. El Chrome de las pruebas E2E no resuelve `*.workers.dev`.
- Pruebas: backend 1118; web 838 unitarias y 200 de extremo a extremo; Flutter 532; `flutter analyze` y `actionlint` sin avisos. Comprobado que la ejecución de las pruebas no tocó producción.

## Sin publicar: Worker de Cloudflare, portadas al instante y subida rápida (2026-11-06, rama `feature/plataforma-2`)

- **Worker de Cloudflare `reminiscencia-api`** ([ADR-0029](docs/decisions/ADR-0029-worker-cloudflare-y-portadas.md)), en `worker/` y todavía sin desplegar:
  - tiene las mismas rutas que Vercel: `/api/subir` (con trozos de 32 MB), `/api/editar`, `/api/portada`, `/api/portadas` y `/api/salud`;
  - accede a los buckets por binding, sin claves, y solo admite CORS desde la web;
  - comparte el código con Vercel en `frontend/web/server/upload-core.js` y `edit-core.js`.
- **Dirección del API:** una sola constante por plataforma, `js/api-config.js` en la web y `lib/api_config.dart` en la APK. Vacía significa Vercel, y si el Worker no responde se repite en Vercel automáticamente.
- **Portadas al instante, sin GitHub:**
  - van al bucket público como `portadas/<id>-<hash>.jpg`, con el índice `portadas/indice.json` escrito con condición;
  - la web y la APK superponen el índice al catálogo, y una portada pendiente se confirma en segundos;
  - para migrar las existentes: `scripts/migrar_portadas_r2.mjs` y el workflow `migrar-portadas.yml`.
- **Subida rápida** ([ADR-0030](docs/decisions/ADR-0030-subida-rapida.md)):
  - una ejecución de `buzon` publica todo lo pendiente, por orden de llegada, y cataloga en el orden de la cola de quien subió (UUID v7); las ejecuciones siguientes sin trabajo terminan tras `recoger`;
  - checkout parcial (sparse) en `recoger` y `procesar`; `procesar` sin `pip install`; ffmpeg desde una caché de `.deb` comprobada; apt sin silenciar errores;
  - la web y la APK convierten el siguiente archivo mientras envían el anterior, y envían hasta dos a la vez;
  - 20 canciones hasta publicar la última: de unos 50 min a unos 3–5 min más el tiempo de envío.
- `sonidos.entrada.MAX_PART_BYTES` pasa a 32 MiB, y la CSP admite el bucket y `*.workers.dev`.
- `SHELL_VERSION = 28`.
- Pruebas sobre la rama integrada:
  - backend 1118;
  - web 818 unitarias y 198 de extremo a extremo;
  - Flutter 526;
  - `flutter analyze` y `actionlint` sin avisos; `wrangler deploy --dry-run` empaqueta en 59 KB.

## Sin publicar: mejoras de plataforma (2026-11-05, rama `feature/mejoras-plataforma`)

- **Todo el audio en R2** ([ADR-0024](docs/decisions/ADR-0024-audio-privado-en-r2.md)):
  - el bucket privado es la fuente de verdad de todo el audio; `publicar` sube allí el audio nuevo y copia al público, desde local o desde el privado, el de las canciones públicas, y se detiene si a una pública le falta audio;
  - `/api/subir` guarda los trozos en el bucket privado (`entrada/<UUID>/`, sin sobrescribir) y lanza `buzon.yml` con un `repository_dispatch`; ya no hace commits en `main`. El contrato no cambia para la web ni la APK;
  - job nuevo `recoger` (credenciales de R2, sin token); `procesar` sigue sin secretos; `publicar` borra lo recogido tras el push;
  - migración única con el workflow manual `migrar-audio-privado.yml`. Después, `feature/audio-fuera-de-git` saca `audio-library/audio/` de Git, lo añade a `.gitignore` y retira la migración. El historial no encoge;
  - firma SigV4 en Node comprobada con los mismos vectores que la de Python, incluido el ejemplo oficial de AWS. Las E2E usan un Opus de prueba de 16 KB (`tests/fixtures/tono-prueba.opus`).
- **`publicar` robusto** ([ADR-0025](docs/decisions/ADR-0025-publicar-robusto.md)):
  - ya no falla si `main` avanzó sin tocar la biblioteca: aplica el paquete sobre el HEAD nuevo cuando la base es un antecesor y nada nuevo toca el paquete, el catálogo, el audio, las portadas ni la parte pública;
  - «Subir a main» rebasa y reintenta hasta tres veces con la misma regla;
  - antes fallaron así 21 ejecuciones de `buzon` y 7 de `biblioteca`, y otras 2 por push rechazado.
- **Álbumes** ([ADR-0026](docs/decisions/ADR-0026-albumes-orden-seleccion-duplicados.md)), igual en la web y la APK:
  - «Seleccionar» con «Quitar del álbum» y «Mover a otro álbum», una sola petición `move_songs` por acción;
  - «Ordenar canciones», que envía una sola petición `order_album` (de 1 a 190, atómica, con la lista exacta del álbum);
  - número de pista `track`: cada canción con álbum tiene uno, de 1 a n; al entrar recibe el siguiente y al salir se renumeran las demás; el catálogo se migra solo en la primera escritura;
  - aviso de posible duplicado al subir (título normalizado y duración a ±2 s, o el mismo artista si falta la duración), con la regla común en `tests/contrato/duplicados.json`; el buzón avisa con `::warning`, sin bloquear.
- **Contrato común y una sola búsqueda** ([ADR-0028](docs/decisions/ADR-0028-contrato-comun-y-busqueda.md)):
  - `tests/contrato/peticiones.json`: 111 casos de organize, 18 incidencias completas, límites, espacios e ids; lo ejecutan pytest, `node --test` y `flutter test`, y pytest comprueba que el backend acepta el cuerpo exacto que generan la web y la APK;
  - corregido hacia el backend: la web aceptaba `edit_folder` sin `name`; la APK limitaba el artista de una canción a 80 caracteres (son 200); la web y la APK rechazaban textos con un tabulador o un salto al final que el backend acepta; la web envía ahora el payload normalizado;
  - una sola regla de búsqueda en la web y la APK (DESIGN §9.1, `tests/contrato/busqueda.json`): todas las palabras, sin mayúsculas, tildes ni signos, por el principio de la palabra; una errata en palabras de 4 letras o más, nunca en números; orden por relevancia. «Añadir canciones» deja de ser estricto, y el buscador de la APK busca también por álbum. `fuzzyScore` se sustituye por `searchRank` y `searchScore`.
- **Ediciones pendientes** ([ADR-0027](docs/decisions/ADR-0027-ediciones-pendientes.md)), igual en la web y la APK:
  - cada cambio enviado a `/api/editar` queda **pendiente**, con su número de incidencia. Se guarda en el localStorage `reminiscencia.ediciones` de la web y en `biblioteca-local/ediciones_pendientes.json` de la APK;
  - **se ve al momento** encima del catálogo real, con la marca «Pendiente» en texto: títulos, artistas, canciones que entran o salen de un álbum, orden nuevo, nombre y artista del álbum y portada nueva. Crear un álbum aparece en la lista de cambios pendientes;
  - **se confirma** cuando el catálogo lo refleja («Ya está guardado: «X».»);
  - **se deshace con aviso** si la incidencia acaba con la etiqueta `error`, o si pasan 30 minutos sin confirmarse teniendo conexión («No se ha podido guardar «X». Inténtalo de nuevo.»). La lista de Tu biblioteca ofrece «Reintentar» y «Descartar». Sin conexión no caduca;
  - lo que ya está pendiente no se reenvía («Ya está pendiente»);
  - `GET /api/editar?incidencia=N` devuelve el estado (`abierta`, `cerrada` o `error`), con el token del servidor, el número validado estrictamente y solo para incidencias de edición;
  - reglas comunes en `tests/contrato/ediciones-pendientes.json`.
- **CI fiable:**
  - `android.yml` analiza, prueba y compila el APK de depuración con cada push a `main` y cada pull request que toque `mobile/`, `scripts/android/` o el workflow; antes solo se lanzaba a mano o con etiqueta. `backend.yml` ya no ejecuta Flutter, que repetía en cada subida;
  - pruebas estables: los gestores de subidas de la APK y de la web tienen `idle()` para esperar el trabajo en segundo plano, en vez de dormir un tiempo fijo (con carga, 22 fallos de 40 antes y 0 de 40 después);
  - `.github/actionlint.yaml` ignora solo el aviso de `concurrency.queue`, que es válido en GitHub desde 2026-05-07; además se quita una variable sin usar (SC2034).
- `SHELL_VERSION = 27`.
- Pruebas sobre la rama integrada: backend 1097; web 754 unitarias y 194 de extremo a extremo; Flutter 495; `flutter analyze` y `actionlint` sin avisos.

## Sin publicar: el audio público solo en R2 y reintento del streaming en la APK (2026-11-05, rama `feature/audio-solo-r2`)

- Fase 3 de [ADR-0020](docs/decisions/ADR-0020-audio-en-r2.md): la web ya no lleva audio. Se borra `frontend/web/audio/` (205 canciones, unos 347 MB, ya comprobadas en R2 con el mismo tamaño) y `publish.py` deja de copiarlo; cada canción ocupa ahora una sola copia en el repositorio (`audio-library/audio/`).
- `buzon.yml` y `biblioteca.yml`: el job `publicar` ejecuta `sync_r2.py --aplicar --borrar-sobrantes` antes de subir a main, así una canción nunca aparece en la web sin su audio y una despublicada se borra del bucket. Si R2 falla, no se sube nada. Nunca vacía el bucket.
- `sync_r2.py` toma las canciones públicas de `data/songs.json` y su audio de `audio-library/audio/`, y usa un cliente S3 propio con firma SigV4 (sin boto3): ningún paso con credenciales instala paquetes. Firma comprobada con el ejemplo oficial de AWS y, en local, idéntica a botocore.
- `vercel.json`: redirección temporal de `/audio/:file` a R2 (primera visita sin service worker, respaldo del service worker y de la APK); se quita la cabecera del tipo del audio, que ya no sirve Vercel.
- APK: si una canción en streaming falla desde R2, se reintenta una vez desde la web antes de pasar a la siguiente (`shouldRetryFromFallback`, `_retryFromFallback`).
- Pruebas: backend 756, web 458 unitarias y 148 de extremo a extremo (los audios de prueba salen de `audio-library/audio/`), Flutter 260 y `flutter analyze` sin avisos.
## Sin publicar: quitar canciones de un álbum y añadir varias con buscador (2026-11-05, rama `feature/albumes-quitar-y-buscar`)

- Web y APK, con el mismo comportamiento ([ADR-0023](docs/decisions/ADR-0023-canciones-de-un-album.md)):
  - **«Quitar de este álbum»:** está en el menú de cada canción, solo dentro de su álbum. Pide confirmación y envía `edit_song` con `folder_id: null`. La canción y su audio siguen en la biblioteca.
  - **«Añadir canciones» en un álbum:**
    - buscador sin distinguir acentos ni mayúsculas, por título, artista y álbum actual;
    - casillas para elegir varias, que se mantienen al cambiar la búsqueda;
    - botón «Añadir (N)», hasta 100 canciones;
    - se envía una sola petición.
  - La web no tenía esta opción; la APK la tenía sin buscador y con una petición por canción.
- **Operación nueva `move_songs`** (`{"op":"move_songs","song_ids":[…],"folder_id":…|null}`, de 1 a 100 canciones):
  - es atómica: o se mueven todas o ninguna;
  - una sola incidencia y un solo commit, en vez de una por canción, que fallaban si main cambiaba entre `procesar` y `publicar`;
  - la validan con las mismas reglas el backend (`issue_request.py`, `ci_library.py`), la web (`incidencias.js`, `/api/editar`) y la APK (`LibraryRequest.moveSongs`);
  - se ha comprobado que el backend acepta tal cual la petición que generan la web y la APK.
- `SHELL_VERSION = 25`.
- Pruebas:
  - backend: 748;
  - web: 465 unitarias y 158 de extremo a extremo, con dos pantallas nuevas de accesibilidad sin fallos;
  - Flutter: 267, y `flutter analyze` sin avisos.

## Sin publicar: «Escuchar» por Dart y apt con reintentos (2026-11-05)

- APK: el audio de YouTube lo descarga Dart por rangos y se lo sirve al reproductor en local (`YoutubeAudioSource`).
- APK, causa real del «Source error» al pulsar «Escuchar»: para algunos vídeos (p. ej. con `gcr` en la URL) YouTube solo sirve el primer ~1 MiB sin PO token y responde 403 después; no era la IP. Ahora el resolvedor comprueba que el audio se pueda leer hasta el final y, si no, «Escuchar» abre el reproductor incrustado de YouTube en un `WebView` (`youtube_embed.dart`, `ui/youtube_embed_dock.dart`), igual que la web. La descarga empieza a la vez y no bloquea la escucha. Probado en emulador Android 15: suena y sigue sonando al cambiar de pestaña.
- Workflows `buzon` y `biblioteca`: «Instalar ffmpeg» con tres intentos y límite de tiempo; un `apt` colgado ya no bloquea la cola de publicación.

# CHANGELOG

## Sin publicar: buscar en YouTube desde el buscador (2026-11-05)

- Si la canción no está en la biblioteca, Buscar la busca en YouTube y ofrece **Escuchar** (suena al momento y empieza la descarga) y **Descargar** (mismo flujo que pegar la URL en Homeostasia). Si hay coincidencias en la biblioteca, solo aparece el botón «Buscar en YouTube» ([ADR-0021](docs/decisions/ADR-0021-buscar-en-youtube.md)).
- Servidor: `GET /api/youtube/search` (HTML de YouTube y, de respaldo, `yt-dlp`). Web: `js/youtube-search.js`, `js/views/youtube-search.js` y `importYoutubeVideo`; la CSP añade `frame-src` de `youtube-nocookie.com`; `SHELL_VERSION = 21`. APK: `YoutubeImporter.search`, `lib/youtube_stream.dart` (`youtube_explode_dart`), `PlaybackPort.playStream` y `lib/ui/youtube_results.dart`. Escuchar en la APK está pendiente de probar en un móvil real.
- Búsqueda tolerante a erratas («kid keo» encuentra «Kidd Keo») y campo «Buscar en esta colección» en «Todas las canciones», álbumes y listas con 6 canciones o más, igual en web (`fuzzyScore`, `filterSongs` en `js/catalog.js`) y APK (`lib/fuzzy_search.dart`).
- Las descargas de YouTube sin artista en los metadatos usan el canal del resultado (web `fallbackArtist`, APK `result.artist`).
- Causa probable de las canciones que se cortaban: el arreglo del panel `.yt-dock` no subió `SHELL_VERSION`, así que el navegador siguió sirviendo el JS viejo una carga más. Ahora `SHELL_VERSION = 22` y, cuando llega una versión nueva, `pwa.js` espera a que no suene nada (audio ni vídeo de «Escuchar») antes de recargar. Pruebas nuevas: el iframe es el mismo tras abrirse la hoja y publicarse (e2e) y una sincronización con canción nueva no corta un stream de YouTube (APK).
- Icono nuevo (chica anime con cascos escuchando música) para la APK y la PWA. `scripts/android/make_icon.py` y `scripts/web/make_icons.py` ahora reducen el maestro `scripts/android/icon_1024.png` con Pillow; `SHELL_VERSION = 23`.
- Descargas de YouTube: un registro «en cola» de otra sesión ya no hace que el buscador diga «ya se había descargado» sin que la canción esté en la biblioteca; se vuelve a descargar y el servidor reconoce lo ya publicado.
- APK: «Escuchar» de YouTube prueba los clientes `android`, `androidVr` y `mweb` (YouTube pedía «confirma que no eres un bot» al único que se usaba) y envía a la URL el User-Agent del cliente que la generó (sin él, `Source error`). La tarjeta de descarga ya no marca «En cola» si la subida falla y enseña el motivo. `SharedUploader.upload` serializa las subidas: varias descargas a la vez ya no lanzan FFmpeg en paralelo («No se pudo convertir este archivo a Opus»). Pendiente de confirmar en el móvil.
- APK: la sincronización con «Guardar para escuchar sin conexión» descarga también con datos móviles (antes solo Wi-Fi); se retira `NetworkInfo`.
- APK, causa raíz de «No se pudo convertir este archivo a Opus»: el paquete `ffmpeg_kit_flutter_new_min` no incluye libopus (solo el codificador experimental `opus`), así que `-c:a libopus` fallaba siempre en el teléfono. Ahora se usa `ffmpeg_kit_flutter_new_audio` (`--enable-libopus`). Probado de extremo a extremo en un emulador Android 15: buscar → Escuchar (suena) → descarga → conversión a Opus → subida → «Publicándose…».
- APK: «Editar detalles», «Añadir a un álbum», «Crear álbum» y «Cambiar portada» se guardan con `POST /api/editar` (ADR-0022), sin abrir GitHub; la portada se recorta a 640 px en el teléfono.
- Web: las mismas ediciones y la portada se guardan desde la hoja con «Guardar» (`js/edit-remote.js`, `api/editar.js`), `SHELL_VERSION` 24.
- Pruebas: web unitarias 457, e2e 147, Flutter 252.
- Web: el reproductor de YouTube de «Escuchar» vive en un panel fijo (`.yt-dock`) fuera de los resultados; ya no se corta cuando se repinta el buscador (p. ej. al abrirse «Subir canciones» al empezar la descarga).
- `buzon.yml` y `biblioteca.yml`: ffmpeg se instala sin `apt-get update` ni paquetes recomendados (con reintento si falla), unos 20 s menos por publicación.

## Sin publicar: cierre de la música y CSP (2026-11-05)

- Web: `media-src` de la CSP admite el bucket de R2 (solo estaba en `connect-src` y el navegador bloqueaba el audio).
- APK: al quitar la app de recientes, `SonidosAudioHandler.onTaskRemoved` para la música y cierra el servicio y la notificación (antes seguía sonando). Pruebas Flutter: 233.

## Sin publicar: buzón más rápido y R2 preparado (2026-11-05)

- Causa de las subidas atascadas: GitHub Actions dejó de arrancar jobs por el límite de minutos de un repositorio privado; el repositorio pasó a público y se relanzó `buzon` (188 canciones).
- `buzon.yml`: el job `autorizar` mira si queda algo en el buzón de `main` (archivos y manifiestos de partes). Los runs que llegan con el buzón ya vacío (cada subida lanza uno, pero el primero procesa todo) omiten `procesar` y `publicar`. Si no puede leer `main`, procesa.
- R2 activo en parte ([ADR-0020](docs/decisions/ADR-0020-audio-en-r2.md)): bucket público con CORS y las 188 canciones subidas con `scripts/sync_r2.py`; el workflow `r2.yml` copia el audio nuevo cuando terminan `buzon` o `biblioteca`; la APK descarga el audio de R2 con Vercel de respaldo (pruebas Flutter: 232). La web también: su service worker pide `/audio/<id>.opus` a R2 y, si falla, al propio origen (`SHELL_VERSION = 20`; la CSP añade solo el bucket a `connect-src`). El audio sigue en Vercel como respaldo.

## Sin publicar: descarga automática en Wi-Fi (2026-11-05)

- APK: «Sin conexión» viene activado por defecto (`biblioteca.sinConexion`, desactivable): con Wi-Fi o cable se descargan todas las canciones y las nuevas en cada sincronización; con datos no se descarga nada, pero lo guardado suena siempre, sin red.
- La descarga escribe a disco en streaming (sin cargar la canción en memoria), usa `.part` que se renombra al terminar (nunca quedan ficheros a medias), reintenta 3 veces y una canción rota ya no aborta las demás. Se guarda el Opus tal cual está publicado, sin copias ni duplicados, para ocupar lo mínimo. Pruebas Flutter: 231.

## Sin publicar: seguimiento de subidas pendientes (2026-11-04)

- «Tus subidas» ya no deja de comprobar una canción tras los primeros diez minutos: cambia a «Aún no aparece en la biblioteca; seguiremos comprobando» y revisa el catálogo cada minuto hasta encontrarla.
- Si se vuelve a importar una pista ya publicada desde la misma playlist, se reconoce por el ID estable del álbum, el título y el artista, y se indica «Ya estaba en la biblioteca» en vez de dejarla publicándose indefinidamente.
- Las lecturas de `songs.json` tienen un límite de 15 segundos para que una petición de red atascada no congele el seguimiento.
- La caché del shell de la web pasa a `SHELL_VERSION = 18`; las subidas antiguas guardadas en el navegador se conservan y vuelven a revisarse.
- Añadidas pruebas de publicación tardía, cancelación por timeout y detección de duplicados sin aceptar coincidencias de otro álbum o artista.
- Recibo por contenido: el id de una canción es `S` + los 16 primeros hexadecimales del SHA-256 de su Opus, así que web y APK calculan el id esperado y lo buscan en `songs.json`. Reconoce con exactitud lo que el buzón ya tenía (aunque el título sea otro) y lo que llegó aunque la respuesta se perdiera. Al abrir la app, una subida con error cuya canción ya está publicada (caso de «[HDLR LIVE] … Sudores Frios») se da por resuelta («Ya estaba en la biblioteca») y su copia local se sustituye por la pública. `SHELL_VERSION = 19`.
- APK: el mismo comportamiento (`upload_tracker.dart`): las pendientes siguen comprobándose pasados diez minutos con la app en primer plano y las pistas de playlist ya publicadas se reconocen por álbum, título y artista. Nueva dependencia directa `crypto` (ya era transitiva). Pruebas Flutter: 229 en verde; sin probar en dispositivo.

## Sin publicar: APK 1.2.4+8 (2026-11-04; web desplegada)

- La lectura de playlists completa el artista de cada vídeo desde las columnas de YouTube Music, también cuando `yt-dlp` devuelve correctamente los títulos.
- La web y la APK conservan álbum y artista por pista hasta el manifiesto de `/api/subir`; el buzón asigna el artista a cada canción, deriva el artista del álbum cuando todas las pistas coinciden y reutiliza el álbum estable por ID de playlist.
- `organize_youtube_playlist` repara en una única petición playlists ya publicadas, sin volver a convertir ni subir el audio.
- Los vídeos individuales y las subidas manuales siguen sin álbum. El flujo conserva la declaración de derechos y la publicación pública habituales.
- Añadidas pruebas de extracción y propagación de artistas, manifiesto, reparación del catálogo y compatibilidad web/Android. El workflow de reparación terminó correctamente y las siete canciones de «Nuestro desacato» aparecen en producción con el artista Desakato; el álbum también muestra ese artista. La APK está en `main`; no se ha publicado una release.

## 1.2.3 (2026-11-03)

- Recompilación de la APK con el importador de YouTube para vídeos individuales y playlists.

## Sin publicar: APK 1.2.4 (2026-11-03; web desplegada)

- Los vídeos individuales obtienen el título original de oEmbed; si no está disponible, prueban los metadatos de la página y `yt-dlp`. Si ninguna fuente lo devuelve, la API falla explícitamente en vez de convertir el ID en un título incorrecto. Desplegado en producción y verificado con «DESAKATO - Cada Vez (Videoclip Oficial)»; la entrada ya publicada se corrigió por la incidencia #28.
- Homeostasia queda dedicada a YouTube en la web y la APK; la subida manual continúa en «Subir canciones».
- Rediseñadas la tarjeta de Homeostasia y su formulario para dar más claridad a la importación.
- La caché de la web pasa a `SHELL_VERSION = 16`; la APK pasa a 1.2.4+7.
- Añadidas pruebas para extracción del título y para mantener separada la subida manual.

## 1.2.2 (2026-11-03)

- Homeostasia: acepta una URL individual de YouTube o una playlist; las playlists se convierten de cuatro en cuatro y también se procesa el último lote incompleto.
- Homeostasia: simplifica la hoja y elimina el texto informativo redundante.
- PWA: actualiza la versión de caché para que los navegadores existentes reciban estos cambios.

## 1.2.1 (2026-11-03)

- APK: espera a guardar el estado final de una subida antes de considerarla terminada, para que las subidas pendientes se recuperen correctamente al volver a abrir la app.

## Sin publicar: web y APK, botón «Homeostasia» (2026-11-03)

Pedido del propietario: un botón nuevo en «Crear», conectado con GitHub, con toda su lógica en un solo archivo.

### Añadido
- `js/views/homeostasia.js`: hoja «Homeostasia» que importa vídeos y playlists de YouTube. Los WAV entran en la misma cola que «Subir canciones» (`ctx.addUploads`): Opus en el navegador, trozos a `/api/subir` y el workflow `buzon` los publica. Muestra el resumen y «Ver el progreso» abre «Subir canciones».
- El importador usa `/api/youtube/playlist` y proxies del mismo origen para yttowav, limita a cuatro conversiones simultáneas, valida WAVs y permite reintentar fallos. Guarda `jobId`/traza por vídeo en `localStorage` y reanuda el mismo trabajo al volver a importar; una respuesta 404 limpia el identificador para un intento nuevo. «Detener seguimiento» o cerrar la hoja detiene las consultas del cliente, no la conversión externa. Para playlists se prefiere `yt-dlp` mediante `YTDLP_PATH` o `PATH`; si no está disponible, se prueban los respaldos de YouTube Music y HTML.
- Diagnóstico en producción: las consultas repetidas eran sondeos del mismo estado, no nuevas conversiones. Una prueba posterior completó conversión, descarga y publicación; el WAV pasó FFmpeg y el Opus se reprodujo en Chrome de escritorio. La reproducción en un Android físico sigue pendiente.
- Menú «Crear»: cuarta opción «Homeostasia». `SHELL_VERSION` pasa a 12.
- PWA: `SHELL_VERSION` pasa a 15 para que los navegadores sustituyan el módulo Homeostasia guardado en la caché.
- Prueba de extremo a extremo: un WAV elegido en «Homeostasia» llega a `/api/subir` en Ogg Opus y se publica.
- APK: botón «Homeostasia» rediseñado como tarjeta en «Tu biblioteca», junto a «Subir canciones», y hoja reorganizada para archivos y YouTube. Mantiene la cola compartida (`uploadShared`) y muestra el resumen.
- APK: Android persiste `jobId`/traza por vídeo en `SharedPreferences`, reanuda el trabajo tras cerrar la hoja o la app y permite detener el sondeo local. Un 404 descarta el trabajo vencido para que el siguiente intento cree otro; no se ha encontrado una ruta pública para cancelar conversiones en yttowav.

## Sin publicar: web, «Subir canciones» acepta archivos ZIP (2026-11-03)

Pedido del propietario: subir un álbum entero en un ZIP, o varios, mezclados con canciones sueltas.

### Cambiado
- «Elegir archivos» admite también `.zip`. El navegador lee cada ZIP y saca todas sus canciones de audio (WAV, MP3, M4A, FLAC, OGG y OPUS), también las de subcarpetas, y cada una sube con el flujo de siempre (conversión a Opus, trozos a `/api/subir` y pasos hasta «Publicada»). El título es el nombre del archivo dentro del ZIP, sin la ruta ni la extensión. Se ignoran las carpetas, `__MACOSX/`, lo oculto (empieza por «.») y lo que no es audio, y la hoja dice cuántos archivos se ignoraron.
- El ZIP no se sube nunca: solo se lee su directorio central y cada canción se descomprime cuando le toca, de una en una; el ZIP se suelta en cuanto cada canción está en GitHub. Sin límites de tamaño (orden del propietario). Las rutas del ZIP solo sirven para sacar el nombre base.
- En la hoja, cada ZIP es un grupo: «Álbum.zip: 12 canciones», lo ignorado y una fila por canción; el resumen general cuenta todas. Un ZIP dañado, en varias partes o sin canciones da un error claro en su fila (sin «Reintentar») y el resto sigue; una canción cifrada dentro del ZIP falla en su fila y las demás suben.
- `SHELL_VERSION` pasa a 11 (módulos nuevos en `SHELL_ASSETS`).

### Añadido
- `js/cuidador/zip.js`: lector mínimo de ZIP sin dependencias (directorio central, ZIP64, entradas «stored» y «deflate» con `DecompressionStream('deflate-raw')`, CRC-32, nombres en UTF-8, Info-ZIP Unicode o página de códigos 437). `js/cuidador/subida-zip.js`: la selección mezclada convertida en subidas con su grupo, y los textos y el agrupado de la hoja. En `subida-estado.js`, `addSources` y el grupo de cada subida (también en `localStorage`).
- Pruebas: `tests/web-unit/zip.test.mjs` (ZIP generados en la prueba: stored, deflate, subcarpetas, `__MACOSX`, ocultos, no-audio, ZIP64, página de códigos 437, cifrado y dañado) y `tests/web-unit/subida-zip.test.mjs` (selección mezclada, textos, agrupado y el gestor de una en una); de extremo a extremo, un ZIP con subcarpetas y `__MACOSX` junto a una canción suelta y un ZIP dañado, con la función y `songs.json` simulados, hasta «Publicada» (con axe-core).

## Sin publicar: APK, «Subir canciones» acepta archivos ZIP (2026-11-03)

Pedido del propietario. Sin probar en dispositivo.

### Añadido
- «Subir canciones» acepta también `.zip`, uno o varios y mezclados con canciones sueltas. El ZIP no se sube: la app lee su índice y saca cada canción de audio (WAV, MP3, M4A, FLAC, OGG u OPUS, también en subcarpetas), de una en una y justo antes de convertirla, que sigue el flujo de siempre (Opus, trozos a `/api/subir` y estados hasta «Publicada»). El título es el nombre del archivo dentro del ZIP, sin ruta ni extensión.
- Se descomprime a trozos, sin cargar el ZIP en memoria (probado con una entrada de 286 MB: unos 25 MB más de memoria), a `subida/zip/` en la carpeta temporal, con un nombre propio por canción: las rutas del ZIP nunca se usan para escribir (zip-slip). Cada copia se borra en cuanto se convierte, y la carpeta al terminar. Se comprueba el CRC de cada canción. Sin límites de tamaño; todo con la app abierta (un isolate de corta vida para no congelar la interfaz), sin trabajos en segundo plano.
- Se ignoran carpetas, `__MACOSX/`, ocultos y lo que no es audio, y se dice cuántos («Se ignoraron 3 archivos que no son canciones.»). Un ZIP dañado o con contraseña muestra su error y los demás siguen; una canción dañada dentro del ZIP queda con «Error» y las demás siguen.
- En «Tu biblioteca» cada ZIP es un grupo («Álbum.zip: 12 canciones») con una fila por canción, debajo del resumen general («0 de 12 publicadas»). El grupo se recuerda al volver a abrir la app.
- `lib/zip_audio.dart` y la dependencia directa `archive` (Dart puro, ya estaba como transitiva). Pruebas con ZIP generados en la prueba: subcarpetas, `__MACOSX`, ocultos, no-audio, dañado, cifrado, nombres con acentos y zip-slip (`test/zip_audio_test.dart`, `test/zip_upload_test.dart` y una prueba de interfaz en `test/app_structure_test.dart`).

## Sin publicar: el buzón acepta ZIP con canciones (2026-11-03)

Pedido del propietario: subir un álbum entero por la página de GitHub en un solo `.zip`.

### Añadido
- `sonidos.buzon`: un `.zip` del buzón se descomprime con `zipfile`, entrada a entrada, en un directorio temporal fuera del repositorio; cada canción (WAV, MP3, M4A, FLAC, OGG u Opus, también en subcarpetas) se convierte, se cataloga y se publica con la licencia del commit, y el ZIP se borra del buzón. El título es el nombre de su archivo sin ruta ni extensión.
- Seguridad: solo se usa el nombre base de cada entrada, copiada a un nombre fijo (protección zip-slip, rutas absolutas y `..`); se ignoran y se cuentan carpetas, `__MACOSX/`, ocultos, enlaces simbólicos, lo que no es un archivo y lo que no es audio. Un ZIP cifrado o dañado se rechaza entero con su motivo y se borra. Sin límite de tamaño (orden del propietario).
- Resultado y resumen del job: lista `zips` con las canciones de cada ZIP y lo ignorado.
- Pruebas: ZIP generados en la prueba (stored y deflate, subcarpetas, `__MACOSX`, no audio, zip-slip, dañado, cifrado, nombres raros y UTF-8 sin marca) con tonos sintéticos de ffmpeg, y el ciclo procesar, empaquetar y publicar. Suite de `backend/`: 715 pruebas en verde.

## Sin publicar: «Subir canciones» muestra cada paso hasta «Publicada» (2026-11-03; en `main`)

Pedido del propietario: la hoja se quedaba en «Subida: llegará a todos en un par de minutos» sin decir si la canción se había subido o publicado.

### Cambiado
- La hoja «Subir canciones» tiene una fila por archivo con icono, nombre (con elipsis; entero en `title`), el paso en texto y una barra: «En cola» → «Convirtiendo a Opus…» → «Subiendo… 45 %» (por trozos) → «Guardada en GitHub» → «Publicándose… (suele tardar 2–3 minutos)» → «Publicada» con «Reproducir», o «Error: <motivo>» con «Reintentar». Arriba, el resumen «2 de 3 publicadas». Se pueden elegir más archivos mientras se suben otros.
- «Publicada» es de verdad: tras guardarse en GitHub, la web lee `data/songs.json` cada 15 s (`cache: 'no-store'`) hasta que aparece una canción con un id que no estaba antes de subir y con ese título (o el que dio el buzón). Si pasan 10 minutos, queda pendiente de aparecer y se consulta cada minuto; una pista ya existente de una playlist se reconoce solo por el ID estable del álbum, el título y el artista.
- La canción sale en la biblioteca en cuanto termina la conversión: su Opus se guarda en este navegador, sale en «Tus subidas» (`#/subidas`), «Añadidas recientemente» y «Todas las canciones» con la etiqueta «Publicándose…» y se puede escuchar ya (`audio/L….opus`). Al publicarse se sustituye por la pública sin recargar ni cortar lo que suena (también en «Me gusta», las listas y la cola) y la copia se borra al dejar de sonar.
- Al cerrar la hoja, las subidas siguen: indicador «Publicándose 1 canción» al pie de «Tu biblioteca», aviso «“<título>” ya está en la biblioteca» y biblioteca al día sola. Las pendientes se guardan en `localStorage` (`reminiscencia.subidas`, con try/catch) y se siguen comprobando al volver; las cortadas a medias quedan con «Reintentar» (reenvía la copia local).
- Accesibilidad: región `aria-live` con cada cambio de paso, el paso siempre en texto (no solo color), foco a la fila al pulsar «Reintentar».
- El service worker pide `data/songs.json`, `folders.json` y `catalog.json` siempre a la red primero y sin caché HTTP (`cache: 'no-store'`); la copia guardada solo responde sin conexión. El arranque de la web los pide con `cache: 'no-cache'`.
- `SHELL_VERSION` pasa a 10 (9 en el commit del service worker; módulo nuevo `js/cuidador/subida-estado.js` en `SHELL_ASSETS`).

### Añadido
- `js/cuidador/subida-estado.js`: máquina de estados, textos, detección de la canción publicada, persistencia y gestor de subidas con dependencias inyectadas. `player.replaceTrack`, `library.replaceSong` y, en `subida-local.js`, `saveUploadCopy`, `readLocalBytes` y `markLocalPublished`.
- Pruebas: `tests/web-unit/subida-estado.test.mjs` (máquina de estados y `songs.json` simulado, también con un título que ya existía), el service worker sin copia vieja de los datos, `replaceTrack` y `replaceSong`; de extremo a extremo, el flujo con la función y `songs.json` simulados: publicada, error y reintento, cerrar la hoja con una subida en curso, la canción que suena desde la copia local y una captura con varios estados (con axe-core).

## Sin publicar: APK, estado de cada subida hasta que se publica (2026-11-03; en `main`)

Sin probar en dispositivo.

### Cambiado
- «Subir canciones» muestra en «Tu biblioteca» una fila por archivo con el nombre (truncado), el estado y una barra de progreso: «Convirtiendo a Opus…», «Subiendo… 45 %» (por trozos), «Guardada en GitHub», «Publicándose… (suele tardar 2–3 minutos)» y «Publicada» con «Reproducir», o «Error: <motivo>» con «Reintentar». Arriba, el resumen («2 de 3 publicadas»). Sustituye al diálogo de resultados.
- En cuanto termina la conversión, la canción aparece en «Todas las canciones» y en «Añadidas recientemente» con el título del archivo sin extensión y «Publicándose…», y suena desde su copia Opus local. Si la subida falla, queda con «Error» y «Reintentar», que reenvía el mismo Opus sin convertir de nuevo.
- Publicada de verdad: tras guardarse en GitHub, la app lee `data/songs.json` cada 20 s hasta que aparece una canción nueva (un id que no estaba antes de subir) con ese título, como mucho 10 minutos y solo con la app en primer plano (sin temporizadores ni peticiones en segundo plano; al volver se comprueba enseguida). Si se pasa, «Sigue procesándose; aparecerá en la biblioteca cuando termine», y la reconoce la siguiente sincronización normal. Al publicarse, la biblioteca se sincroniza sola, sale un aviso en cualquier pestaña y la canción pública sustituye a la provisional sin cortar la reproducción; la copia local se borra cuando ya no suena ni está en la cola.
- Lo que queda por publicar se guarda en `biblioteca-local/subidas/` (fuera de la copia de seguridad) y se sigue comprobando al volver.
- Accesibilidad: cada fila y el resumen son regiones vivas con el estado; botones de 48 dp.

### Añadido
- `lib/upload_tracker.dart`, `lib/ui/uploads_panel.dart` y `test/upload_tracker_test.dart` (estados, detección con `songs.json` simulado, error y reintento, primer plano y segundo plano, recuperación y sustitución en la biblioteca), más pruebas de interfaz en `test/app_structure_test.dart`.

## Sin publicar: «Subir canciones» sube para todos, directo a GitHub (2026-11-03; en `main`)

Decisión del propietario en [ADR-0017](docs/decisions/ADR-0017-subida-directa-github-web-publica.md), que sustituye en ADR-0008 «ni token ni funciones de Vercel en la web». Sin probar en Vercel ni en GitHub.

### Cambiado
- La hoja «Subir canciones» tiene una sola opción: eliges uno o varios archivos (WAV, MP3, M4A, FLAC, OGG u OPUS), se convierten a Opus en el navegador y se suben, de uno en uno y en orden, para todos. Progreso por archivo y resultado («Subida: llegará a todos en un par de minutos» o el error). Texto fijo, sin casilla: «Al subir, declaras que tienes derecho a publicar estos archivos». El título es el nombre del archivo sin extensión.
- Ya no se elige «Solo en este navegador» ni «Para todos». Las canciones locales que ya existan siguen sonando y se borran desde la hoja («Guardadas solo en este navegador», solo si hay alguna). «Desde Internet Archive» pasa a «Importar desde Internet Archive», dentro de la misma hoja.
- `convertToOpus` (`js/cuidador/subida-local.js`) admite `limits: false` y `checkStorage: false`: la subida para todos no tiene límite de tamaño ni de duración.
- Buzón (`backend/sonidos/buzon.py`): une las subidas por trozos de `audio-library/buzon/.partes/<UUID>/` cuando llega su `manifiesto.json` (sin sobrescribir: sufijo si el nombre existe), borra las partes y procesa el archivo con la licencia del commit del manifiesto. Ignora las carpetas sin manifiesto; rechaza y borra las de manifiesto no válido; deja para revisar ids que no son UUID, partes que faltan y elementos que no son partes. `sonidos.paquete` admite borrar esas partes con la acción `buzon`.
- `SHELL_VERSION` pasa a 8 (módulo nuevo `js/cuidador/subida-publica.js` en `SHELL_ASSETS`).

### Añadido
- Función de Vercel `frontend/web/api/subir.js` (Node, sin dependencias): `POST /api/subir` con el trozo en el cuerpo (hasta 4 MiB) y las cabeceras `X-Nombre-Archivo`, `X-Subida-Id`, `X-Parte` y `X-Partes`. Cada trozo es un commit en `main` (API de git de GitHub, con reintento si `main` cambia) en `audio-library/buzon/.partes/<id>/<índice>.part`; el último añade el manifiesto y la línea «Licencia: Subida desde la web pública; quien la sube declara tener derecho a publicarla», que lanza el workflow `buzon`. Valida Ogg Opus en el primer trozo, el nombre y la ruta, nunca sobrescribe y responde en JSON en español. El token sale solo de la variable de entorno `GITHUB_TOKEN` de Vercel y nunca va a registros ni respuestas. Sin límite por hora ni de tamaño de archivo (hasta 1000 trozos).
- Cliente `frontend/web/js/cuidador/subida-publica.js`: trozos de 4 MiB, un UUID por archivo, reintentos ante fallos de red y errores temporales.
- Pruebas: `tests/web-unit/api-subir.test.mjs` (GitHub simulado), `tests/web-unit/subida-publica.test.mjs`, pruebas de extremo a extremo de la subida con la función simulada en el servidor de pruebas (`helpers/servidor.mjs` admite funciones) y pruebas del buzón con partes reales de un Opus sintético (`backend/tests/test_buzon.py`).

### Retirado
- La subida nueva «Solo en este navegador» (ADR-0012) y el enlace «Para todos» a la página de subida de GitHub en la web. La subida desde GitHub sigue disponible para quien tiene permiso de escritura (README).

## Sin publicar: APK, «Subir canciones» directo a la biblioteca común (2026-11-03; en `main`)

Orden del propietario. Necesita la función `frontend/web/api/subir.js` desplegada en Vercel; sin probar en dispositivo.

### Cambiado
- «Subir canciones» sube siempre a la biblioteca común, para todos, sin hojas ni confirmación: se eligen uno o varios archivos, cada uno se convierte a Opus en el teléfono (`ffmpeg_kit_flutter_new_audio`) y se envía de uno en uno a `POST https://reminiscencia.vercel.app/api/subir`, en trozos de hasta 4 MB (`X-Nombre-Archivo` con el nombre original codificado como `encodeURIComponent`, `X-Subida-Id`, `X-Parte`, `X-Partes`, `Content-Type: audio/ogg`). La función guarda el audio en el buzón con el token del servidor; la APK no guarda tokens. El título es el nombre del archivo sin extensión. Sin tamaño máximo por archivo.
- Progreso por archivo y por trozo, y resultado de cada archivo al terminar («Subida: llegará a todos en un par de minutos» o el error de la web). Texto fijo debajo del botón: «Al subir, declaras que tienes derecho a publicar estos archivos».
- Sin red avisa y no intenta nada. Batería: un reintento como máximo por trozo (fallo de red o 5xx; un 4xx no se reintenta); si se pierde la conexión, lo que falta queda pendiente; al salir de la app se para la conversión.
- Se quitan «Solo en este teléfono» y «Para todos» (la página de subida de GitHub). Las canciones ya subidas solo en el teléfono se siguen oyendo y se pueden borrar.

### Añadido
- `lib/shared_upload.dart` y `test/shared_upload_test.dart` (cliente HTTP simulado: éxito, trozos, errores 4xx y 5xx, sin red, varios archivos y nombres con acentos), más pruebas de interfaz en `test/app_structure_test.dart`.

## Sin publicar: artista y año al importar desde Internet Archive (2026-11-03; en `main`)

### Corregido
- Las canciones importadas desde Internet Archive entraban sin artista («Artista desconocido»). Ahora la importación (`backend/sonidos/sources.py` y `pipeline.py`) toma el artista de `creator` en los metadatos del ítem (una lista se une con «, », sin nombres vacíos, repetidos ni con caracteres de control o de formato) y el año de `date` o, si no sirve, de `year` (solo cuatro cifras al principio, como `1925-00-00 00:00:00`). Lo que no cumple los límites del catálogo se recorta (artista de más de 200 caracteres) o se descarta (año fuera de 1000 a 2100, «1920s», «c. 1925»), sin que la importación falle. Solo afecta a las canciones nuevas: una canción ya catalogada no cambia.
- Los límites del artista y del año de una canción están ahora en `backend/sonidos/catalog.py` (`SONG_ARTIST_MAX_CHARS`, `YEAR_MIN`, `YEAR_MAX`), y `issue_request.py` los usa en lugar de tener su copia.
- Pruebas con metadatos simulados, sin red, en `backend/tests/test_sources.py` y `test_pipeline.py`.

## Sin publicar: web con la distribución de Spotify de 2025, portadas y edición de álbumes (2026-11-03; en `main`)

Especificación en `docs/user-experience/DESIGN.md` 3.0.

### Cambiado
- Distribución del reproductor web de Spotify de 2025: barra superior de 64 px («Reminiscencia» en texto, botón Inicio de 48 px y buscador en pastilla de 48 × 480 px con «Explorar»), tres paneles de radio 8 separados 8 px («Tu biblioteca» de 280 a 420 px con separador ajustable, el contenido y el panel «Reproduciendo» de 300 px) y el reproductor de 72 px a todo el ancho. En el teléfono, barra inferior, minirreproductor con el color de la portada y pantalla completa, como la app.
- Colores exactos de Spotify (`#000`, `#121212`, `#1f1f1f`, `#2a2a2a`, `#181818`/`#282828`, `#b3b3b3`, acento `#1ed760` con texto negro y separadores `#3e3e3e`).
- «Tu biblioteca»: «+ Crear» (Lista, Álbum y Subir canciones), chips «Listas» y «Álbumes», buscador pequeño, orden «Recientes», «Orden alfabético» o «Creador», y elementos de 64 px con «Lista • Reminiscencia» o «Álbum • <artista>».
- Inicio: chips «Todo» y «Música», accesos rápidos de 48 px en 4 columnas, «Escuchado recientemente» y tarjetas sin fondo hasta el hover con el botón verde que sube. Ya no hay saludo visible.
- Las carpetas se llaman «Álbumes» en toda la interfaz; la ruta pasa a `#/album/<id>` (`#/carpeta/<id>` sigue valiendo). Página de álbum o lista con degradado del color dominante de la portada, metadatos «artista • año • n canciones, duración», «Me gusta» de toda la colección y tabla con cabecera fija (#, Título, Álbum y reloj).
- Reproductor: «Reproduciendo», letra (desactivado), cola, dispositivo (oculto), volumen y pantalla completa; la cola se abre en el panel derecho en escritorio.
- `js/cuidador/incidencias.js` e `intake.js` aceptan los dos formatos de álbum del backend (F + 16 hexadecimales y 10 hexadecimales); los mensajes y los títulos de las incidencias dicen «álbum».
- `SHELL_VERSION` pasa a 7; el service worker guarda las portadas en su propia caché (`reminiscencia-portadas-v1`).

### Añadido
- Portadas publicadas: `"cover": "covers/<id>.jpg"` en canciones y álbumes, y `"artist"` en los álbumes (`js/catalog.js`); sin portada, la generada. Color dominante en `js/cover-color.js`.
- Hojas de edición (`js/views/edit.js`) que abren una incidencia de GitHub con la etiqueta `biblioteca`: «Editar detalles» de una canción (`edit_song` con título y artista) y de un álbum (`edit_folder` con nombre y artista), «Añadir a un álbum» (`edit_song` con `folder_id`), «Crear álbum» (`create_folder` con artista opcional) y «Cambiar portada» (buzón `audio-library/buzon/portadas`, con el ID como nombre del archivo; solo canciones y álbumes F). Validadas con las reglas del backend y con pruebas de paridad.
- Listas propias con descripción y foto del dispositivo, recortada y reducida a 640 px en el navegador (`js/cover-image.js`) y guardada en IndexedDB.
- Pruebas: unitarias de portadas, color dominante, recorte, detalles de lista, edición y paridad de álbumes; de extremo a extremo, funcionales de la barra superior, el panel «Reproduciendo», las portadas, Tu biblioteca, las hojas de edición y la foto de una lista; axe a 390, 820, 1024 y 1440 px en las pantallas y hojas nuevas; medidas de DESIGN 3.0.

## Sin publicar: APK con portadas, álbumes y edición por GitHub (2026-11-03; en `main`)

### Añadido
- Portadas de canciones y álbumes (`cover: "covers/<id>.jpg"` en `data/songs.json` y `data/folders.json`) en tarjetas, filas, minirreproductor, reproductor completo y notificación. Caché en disco (`lib/covers.dart`) que se ve sin red; cada portada se descarga una vez, sin sondeos; «Guardar para escuchar sin conexión» también las baja (después, solo en Wi-Fi), y solo al refrescar a mano se pregunta si cambiaron (`If-None-Match`). Sin portada, el degradado de siempre.
- Edición de la biblioteca común en el menú de canción y de álbum: «Editar detalles», «Añadir a un álbum», «Crear álbum» y «Cambiar portada». Las tres primeras abren una incidencia nueva con la etiqueta `biblioteca` (`action: organize`, `payload` con `edit_song`, `create_folder` o `edit_folder`), validada antes (nombre de 1 a 80 caracteres, artista de 0 a 80, una línea; álbumes `F` + 16 o 10 hexadecimales). «Cambiar portada» abre la subida de GitHub en `audio-library/buzon/portadas` y muestra el ID para el nombre del archivo, con botón de copiar (solo canciones `S` y álbumes `F`). Hace falta permiso de escritura.
- Listas propias con descripción y portada elegida del teléfono, recortada y reducida a 640 px y guardada solo en él (`listas-portadas/`, excluida de la copia de Android). Dependencia nueva: `image` (pura Dart).
- Pruebas: `covers_test.dart`, `library_requests_test.dart`, `library_ui_test.dart` y `playlist_details_test.dart` (164 pruebas Flutter en verde). Sin probar en dispositivo.

### Cambiado
- «Carpetas» pasa a llamarse «Álbumes» en toda la APK, con el artista como subtítulo; Buscar encuentra álbumes también por artista. «Renombrar lista» pasa a «Editar detalles» (nombre y descripción).

## Sin publicar: portadas y álbumes con artista (2026-11-03; en `main`)

Decisión en [ADR-0016](docs/decisions/ADR-0016-portadas-y-albumes.md). Sin probar en GitHub.

### Añadido
- Portadas de canciones y de carpetas (álbumes) por el buzón: `audio-library/buzon/portadas/<ID>.<jpg|jpeg|png|webp>` (hasta 10 MiB, sin línea de licencia). El workflow `buzon` las convierte con ffmpeg a JPEG de 640×640 (recorte centrado, sin metadatos) en `audio-library/covers/<ID>.jpg` y el catálogo apunta a ellas con `"cover": "covers/<ID>.jpg"`. Un id que no existe o una imagen no válida se rechaza y se borra, con el motivo en el resumen. Código en `backend/sonidos/portadas.py` y `buzon.py`.
- Parte pública: `songs.json` y `catalog.json` llevan `cover` en las canciones públicas que lo tienen; `folders.json` y `catalog.json`, `artist` y `cover` en las carpetas. `sync_public` copia las portadas a `frontend/web/covers/` y borra las que sobran.
- Incidencias: operación `edit_folder` (`folder_id`, `name` y `artist` opcional) y `artist` opcional en `create_folder`. Borrar una carpeta borra su portada.
- Paquete: rutas `audio-library/covers/<ID>.jpg` y `frontend/web/covers/<ID>.jpg` (regenerada en la publicación), y borrado de `audio-library/buzon/portadas/` con la acción `buzon`.
- Pruebas: `backend/tests/test_portadas.py` (conversión real con ffmpeg de imágenes sintéticas, buzón, parte pública y paquete con git real) y casos nuevos en `test_issue_request.py` y `test_ci_library.py`.

### Cambiado
- Las carpetas nuevas tienen id `F` seguida de 16 hexadecimales; las de 10 hexadecimales siguen siendo válidas (ADR-0008, nota del 2026-11-03).

## Sin publicar: interfaz sin usuarios con el aspecto de Spotify (2026-11-03; en `main` con `2ff6694`)

Decisión del propietario ([ADR-0015](docs/decisions/ADR-0015-interfaz-sin-usuarios-aspecto-spotify.md)); especificación en `docs/user-experience/DESIGN.md` 2.0.

### Cambiado
- La web abre directamente en Inicio con la música: una sola biblioteca pública (`data/songs.json` y `data/folders.json`) para todos, sin perfiles ni modos.
- Estructura y aspecto del reproductor web de Spotify con iconos SVG y portadas propios: barra lateral de 280 px con «Inicio», «Buscar» y «Tu biblioteca»; Inicio con saludo según la hora, accesos rápidos y estantes; páginas de carpeta, lista y «Me gusta» con cabecera en degradado y tabla de canciones; Buscar con «Resultado principal» y «Explorar todo»; reproductor de 72 px; en el teléfono, barra inferior, minirreproductor y pantalla completa.
- Tipografía Figtree (SIL OFL 1.1, Fontsource 5.3.0) en 400, 600, 700 y 800, en lugar de Atkinson Hyperlegible Next.
- Reproductor (`js/player.js`) reescrito: cola con «Añadir a la cola», aleatorio, repetir (no, toda la cola, una canción) y volumen; sin reglas clínicas (arranque al 60 %, fundido, límite de volumen, temporizador, bloqueo de pantalla ni eventos del estudio).
- Las canciones subidas a este navegador suenan en `audio/L….opus`, servidas por `sw.js` desde IndexedDB, porque la CSP (`media-src 'self'`) no admite `blob:`. `SHELL_VERSION` pasa a 5.
- `js/cuidador/incidencias.js` pierde la hoja «Gestionar la biblioteca» y sus formularios de publicar, editar y carpetas; conserva la validación del contrato.
- El servidor de las pruebas de extremo a extremo aplica la CSP de `vercel.json` y atiende rangos.

### Añadido
- Listas propias y «Me gusta» guardados solo en este navegador (`js/local-library.js`, IndexedDB `reminiscencia-biblioteca` v1).
- Hoja «Subir canciones»: «Solo en este navegador» (conversión a Opus de ADR-0012, con borrado, que ahora quita también la canción de las listas y de «Me gusta»), «Para todos» (subida de GitHub al buzón `audio-library/buzon`, con las condiciones de licencia) y «Desde Internet Archive» (incidencia validada por `incidencias.js` e `intake.js`).
- Descarga por carpeta o lista para escuchar sin conexión, con aviso y canciones no descargadas marcadas.
- Pruebas: unitarias de catálogo, biblioteca local, reproductor y subida; de extremo a extremo `funcional`, `a11y` (axe a 390, 820, 1024 y 1440 px) y `medidas`.

### Retirado
- Perfiles, asistente de primer perfil, modos paciente y cuidador, PIN, sesiones y registro del estudio, recuerdos, fotografías, observaciones, ajustes de pantalla y copia cifrada `.rmc`: `js/paciente/`, los módulos de `js/cuidador/` salvo `incidencias.js` y `subida-local.js`, `js/store.js`, `js/schema.js`, `js/crypto.js`, `js/backup.js`, `js/prefs.js`, las hojas de estilo anteriores, las fuentes Atkinson y sus pruebas. La base `reminiscencia` de la versión anterior no se abre ni se borra (ADR-0015, decisión 3).

## Sin publicar (2026-11-02)

### Añadido
- Buzón de canciones (ADR-0014): quien tiene permiso de escritura sube audio (WAV, MP3, M4A, FLAC u OGG) a `audio-library/buzon/` desde la página de subida de GitHub, y el workflow nuevo `buzon.yml` lo convierte a Opus, lo añade al catálogo con el nombre del archivo como título, regenera la parte pública y lo borra del buzón. Una línea `Licencia: <texto>` en el commit hace la canción pública con fuente «Subida por <cuenta>»; sin ella entra privada, con la licencia «Sin declarar», que no se puede publicar. Mismos tres jobs y misma cola que `biblioteca.yml`; el paquete admite la acción `buzon`, la única que puede borrar del buzón. Código en `backend/sonidos/buzon.py` y `scripts/buzon.py`; pruebas en `backend/tests/test_buzon.py` y `test_buzon_workflow.py`. Probado en GitHub el 2026-11-03 por la vía privada: la ejecución por push no procesó nada porque el evento no traía las listas de archivos; `34a1f06` procesa lo que hay en el buzón cuando el evento no nombra archivos y añade el lanzamiento manual, que dio de alta la prueba como privada (`4f6c73d`). Sin probar: una subida con «Licencia: …».
- APK: subida de audio desde el teléfono (WAV, MP3, M4A, FLAC, OGG) convertida a Opus con FFmpeg, solo en el dispositivo y sin publicar (ADR-0013). Sincronización al abrir, al volver a primer plano y al refrescar; descarga sin conexión solo en Wi-Fi; las canciones retiradas dejan su audio cuando ya no están en uso.
- Datos locales del cuidador (almacén IndexedDB, copia cifrada y validación) y PWA con service worker, manifiesto e iconos para escuchar sin conexión (`8a19a09`).
- Integración continua de la web en `.github/workflows/web.yml`: sintaxis y pruebas con `node:test` (`7f93756`).
- Investigación verificada (`4b79df2`): bibliografía maestra en `BIBLIOGRAPHY.md`, `RESEARCH.md`, `ALZHEIMER_RESEARCH.md`, `METHODOLOGY.md` y `SECURITY.md`.
- Documentación técnica (`43034bc`): ADR-0009 de interfaz única y datos locales, `docs/audio-processing/AUDIO_ENGINE.md`, `docs/datos/DATABASE.md` y `docs/user-experience/PLAYER.md`.
- Backend de la biblioteca por incidencias y paquete de cambios (`b6c986b`; ADR-0008): el procesado deja un paquete de cambios y la publicación lo valida y lo aplica por separado. El paquete solo admite rutas de audio con identificador y de los tres JSON públicos, y solo puede borrar audio; el catálogo y los datos públicos se reescriben. El workflow `library` pasa a `biblioteca`.
- Web con gestión por incidencias y la misma lista de bloqueo que el backend (42 entradas), con rechazo de caracteres de formato (`14dbe82`).
- Prueba real de importar, publicar y despublicar «Tell me pretty maiden» con las incidencias #1, #2 y #3, todas cerradas. La pista queda en el catálogo con `public: false`.
- Prueba real de importación privada por incidencia (#5, 2026-11-02): la ejecución 41490773271 pasa por `autorizar`, `procesar` y `publicar` en success. El commit `e988292` del bot («biblioteca: import») añade el audio y el catálogo de la canción (+16 líneas en `catalog.json`), y la parte pública no cambia. Sin probar: publicar una canción (la parte pública cambia) y la concurrencia `queue: max`.
- Interfaz única (ADR-0009): modo paciente (escucha, listas, carpetas, búsqueda y salida con PIN) y modo cuidador (inicio, biblioteca, perfiles, recuerdos, observaciones, copia cifrada, PIN local y ajustes) en una sola página (`frontend/web/index.html`, `js/app.js`, `js/paciente/`, `js/cuidador/` y `css/`). Los datos del cuidador están en IndexedDB (versión 3), con copia cifrada `.rmc` y uso sin conexión.
- Pruebas de extremo a extremo y de accesibilidad en `tests/web-e2e/` (puppeteer-core y axe-core) y workflow `web-e2e.yml`. Resultado de la última ejecución (2026-11-02, `npm test` en `tests/web-e2e/`, Chrome local): 148 casos, 147 en verde y 1 fallo. El fallo es «Biblioteca a 1440 px: se ven 11 filas completas de la lista» (`cuidador.e2e.mjs`, línea 81): la página muestra 10 filas completas, no 11. Esa ejecución era sobre `c663e5c`. En `main` (`8638a86`) la prueba ya espera 10 filas (commit `1923a55`); la suite completa no se ha repetido sobre `8638a86`. Incluye la prueba P6 de 15 minutos con el temporizador real, que pasa. Pruebas unitarias de la web (`node --test`) en `8638a86`: 650 de 650 en verde.

### Cambiado
- APK rediseñada con la estructura y el aspecto de la app de Spotify, sin su marca (decisión del propietario, 2026-11-03; en `main` con `93a4d53`, versión 1.2.0+3 en `2117e04`). Barra inferior «Inicio», «Buscar» y «Tu biblioteca»; minirreproductor de 56 dp con progreso; reproductor a pantalla completa con aleatorio y repetir; páginas de carpeta y lista con cabecera en degradado; tipografía Figtree (OFL) incluida. «Subir canciones» ofrece «Solo en este teléfono» o «Para todos» (abre la subida de GitHub en `audio-library/buzon`). Se quita el modo paciente: la app no tiene usuarios ni modos y abre en Inicio; «Favoritos» pasa a llamarse «Me gusta». Pruebas Flutter: 109 en verde. Sin probar en dispositivo.
- Rediseño de la interfaz con la estructura de la web de Apple Music (barra lateral, riel, barra de pestañas y reproductor; decisión del propietario, 2026-11-02): commits `8bf94a6`, `c9deb31` y `3b5d75b`, fusionados en `main` con `0629371`.
- La sesión de escucha se abre solo desde la entrada en C4; arrancar o reabrir la app no abre sesión (`a82bece`, `97f07e5`).
- «Gestionar la biblioteca» pasa de la página de escucha a Biblioteca del modo cuidador (`js/cuidador/incidencias.js`). La petición sigue siendo una incidencia de GitHub con la etiqueta `biblioteca` (ADR-0008).
- Publicar regenera la parte pública desde el catálogo (`ba1825e`; ADR-0011). El paquete del procesado ya no lleva `frontend/web/data/*.json` ni el audio publicado: `publicar` los regenera con `sonidos.publish.sync_public` después de aplicar el paquete, compara el audio por contenido, valida el identificador de cada canción pública y avisa, sin fallar, de lo que la regeneración cambia fuera del paquete o sustituye.
- Revisión de la bibliografía, consulta del 2026-11-02 (`61eb229`): quedan resueltos 17 de los 35 pendientes de `BIBLIOGRAPHY.md`, con Crossref y PubMed (y, según el caso, Europe PMC, la página de la revista en Cambridge Core y el manuscrito aceptado en PMC). Quedan 18 abiertos. Corregido: el resumen de Garrido et al. 2018 no comunica resultados sobre la ansiedad, y se retira esa atribución de `RESEARCH.md` y `METHODOLOGY.md`.
- DESIGN corregido según el código: el bloqueo del PIN es de 60 s también en P-16 (antes decía 45 s), y la identidad visual replica la estructura de Apple Music web por decisión del propietario.

- Política de contenido (CSP) en `frontend/web/vercel.json`, en `main`.
- Colaboradores con permiso de escritura e Internet Archive `/download/` (`8d29978`, fusionados en `main` con `5c060c1`).

### Retirado
- Página de escucha anterior (`app.js`, `styles.css` y `listen.css` de la raíz de `frontend/web/`) y la sección «Gestionar» de esa página (`js/gestion.js` y `tests/web-unit/gestion.test.mjs`), sustituidas por la interfaz única (ADR-0009). `js/intake.js` y `tests/web-unit/intake.test.mjs` siguen en `main`: la app no los usa, pero `js/offline-core.js` los lista en `SHELL_ASSETS`. Pendiente de retirar (ver ROADMAP).
- Administración de la web pública (`0fa6ed3`): se borran `frontend/web/admin/`, las funciones `api/` (catálogo, despacho y ejecuciones) y `lib/` (autenticación, GitHub y validación).


## Integrado: app Android y entrega de APK (2026-10-31)

### Añadido
- App Android: listas de reproducción locales (crear, renombrar, borrar, añadir y quitar canciones), favoritos, ajustes persistentes (tamaño de texto de 1.0 a 1.6, modo paciente, alto contraste, reducir animaciones), diseño de tableta a partir de 720 dp con navegación lateral, gestión de errores con reintento e icono propio generado con `scripts/android/make_icon.py`.
- 48 pruebas Flutter en verde; análisis estático sin avisos.
- Workflow `android.yml`: compilación de depuración y de producción por etiquetas `android-v*`, verificación de la firma con la huella del certificado de producción y publicación en GitHub Releases.
- Carpetas `releases/android/debug/` y `releases/android/production/` (los APK no se versionan) y `docs/android/RELEASE.md` con el procedimiento para una versión nueva.
- `scripts/android/verify_apk.sh` para comprobar paquete, versión y firma de un APK.

### Pendiente de comprobar
- El workflow `android.yml` todavía no se ha ejecutado en GitHub Actions: se probará con la primera etiqueta.
- Los secretos de firma (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) hay que crearlos en el repositorio; no están configurados.

## En curso (plan v2)

- Auditoría del brief: hecha. Resultado estricto: 0 requisitos completamente cumplidos, 40 parciales, 8 pendientes y 1 descartado (plataformas de vídeo, por motivos legales).
- Gestión pública sin administración: peticiones como incidencias de GitHub, solo del propietario (backend y web en ramas separadas, con revisión de seguridad).
- Investigación, metodología del piloto, seguridad y RGPD, y experimento reproducible de compresión (ramas con verificación independiente de las referencias).
- Datos locales del cuidador (perfiles, fotos, recuerdos, listas, observaciones, historial, copia cifrada y PIN local) y uso sin conexión (service worker, manifiesto e iconos).
- Diseño de la interfaz: panel de tres propuestas, jurado y síntesis.
- La administración en Vercel queda sin uso; se retira junto con `ADMIN_PASSWORD` y `GITHUB_TOKEN`, que ya no hacen falta.

## Administración en Vercel, catálogo versionado y app 1.1.0

### Añadido
- Catálogo `audio-library/indexes/catalog.json` como fuente de verdad (ADR-0007): carpetas, metadatos, licencia, hash y estado público.
- Workflow `library` en GitHub Actions: importar por URL, publicar/despublicar, crear/renombrar/borrar carpetas y editar metadatos. Probado en GitHub con ítems reales de Internet Archive.
- Administración en `/admin/` de la web de Vercel, con contraseña (`ADMIN_PASSWORD`) y falla cerrada. Funciones `api/catalog`, `api/dispatch` y `api/runs`, con validación de entradas y permisos mínimos.
- Web de escucha rediseñada: lista densa, carpetas, búsqueda, reproductor fijo y vista a pantalla completa en el teléfono.
- App Android 1.1.0: biblioteca desde Vercel, copia para escuchar sin conexión y reproducción probada con la red apagada.
- ADR-0005 (entrada por URL con licencia), ADR-0006 (audio publicado en el repositorio), ADR-0007 (catálogo y flujo desde Vercel).

### Corregido
- La web daba 404 en el audio porque estaba fuera de Git (ADR-0006).
- Reproducción bloqueada en la APK de publicación: caché de audio en 127.0.0.1 con HTTP sin cifrar (solo se permite ese destino).
- La app se bloqueaba al arrancar el servicio de audio: faltaba el permiso `WAKE_LOCK`.
- La biblioteca no cargaba si fallaba el audio: ahora la lista se muestra aunque el reproductor falle.
- El directorio raíz de Vercel estaba vacío: cada despliegue habría publicado el repositorio entero. Fijado a `frontend/web`.

### Retirado
- Panel local (`python -m sonidos serve`), API de FastAPI, cola en memoria y `frontend/admin` local.
- Base de datos SQLite como fuente de verdad (migrada al catálogo y eliminada en local).
- Audio empaquetado dentro de la APK.

### Pendiente
- Configurar `ADMIN_PASSWORD` en Vercel (Production) y probar el panel de extremo a extremo.
- Pruebas de la app en dispositivo físico (llamadas, Bluetooth, TalkBack).
- Copia de seguridad de la clave de firma de Android fuera de este equipo.

## [Sin publicar]

### Añadido (audio subido desde este dispositivo, ADR-0012)
- Biblioteca del cuidador: «Añadir audio desde este dispositivo». Los archivos (WAV, MP3, M4A, OGG, FLAC) se convierten a Opus en el navegador con AudioEncoder (mono 32 kbps, estéreo 48 kbps) y se guardan solo en IndexedDB de ese navegador (base `reminiscencia-audio-local`, versión 1).
- Límites de 60 MB y 20 minutos por archivo; comprobación de espacio con `navigator.storage.estimate()`. Sin AudioEncoder con Opus, aviso en la interfaz.
- Las canciones aparecen en la biblioteca y en el modo paciente como las del catálogo. No se suben a ningún servidor, no van a GitHub ni a la web pública y no entran en la copia cifrada.
- Módulo `frontend/web/js/cuidador/subida-local.js`; `SHELL_VERSION` 3 con el módulo en `SHELL_ASSETS`.
- Pruebas: `tests/web-unit/subida-local.test.mjs`. Conversión real probada en Chrome con WAV, MP3, FLAC y M4A.
- Borrado de canciones subidas desde este navegador: «Borrar de este navegador» en el menú de la fila, con confirmación explícita. Solo para las locales; quita el registro de IndexedDB y el catálogo en memoria.
- `SHELL_VERSION` 4 (la caché del shell cambia porque cambian `asistente.js`, `biblioteca.js` y `subida-local.js`).
- Asistente de primer perfil: el título «Nuevo perfil» deja de repetirse a la vista (el marco ya lo muestra); el H2 sigue en el árbol de accesibilidad.

### Pendiente de confirmar
- Si la copia cifrada debe llevar los metadatos de estas canciones (el encargo decía «solo metadatos»). Ahora no los lleva.

### Añadido
- Estructura inicial del proyecto y control de versiones.
- Núcleo de backend en Python: lectura de metadatos con ffprobe, huella SHA-256, perfiles de transcodificación (Opus, AAC, MP3), biblioteca SQLite con detección de duplicados y licencia obligatoria, índice JSON sin rutas locales, CLI.
- 11 pruebas automatizadas con audio sintético generado por ffmpeg; todas pasan en local.
- Flujo de integración continua en GitHub Actions (Python 3.12 y 3.13).
- Documentación: CLAUDE.md, PROJECT_MASTER.md, RESEARCH.md, BIBLIOGRAPHY.md, ROADMAP.md, ADR-0001 a ADR-0003, COMPRESSION.md.

### Añadido (límites y publicación)
- `sonidos/limits.py`: constantes de los límites verificados de GitHub; rechaza assets de release de 2 GiB o más; reparte en lotes de hasta 999 assets más manifiesto; audita los ficheros versionados (aviso > 50 MiB, bloqueo > 100 MiB, repositorio > 1 GiB ideal y > 5 GiB máximo).
- `sonidos/release.py`: manifiesto SHA256SUMS y comandos `gh release create/upload`. Sólo simula salvo que se pida ejecutar.
- `scripts/check_repo_limits.py` y job de GitHub Actions que falla si el repositorio incumple los límites.
- 11 pruebas nuevas (22 en total).

### Añadido (biblioteca, web y Android)
- Ocho grabaciones de dominio público de Internet Archive (declaradas en el ítem original), importadas con su licencia y con variante Opus 64 kbps. Verificadas por SHA-256 tras descargarlas de la release.
- Publicación del lote de audio como release privada `audio-2026-10-31-01` en GitHub, con manifiesto SHA-256. Corregido un fallo: las variantes tenían el mismo nombre y se pisaban.
- Web de reproducción en HTML estático, desplegada en Vercel. Probada en Chrome: carga, reproducción, siguiente y pausa.
- App Flutter (`mobile/`) con reproducción en segundo plano, controles multimedia y auriculares. Probada en emulador Android 15.
- `sonidos build-web` y `scripts/sync_mobile_assets.sh`.
- APK firmada para producción (release `apk-2026-10-31-produccion`), verificada con apksigner y probada otra vez en emulador tras reinstalar.
- Job de Flutter en GitHub Actions (versión 3.44.9): análisis y pruebas.
- Web pública en https://reminiscencia.vercel.app, con `vercel.json` que sirve los `.opus` como `audio/ogg; codecs=opus`.

### Añadido (entrada por URL y panel)
- ADR-0005: entrada por URL restringida. Internet Archive con licencia en los metadatos y ficheros directos con licencia declarada. Plataformas de vídeo y streaming bloqueadas por código.
- `sonidos/sources.py`, `sonidos/intake.py`, `sonidos/api.py`: resolución, descarga con límite de 200 MB e importación.
- Panel local `frontend/admin` (importar, buscar, estadísticas, preparar la web) servido por `python -m sonidos serve`.
- Pista nueva importada y publicada: Christmas Bells (Internet Archive, dominio público declarado). Web pública con 9 pistas.
- Corregido: las rutas guardadas en la base de datos apuntaban a la carpeta antigua tras renombrar el proyecto.

### Añadido (procesado en segundo plano)
- `sonidos/jobs.py`: cola de importaciones con un único hilo trabajador. `POST /api/intake` responde 202 al instante y `GET /api/jobs/{id}` da el estado. Una URL no admitida se rechaza antes de encolar.
- El panel muestra el progreso de cada importación.
- Pruebas en vivo: respuesta en 39 ms; importación de `DvorakSymphonyNo.9fromTheNewWorld` (dominio público declarado) completada en segundo plano, con audio Opus de 8 min 26 s.
- Limitación: el estado de los trabajos vive en memoria.

### Decidido
- Sin descarga desde YouTube ni otras plataformas (ADR-0002).
- Audio de reproducción en GitHub Releases; el repositorio contiene índice, código y documentación (ADR-0003).
