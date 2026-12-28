# ADR-0058 — Reconciliador de subidas huérfanas en el Worker

Fecha: 2026-12-25 (tarde).  
Estado: aceptado, en producción con el Worker de esta misma fecha. Desde [ADR-0059](ADR-0059-el-audio-antes-que-la-cancion.md)
(2026-12-28) el audio va SIEMPRE antes que la fila, también aquí, y el move del publish (componente 3) ya no existe.  
Reemplaza (como sucesor conceptual): la cadena de parches de ADR-0057 (move privado→público por upload_id).  
Autor: Claude Opus 4.7.

## Contexto

Durante la segunda quincena de diciembre de 2026 se produjo una racha de incidencias en las subidas desde la APK y la web: canciones que aparecían en el catálogo con `/audio/<id>.opus` 404, canciones que se escuchaban desde el reproductor local pero nunca llegaban al catálogo, y un bucket privado con decenas de huérfanas acumuladas. Se parchearon cinco causas distintas:

| Commit | Problema concreto |
| --- | --- |
| `d6a1587` (24-dic) | `handleBuzonPublish` no movía los bytes al público. Se añadió `matchAndMoveOrphanedUploads` iterando TODO el bucket privado. |
| `189c5ab` (25-dic) | Con 30+ huérfanas acumuladas, el barrido completo agotaba el CPU del Worker. Se añadió filtro por `size`. |
| `625c569` (25-dic) | El cliente no mandaba `upload_id` → el Worker tenía que adivinar por sha256. Se propagó `upload_id` + `r2_key` desde APK y web. |
| `d81b47f` (25-dic p.m.) | El `request.clone().json()` ejecutado DESPUÉS de `withLockedWrite` devolvía `null` (stream ya consumido). Las tres correcciones anteriores estaban inertes en producción. Se movió el `clone()` arriba. |
| ADR-0057 | Documentación de todo lo anterior. |

Pese a verificar `d81b47f` en producción con un end-to-end real (HEAD 200 a la primera), el usuario volvió a encontrar una canción huérfana (YUNG BEEF - METALLICA, uploadId `01a2aca9-f4a1-7000-a37a-978e09b152a4`) y mostró frustración por tener que rescatar manualmente tras cada fix. Se lanzó una **auditoría de raíz** sobre todo el flujo (APK `shared_upload.dart`, `upload_tracker.dart`, `presigned_upload.dart`, `youtube_importer.dart` + Worker `catalog-api.js`, `rescate.js`, `/api/subir` legacy).

## Causas raíz identificadas

El diagnóstico encontró **siete** rutas por las que una subida puede quedar huérfana. La causa dominante no es ninguno de los bugs concretos parcheados, sino la **arquitectura**: toda la cadena publish → move depende de que el cliente lleve la subida hasta el final. Cualquier fallo intermedio queda sin reparar hasta que el usuario se queja.

1. **No hay reconciliador periódico** (causa dominante). Nadie cierra el bucle `entrada/*` ↔ catálogo salvo intervención manual.
2. **El move privado→público corre en `waitUntil` sin reintento ni persistencia**. Si el isolate se recicla, R2 PUT falla o el CPU se agota, el cliente ya vio 200 y jamás sabe que falló.
3. **`UploadTracker.restore()` marca como `slow` y abandona** publicaciones viejas en lugar de reintentar. Una APK cerrada >40 min con un upload en stage `publishing` no se recupera.
4. **`_publishToWorker` no persiste fallos como re-publicables**. Si cierras la app antes del retry manual, se descarta.
5. **El flujo legacy `/api/subir` (chunked)** delega el publish al cliente DESPUÉS del upload. Si el móvil cierra la app entre "chunk final" y "POST /api/buzon/publish", queda huérfano para siempre.
6. **Sin retry con back-off** en el publish. Ráfaga de errores → cola rota.
7. **Cero observabilidad**. Nos enterábamos solo porque el usuario avisaba.

## Decisión

Añadimos un **reconciliador periódico en el Worker** que cierra el bucle de forma autónoma sin depender del cliente. Esto no reemplaza el flujo normal (publish + move explícito tras `/api/buzon/publish`), que sigue siendo la vía rápida (<2 s) y debe seguir acertando la mayoría de las veces. El reconciliador es la **red de seguridad** que convierte un fallo en el camino feliz en un retraso de ≤5 min, en vez de una huérfana permanente.

### Componentes

1. **`worker/src/reconciler.js` → `reconcileOrphanedUploads(env, opts)`**. Para cada upload en `entrada/<uploadId>/` con edad ≥ `ageMinSec` (90 s por defecto):
   - Lee los bytes (combina chunks si es el flujo legacy).
   - Calcula sha256.
   - Si **matchea** una fila del catálogo sin audio público → MUEVE a `audio/<songId>.opus` (idempotente: no sobrescribe).
   - Si **no matchea** y hay título inferible (manifiesto o filename) → PUBLICA la fila vía `addBuzonSongs` y mueve.
   - Si no es publicable ni matcheable y lleva > `ageMaxHours` (24 h) → se deja intacto (no borra; el usuario decide).
   - Presupuesto duro: `MAX_UPLOADS_PER_RUN = 10` por ejecución para no agotar el CPU del isolate (scheduled handler tiene 30 s en Cloudflare).

