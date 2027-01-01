# ADR-0054 — Auto-creación de carpeta en buzon_publish + pool de upstreams de conversión

Fecha: 2026-12-14 / 2026-12-19.

## Contexto

El 14 de diciembre un import de playlist de YouTube (`PLINZpJvQaDXA`, 96 pistas) se cayó entero: **todas** las publicaciones al catálogo devolvían `404 "buzon: no existe el álbum PLINZpJvQaDXA"`. Cuando descubrimos el bug, ya había **191 entradas huérfanas** en el bucket privado de R2 (audio subido, canción no catalogada).

Tres problemas se solapaban:

1. **El cliente envía `folder_id = <YouTube playlist ID>` sin crear la carpeta antes.** El flujo de homeostasia (`js/views/homeostasia.js`) y el de Spotify transfer (`js/views/transferir.js`) etiquetan cada subida con el id crudo de la playlist (`PL...`, `OL...`, o el `spotify:playlist:<id>` histórico). El cliente asume que algo creará la carpeta por él.
2. **El Worker rechazaba con 404 al publicar si el folder no existía** (`catalog-actions.js:addBuzonSongs`). Ninguna de las publicaciones se recuperaba hasta migrar el cliente a crear la carpeta antes — trabajo grande, la playlist se estaba subiendo ahora.
3. **El cliente tragaba silenciosamente el error del publish** (`subida-estado.js:672-676`): un `try { await publishToCatalog(...) } catch (error) { console.warn(...) }` sin reintento, sin marcar la entry fallida. La entry avanzaba a `S.PUBLISHING`, el polling por título nunca encontraba la canción, caía a `S.SLOW` y después a `S.ERROR` sin opción real de recuperación. El audio quedaba muerto en R2.

Además, el conversor externo (`yttowav.org`) tiene cuota de 40 descargas/día por IP. Para una playlist de 96 pistas desde la web — donde todas las peticiones salen con la IP del Worker, compartida por todos los visitantes — se agota rápido y bloquea a terceros sin aviso.

## Decisión

### 1. Auto-crear la carpeta en el publish (server)

`addBuzonSongs` (`worker/src/catalog-actions.js`), ante un `folder_id` que no existe:

- Valida contra `^[A-Za-z0-9_-]{1,64}$` (rechaza basura con 400 claro).
- Añade un folder nuevo con `id = folder_id` (tal cual lo envió el cliente), `name = incoming.folder_name || incoming.album || folder_id`, `parent_id = null`.
- Si el id matchea `^(PL|OL|RD|UU|FL)` (patrones YouTube playlist), guarda también `youtube_playlist_id = folder_id` como metadata.

Commit: `6245919`.

### 2. El cliente envía `folder_name` real

`frontend/web/js/app.js:publishToCatalog` y `mobile/lib/upload_tracker.dart` añaden al payload `folder_name: item.album.name` (web) / `item.albumName` (APK) cuando existe. Así la carpeta auto-creada sale con el título bonito de la playlist, no el id crudo.

Commit: `fe89f38`.

### 3. El cliente no traga errores del publish

`subida-estado.js` clasifica la respuesta del publish:

- `409 BuzonDuplicateError` → silencio (ya existe, la capa superior lo trata como success).
- `423 / 503 / 504 / 429 / red` → 3 reintentos con backoff 1-2-4 s.
- Cualquier otro (`404 / 400 / 500 / …`) → `dispatch { type: 'error', retryable: true }`. El tracker lo muestra como «Error: …» con botón «Reintentar» que relanza el publish con el server ya arreglado.

APK (`upload_tracker.dart`): paridad. `BuzonDuplicateException` → `UploadStage.published` (antes `failed` mal mapeado). Resto → `UploadStage.failed` con mensaje real (antes polling silencioso que no avisaba a nadie).

Commit: `3ea06b2`.

### 4. Pool de upstreams de conversión con failover 5 min

Nuevo pool en `frontend/web/server/youtube-common.js`:

- `CONVERT_UPSTREAMS` (coma-separada en `wrangler.toml`, default `[yttowav]`).
- `isConverterUpstreamUp` / `markConverterUpstreamDown` — memoria por isolate, TTL 5 min, mismo patrón que `YOUTUBE_UPSTREAMS` (ADR-0038).
- `encodeConverterJobId(index, raw)` / `decodeConverterJobId(jobId)` — prefijo `<index>#<rawJobId>` para que `/status/<jobId>` y `/download/<jobId>` sepan a qué upstream devolver. Compat con jobIds sin prefijo (asume índice 0).

`handleConvert`, `handleStatus`, `handleDownload` ahora reciben `env` y recorren el pool; `handleConvert` marca «caído 5 min» ante `429 / 5xx` y pasa al siguiente. Un `422` (vídeo bad) se devuelve directo al cliente sin reintentar en otro upstream (es el vídeo, no el servicio).

Para añadir un segundo conversor (p. ej. yt-dlp local vía Cloudflare Tunnel) basta con cambiar `CONVERT_UPSTREAMS = "https://convert.cometia.es,https://api.yttowav.org"` en `wrangler.toml` y redesplegar. **Sin tocar código**.

Commits: `a34e7a3` (infra), `bfe4b09` (handlers conectados).

### 5. Botón «Vaciar historial» en la UI (`fa9cd71`)

Fuera del alcance estricto del ADR pero del mismo incidente: tras el bug, el único modo de limpiar el tracker fantasma era pegar 20 líneas de JavaScript en consola. Ahora un botón en la vista de «Tus subidas» limpia `localStorage['reminiscencia.subidas']` + `indexedDB['reminiscencia-audio-local']` + el estado en memoria del tracker, con `confirm()` antes.

