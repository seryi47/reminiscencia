# Reminiscencia · app Android

App Flutter que escucha la biblioteca publicada en https://reminiscencia.cometia.es (el Worker de Cloudflare sirve la web y el API; ADR-0034).

- Lee el catálogo del Worker (`GET /api/catalogo/latest`; en primer plano, los cambios llegan al momento por `/api/catalogo/wait`) y guarda una copia para usarla sin conexión; los `data/*.json` de la web son el respaldo (ADR-0052). «Sin conexión» está activo por defecto: con cualquier conexión (Wi-Fi o datos móviles, 2026-11-05) descarga todo el audio (del Worker, con R2 como respaldo; ADR-0031), con reintentos y sin dejar ficheros a medias; lo guardado suena sin red. Un audio cuenta como guardado si está entero (`lib/opus_file.dart`, ADR-0059). Se sincroniza al abrir la app, al refrescar y al volver a primer plano si pasaron 10 minutos.
- «Subir canciones» sube a la biblioteca común, para todos (WAV, MP3, M4A, FLAC, OGG, o un ZIP con canciones): cada archivo se convierte a Opus con FFmpeg en el teléfono, va directo a R2 y se publica por el Worker, que no enseña la canción a nadie hasta que suena (ADR-0052 y ADR-0059). Las canciones subidas antes «Solo en este teléfono» (ADR-0013) se siguen oyendo y se pueden borrar, pero ya no se añaden nuevas.
- Buscar: si la canción no está en la biblioteca, busca en YouTube (proxy de la web) y cada resultado tiene «Escuchar» (empieza la descarga y suena en cuanto se puede: con el audio directo de YouTube, si lo deja, o con lo que va llegando de la descarga) y «Descargar» (mismo flujo que Homeostasia; ADR-0021).
- Homeostasia importa vídeos y playlists de YouTube. La lista de la playlist y la búsqueda las da el Worker; la conversión a WAV la pide el teléfono directamente al conversor, con su propio cupo (ADR-0045). Limita a cuatro trabajos simultáneos y separa dos segundos las creaciones. Ante saturación temporal reintenta la creación hasta seis veces con espera exponencial y respeta `Retry-After`; las consultas de estado reintentan hasta cinco errores temporales. Muestra el estado del conversor (en cola, porcentaje o descarga) y guarda el trabajo de cada vídeo: si la app se cierra a media descarga, al abrirla sigue (ADR-0039). «Detener seguimiento» para las consultas de la app, no el trabajo externo. Lo descargado entra en la cola de «Subir canciones», que está aparte.
- Reproducción en segundo plano, con notificación y controles de auriculares (`audio_service`). Al quitar la app de recientes, la música se para. Aleatorio y repetir también desde la notificación. Al abrir no hay nada cargado: la cola se prepara al tocar una canción, empezando por ella. Una llamada para la música sin sacar el servicio de primer plano y, al colgar, sigue sola (si dura más de 15 minutos, queda en pausa). Tras 15 minutos sin sonar (en pausa, al acabar la cola o tras un error sin salida) se cierran el servicio y la notificación. Las guardadas suenan siempre desde el fichero. Si una canción falla o se queda sin datos, se vuelve a cargar por el punto en el que iba, desde su fichero o desde otra dirección; si no hay red, espera y sigue sola al volver, y si la biblioteca no la tiene o no contesta, lo dice y pasa a la siguiente. Lo último que se toca es lo que manda: ninguna espera deja la app parada (ADR-0036 y ADR-0060).
- Pantalla de apertura propia (ADR-0035): emblema y nombre vectoriales sobre `#121212` (`res/drawable/splash_mark.xml` y `splash_wordmark.xml`, generados por `scripts/splash/generar_splash.py`; no se editan a mano).
- Registro de errores (`lib/error_log.dart`): los errores de Dart sin capturar se guardan en `files/registro/` (256 KB y una copia rotada), fuera de la copia de seguridad. Si la app se cierra en un teléfono, el motivo del sistema lo da `adb shell dumpsys activity exit-info es.orbitalabs.reminiscencia`.
- Sin usuarios, perfiles ni modos: la app abre en Inicio y todos ven el mismo catálogo. Las listas y «Me gusta» se guardan solo en el teléfono.

## Interfaz