2. **Cron `*/5 * * * *`** en `wrangler.toml` (+ rama en `handleScheduled` de `index.js`). El cron dispara el reconciliador cada 5 min. Con 10 uploads/tick, el throughput agregado es 120 uploads/h — holgado para las peores rachas vistas.

3. **Move síncrono para el caso explícito** (`handleBuzonPublish`). El move con `upload_id` + `r2_key` ya era O(1); antes se lanzaba en `waitUntil` (asíncrono tras devolver 200). Ahora se hace `await` SÍNCRONO antes de la respuesta: el cliente ve 200 solo cuando el audio ya está en `/audio/<id>.opus`. Elimina la ventana de carrera donde el móvil consultaba `/audio/` 100 ms después de `publish` y recibía 404. El fallback por sha256 masivo (hasta decenas de huérfanas) se mantiene en `waitUntil` porque puede agotar el CPU.

4. **Endpoint `GET /api/admin/salud-subidas`** (admin, X-Auth). Devuelve `{entries_pending, oldest_age_sec, entries, last_reconcile}`. Permite responder "¿va bien?" sin mirar `wrangler tail`.

5. **Endpoint `POST /api/admin/reconciliar?max=10`** (admin, X-Auth). Dispara el reconciliador manualmente tras un deploy o incidente, con el mismo budget que el cron.

6. **Persistencia de métricas**: cada run escribe su resumen en `metrics/reconciler_last.json` del bucket público.

### Invariantes

- **Idempotente**: dos ejecuciones seguidas no duplican canciones ni pisan audio público existente. Si una fila ya tiene su `/audio/<id>.opus` y el fichero privado lleva ahí 10 min, el reconciliador lo detecta, limpia el privado y no toca el público.
- **Seguro ante colisión de sha256**: imposible (sha256 es 256 bits); dos canciones distintas con el mismo sha256 son el mismo audio.
- **Nunca borra sin publicar**: si no sabe qué hacer con un huérfano, lo deja. Solo el humano (vía `POST /api/admin/rescate/descartar`) puede borrarlo.
- **Budget acotado**: 10 uploads por tick × 12 ticks/h = 120 uploads/h. Si en algún momento la cola crece por encima de eso, se verá en `/api/admin/salud-subidas` como `entries_pending` creciendo.
- **Cliente moderno con `upload_id` + `r2_key`** (APK ≥1.4.76 y web): move síncrono < 2 s. El reconciliador es solo red de seguridad, no camino principal.
- **Cliente legacy `/api/subir` (chunked)**: ahora el reconciliador publica y mueve automáticamente desde el manifiesto. Los clientes con bugs en su publish quedan cubiertos.

### Cobertura por causa raíz

| Causa | Cubierto por |
| --- | --- |
| 1 (sin reconciliador) | Reconciliador + cron */5 |
| 2 (waitUntil sin reintento) | Move síncrono + reconciliador como red |
| 3 (`slow` abandona) | Reconciliador publica solo si ha pasado ≥90 s |
| 4 (publish sin persistencia) | Reconciliador reintentará aunque la APK no |
| 5 (legacy chunked sin publish auto) | Reconciliador publica desde manifiesto |
| 6 (sin back-off) | Cron se encarga: 12 intentos/h por upload |
| 7 (sin observabilidad) | `/api/admin/salud-subidas` + métricas persistidas |

## Pendiente intencional

- **APK con retry exponencial 24 h en WorkManager**. El reconciliador es suficiente para el 99% de casos; el retry en cliente solo ganaría latencia en el 1% restante. Se pospone a una ADR futura si se detecta que hace falta.
- **Dead-letter bucket** tras N ciclos sin resolución. Hoy el huérfano >24 h se logea sin borrar; con la cantidad de tráfico actual no hemos visto ninguno. Se añadirá cuando haya datos reales que lo justifiquen.
- **Probe sintético diario** (sube un audio-test y comprueba `/audio/` 200). Deseable pero no imprescindible: `/api/admin/salud-subidas` ya avisa de deriva.

## Alternativas descartadas

- **Reintentar el move en memoria con try/retry en handleBuzonPublish**. Rechazado: añade complejidad y no cubre el flujo `/api/subir` legacy (donde el cliente no llama a publish).
- **Hacer que el cliente consulte `HEAD /audio/<id>.opus` tras publish y reintente si 404**. Rechazado: multiplica llamadas; no ayuda si el cliente se cierra; sigue dependiendo del cliente.
- **Dead-letter inmediato tras 1 fallo**. Rechazado: haría imposible la autorrecuperación en incidentes transitorios (R2 degradado, etc.).
- **Cron cada 1 min en vez de cada 5**. Rechazado: 1 min multiplica llamadas al Worker por 5 sin ganar casi nada (latencia media reduce de 150 s a 30 s). Con 5 min, la peor espera es 300 s, aceptable.

## Verificación

- 8 pruebas unitarias nuevas en `tests/web-unit/reconciler.test.mjs` cubren los 7 casos del flujo (match a fila, publish desde manifiesto, presigned, basura <10 KB, upload joven, presupuesto, idempotencia) + persistencia de métricas. Suite global: 1419/1419 verde.
- `wrangler deploy --dry-run` empaqueta el Worker sin errores con el nuevo cron y los dos endpoints.
- Huérfano YUNG BEEF - METALLICA (uploadId `01a2aca9-f4a1-7000-a37a-978e09b152a4`, sha `459837c0…`, 225 s, 1.391 MB) rescatado automáticamente por el reconciliador en el primer tick tras el deploy.