**Corregido el 2026-12-29.** Esa base guarda también las canciones que solo están en ese navegador (ADR-0012), y se borraban con las demás. Además, la página la tiene abierta: el borrado no se hacía hasta recargar, y mientras tanto la lista seguía igual. Ahora (`clearUploads` en `js/app.js`, `clearAll` en `js/cuidador/subida-estado.js`):

- Quita solo las copias de subidas (`pending: true`) y para lo que esté convirtiéndose, enviándose o esperando.
- Tira del servidor lo que llegó (`POST /api/admin/rescate/descartar`). Sin eso, el reconciliador (ADR-0058) publica a los 10 minutos cualquier audio que quede en `entrada/`. Por eso cada subida apunta las carpetas que usa (`uploadIds`) antes de enviar.
- Pregunta con la ventana de la app (`confirmDialog`), no con la del navegador.

## Consecuencias

- 🟢 Importar playlists de YouTube o Spotify ya no deja audio huérfano en R2 cuando la carpeta no existe.
- 🟢 Añadir un segundo (o quinto) conversor es cambiar una variable de entorno — sin PR, sin despliegue extra del cliente.
- 🟢 Un error del publish deja de ser invisible: aparece en la UI, con botón «Reintentar» que ahora funciona.
- 🟢 El usuario tiene camino limpio de recuperación cuando ve fantasmas (botón «Vaciar historial»).
- 🟡 **Las carpetas auto-creadas rompen la convención `F+hash` del resto del catálogo.** Se quedan con `id = PL...` (o el id de origen que venga). Esto afecta a `edit-remote.js:142`, que discrimina song_id vs folder_id por `id.startsWith('F')`: una edición sobre una carpeta `PL...` la trata mal silenciosamente. **Plan**: en una iteración posterior, el Worker debería generar un `F+hash16` sintético y guardar el `PL...` solo como `youtube_playlist_id` metadata; el cliente mantendría la mapa `playlistId ↔ folderId` en el catálogo.
- 🟡 La suite `web-e2e` sigue con 6 bloques `.skip` (ADR-0052 no migrado al nuevo flujo `/api/catalogo/edit` + presigned R2). Fuera del alcance de este ADR.
- 🟡 Durante el incidente del 14-dic quedaron carpetas basura en producción (nombre = id crudo). Se limpiaron a mano (mover canciones a Mix + delete_folder). Con el fix #2 de este ADR, los nuevos imports ya salen con nombre bueno.

## Alternativas descartadas

- **Hacer que el cliente cree la carpeta antes de subir.** Correcto pero grande: tocar homeostasia + spotify-transfer + lógica de ordenamiento + mapa playlist→folder en el catálogo. Lo dejamos para la iteración de limpieza (apunte 🟡 arriba). Entretanto, el auto-create del server tapa el 404 y devuelve al usuario una biblioteca funcional.
- **Montar yt-dlp en un VPS propio o en Oracle Free Tier.** El usuario pidió explícitamente no usar VPS ni cuentas nuevas. El pool permite reemplazar o complementar `yttowav.org` con cualquier otro converter sin comprometerse con una plataforma concreta.
- **Rotación ciega sin memoria de caídas.** El patrón de `YOUTUBE_UPSTREAMS` ya tiene memoria 5 min por host; copiarlo evita machacar a un upstream caído mientras el otro responde bien.

## Post-publicación

- **2026-12-19:** añadido 3er upstream `reminiscencia-convert.onrender.com` (Docker en Render free, backup always-on cuando el Mac está apagado). Pool final: `[Mac, Render, yttowav]`. Render se duerme a los 15 min sin tráfico; el cron horario `0 * * * *` del Worker (`/api/admin/convert-pool-health`) lo mantiene despierto.
- **2026-12-19:** auto-update semanal de `yt-dlp` en Render vía `.github/workflows/convert-server-ytdlp-bump.yml` (cron domingos 05:00 UTC). Modifica `convert-server/.ytdlp-bump` → push → Render redeploya → Dockerfile ejecuta `pip install --upgrade yt-dlp`. Lanzable a mano con `gh workflow run convert-server-ytdlp-bump.yml` cuando YouTube rompa APIs entre semana.
- **2026-12-19:** notificaciones push vía [ntfy.sh](https://ntfy.sh) (gratis, sin registro) cuando un upstream del pool lleva 3 checks horarios seguidos caído (~3h). `env.NTFY_TOPIC` en `worker/wrangler.toml` (topic generado con `openssl rand -hex 16`). El user se suscribe al mismo topic desde la app ntfy (iOS/Android) y recibe push al móvil. Si `NTFY_TOPIC` está vacío, se mantiene el fallback de solo `console.error` (visible con `wrangler tail`). Tests: `tests/web-unit/convert-pool-health.test.mjs` (8 tests, 3 nuevos para ntfy).
- **2027-01-01:** con el Mac dormido o apagado no se podía bajar nada de YouTube. Cloudflare contesta **530** por él, ese código no estaba en la lista de «conversor caído» y el Worker lo daba por «vídeo rechazado» (422) sin probar la reserva. Ahora cuenta como caído cualquier código del 500 en adelante, y también que conteste una página en lugar del JSON del conversor (`converterIsDown`). Si el Mac se duerme con una canción a medias, `/status` contesta 404 y los clientes crean otro trabajo, que ya va a la reserva. Una visita cada 5 minutos mantiene despierta la reserva (`wakeBackupConverters`): la comprobación de cada hora no bastaba, porque Render la duerme a los 15 minutos. **La reserva sola no es suficiente:** medido ese día, YouTube le deja 1 de cada 8 vídeos («confirma que no eres un bot»). Por eso la app los baja ella misma (ADR-0063).