Tiene la estructura y el aspecto de la app de Spotify, sin su logotipo, iconos de marca ni imágenes (decisión del propietario, 2026-11-03). Los colores están en `lib/theme.dart`: fondo `#121212` y negro `#000`, tarjetas `#181818` (pulsadas `#282828`), superficies elevadas `#242424`, texto `#fff` y secundario `#b3b3b3`, acento `#1fdf64` con texto negro encima. Tipografía Figtree (pesos 400 a 800) incluida en `assets/fonts/` con su licencia OFL, que también aparece en Ajustes › Licencias.

- Barra inferior con «Inicio», «Buscar» y «Tu biblioteca» (`lib/ui/home_shell.dart`); cada pestaña tiene su propia pila de páginas. A partir de 720 dp la barra pasa a ser una navegación lateral.
- Minirreproductor de 56 dp redondeado encima de la barra, con una línea fina de progreso y «Me gusta». Al tocarlo se abre el reproductor a pantalla completa: portada, título, artista, «Me gusta», barra de progreso, aleatorio, anterior, reproducir, siguiente y repetir (`lib/ui/player.dart`).
- Inicio: saludo según la hora, accesos rápidos en cuadrícula y estantes (álbumes, añadidas recientemente y tus listas). Buscar: campo redondeado y «Explorar todo» (busca también álbumes por su artista). Tu biblioteca: «Canciones que te gustan», listas, álbumes, lo subido antes solo en el teléfono (si hay algo) y el botón «Subir canciones». En los datos los álbumes siguen siendo carpetas (`data/folders.json`); en la interfaz se llaman «Álbumes» y llevan el artista como subtítulo.
- Páginas de álbum o lista con cabecera en degradado, botón verde de reproducir y filas de canción (portada de 40 dp, título, artista y menú).
- Portadas (`lib/covers.dart`): las canciones y los álbumes pueden traer `"cover": "covers/<id>.jpg"` en `data/songs.json` y `data/folders.json`; la imagen está en `https://reminiscencia.cometia.es/<cover>`. Se ven en tarjetas, filas, minirreproductor, reproductor completo y notificación (como fichero local). Sin portada, un degradado estable calculado a partir del identificador. Se guardan en disco (`biblioteca/portadas/`, con un índice) y se ven sin red una vez descargadas. Sin sondeos: cada portada se descarga una vez, al mostrarse; «Guardar para escuchar sin conexión» las descarga también todas, y después las sincronizaciones bajan las nuevas con cualquier conexión, como el audio; tras sincronizar con la web se borran las que el catálogo ya no usa, y solo al deslizar para refrescar se pregunta a la web si cambiaron las guardadas (petición condicional con `If-None-Match`).
- Edición de la biblioteca común (`lib/library_requests.dart`, `lib/worker_edit_submitter.dart` y `lib/ui/library_edit.dart`), igual que la web: el menú de canción y el de álbum ofrecen editar los detalles, mover a un álbum, crear álbum, cambiar la portada y eliminar. Se envía al Worker (`POST /api/catalogo/edit`, ADR-0052) con la contraseña compilada en la app o la que pide la primera vez, y se ve al momento, marcada como pendiente hasta que el servidor la confirma (`lib/pending_edits.dart`, ADR-0027). Antes de enviar se valida: nombre de 1 a 80 caracteres y artista de 0 a 80, en una línea.
- Listas propias: nombre, descripción (hasta 300 caracteres) y portada elegida del teléfono, recortada en cuadrado y reducida a 640 px (`lib/playlist_covers.dart`). La imagen se guarda solo en el teléfono (`listas-portadas/`, fuera de la copia de seguridad del sistema).
- «Subir canciones» (`lib/shared_upload.dart`): una sola opción, sin hojas ni confirmación. Comprueba que hay red (sin red avisa y no intenta nada), abre el selector para elegir uno o varios archivos y los sube de uno en uno: convierte cada uno a Opus (`lib/local_audio_convert.dart`; el mismo archivo da siempre el mismo Opus), lo manda a R2 con una URL firmada (`lib/presigned_upload.dart`) o, si no se puede, en trozos de hasta 4 MB por `POST /api/subir`, y lo publica con `POST /api/buzon/publish`. El título es el nombre del archivo sin extensión. Cada archivo tiene su fila en «Tu biblioteca» (`lib/upload_tracker.dart` y `lib/ui/uploads_panel.dart`) con el nombre, el estado y una barra: «Convirtiendo a Opus…», «Subiendo… 45 %», «Publicándose…» y «Publicada» (o «Ya estaba en la biblioteca») con «Reproducir», o «Error: <motivo>» con «Reintentar». Arriba, el resumen («2 de 3 publicadas»). En cuanto termina la conversión, la canción aparece en «Todas las canciones» y en «Añadidas recientemente» y suena desde su copia local (`biblioteca-local/subidas/`, fuera de la copia de seguridad). La fila pasa a «Publicada» en cuanto contesta el servidor, por el id que devuelve; la copia local se queda como descarga de la canción publicada, sin cortar lo que suena, y las filas publicadas se quitan solas a los 30 segundos. Si falla la red o el servidor, la misma petición se repite sola, y si el servidor dice que le falta el audio, se vuelve a mandar: repetir no crea canciones dobles (ADR-0059). Lo pendiente se guarda (`subidas.json`) y sigue al volver a abrir la app. Debajo del botón, el texto fijo «Al subir, declaras que tienes derecho a publicar estos archivos». ZIP (`lib/zip_audio.dart`): se pueden elegir uno o varios, mezclados con canciones sueltas. El ZIP no se sube: se lee su índice y cada canción de audio (WAV, MP3, M4A, FLAC, OGG u OPUS, también en subcarpetas) se saca a trozos, sin cargar el ZIP en memoria, a un archivo temporal con nombre propio (nunca con la ruta del ZIP: protección zip-slip) justo antes de convertirla, y sigue el flujo de siempre; el título es su nombre dentro del ZIP sin ruta ni extensión. Se ignoran carpetas, `__MACOSX/`, ocultos y lo que no es audio, y se dice cuántos. Un ZIP dañado o con contraseña muestra el error y los demás siguen. En «Tu biblioteca» cada ZIP es un grupo («Álbum.zip: 12 canciones») con una fila por canción. Los temporales se borran al terminar. Batería: si se pierde la conexión, el resto queda pendiente sin más intentos, y al salir de la app se para la conversión.
- Accesibilidad: objetivos táctiles de 48 dp, etiquetas para lectores de pantalla y contraste AA; las pruebas lo comprueban con las pautas de `flutter_test`. Ajustes conserva el tamaño de texto (hasta 160 %), alto contraste y reducir animaciones.
- Batería: la barra de progreso solo se redibuja mientras suena, la app está en primer plano y el reproductor está a la vista; no hay sondeos ni bloqueos fuera de la reproducción.
- Decisiones y pruebas: ver [ADR-0004](../docs/decisions/ADR-0004-app-android-flutter.md), [ADR-0013](../docs/decisions/ADR-0013-audio-subido-local-apk.md) (subida local de antes), [ADR-0016](../docs/decisions/ADR-0016-portadas-y-albumes.md) (portadas y álbumes) y [ADR-0017](../docs/decisions/ADR-0017-subida-directa-github-web-publica.md) (subida para todos por `/api/subir`, probada en producción desde la web el 2026-11-03).

## Compilar

Requisitos: Flutter 3.44.9 (la misma versión que usa la CI), JDK 17 y el SDK de Android.

```
cd mobile
flutter pub get
flutter analyze
flutter test
```

`flutter test` corre en el ordenador. El reproductor y las subidas se prueban además en un Android de verdad, con `integration_test/`: cómo, en [docs/android/RELEASE.md](../docs/android/RELEASE.md#2-comprobar-el-código).

### APK de depuración

```
flutter build apk --debug
```

Resultado: `build/app/outputs/flutter-apk/app-debug.apk`. Va firmado con la clave de depuración: sirve para probar, no para distribuir.

### APK de producción

```
flutter build apk --release
```

Resultado: `build/app/outputs/flutter-apk/app-arm64-v8a-release.apk`, `app-armeabi-v7a-release.apk` y `app-x86_64-release.apk` (`--split-per-abi`, uno por arquitectura). Necesita dos ficheros locales que nunca se versionan: `android/key.properties` y `android/app/upload.jks`. Si faltan, Gradle firma con la clave de depuración y el APK no sirve para distribuir.

Comprueba la firma antes de publicar:

```
../scripts/android/verify_apk.sh build/app/outputs/flutter-apk/app-arm64-v8a-release.apk <huella-de-produccion>
```

La huella de producción y el resto del procedimiento de publicación (versión, etiqueta, secretos y copia de la clave) están en [docs/android/RELEASE.md](../docs/android/RELEASE.md).
