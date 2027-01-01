# reminiscencia-convert-server

Réplica del `server.py` del Mac para Render.com (free tier). Backup del pool
`CONVERT_UPSTREAMS` del Worker cuando el Mac esté apagado.

**No sustituye al Mac.** Medido el 2027-01-01, YouTube le deja 1 de cada 8 vídeos: a los
servidores les pide que demuestren que no son un bot. Solo lo usa la web, y la APK cuando
YouTube no le da el audio a ella (ADR-0063).

## Despliegue en Render (una vez)

1. [https://render.com](https://render.com) → Sign in with GitHub (OAuth).
2. **New +** → **Blueprint** → elige el repo `seryi47/reminiscencia`.
3. Render detectará `convert-server/render.yaml` automáticamente.
4. Clic **Apply**.
5. Espera ~5 min. Al finalizar tendrás una URL tipo
   `https://reminiscencia-convert.onrender.com`.

## Post-despliegue

En `worker/wrangler.toml` añadir la URL al pool:
```toml
CONVERT_UPSTREAMS = "https://convert.cometia.es,https://reminiscencia-convert.onrender.com"
```
Y push a `main`: lo despliega Workers Builds.

## API (compatible con yttowav.org y con el Mac local)

- `POST /api/convert` body `{url, title?}` → `{jobId}`
- `GET  /api/status?jobId=X` → `{status, progress?, downloadUrl?}`
- `GET  /api/download/<jobId>` → stream WAV
- `GET  /` → health check (200 OK con cabecera `X-Reminiscencia-Convert: render`)

## Test local (sin Render)

```bash
cd convert-server
docker build -t reminiscencia-convert .
docker run -p 10000:10000 reminiscencia-convert
curl http://localhost:10000/
```

## Auto-update yt-dlp

yt-dlp cambia cada 2-3 semanas (YouTube rompe APIs sin avisar). Render auto-deploy on
push a `main` solo re-construye si cambia algo en `convert-server/`. Para forzar un
redeploy semanal, el workflow `.github/workflows/convert-server-ytdlp-bump.yml` toca
`convert-server/.ytdlp-bump` cada domingo a las 05:00 UTC y hace commit → Render
redeploya → Dockerfile ejecuta `pip install --no-cache-dir --upgrade yt-dlp`.

Para lanzarlo manualmente (si YouTube rompe algo entre semana):
```bash
gh workflow run convert-server-ytdlp-bump.yml
# o desde GitHub Actions UI → "convert-server ytdlp bump" → Run workflow
```

El Dockerfile ya incluye `--upgrade yt-dlp` en el build, así que cualquier redeploy
(aunque sea manual) saca la última versión.

## Notificaciones (ntfy.sh)

Cuando un upstream del pool (Mac o Render) lleva 3 checks horarios caído
seguidos (~3 horas), el Worker lanza una notificación push vía
[ntfy.sh](https://ntfy.sh) (gratis, sin registro) al topic `NTFY_TOPIC` de
`worker/wrangler.toml`.

**Suscribirse para recibir las notificaciones** (una vez, 2 minutos):

1. Instala la app **ntfy** en el móvil:
   - iOS: https://apps.apple.com/app/ntfy/id1625396347
   - Android: https://play.google.com/store/apps/details?id=io.heckel.ntfy
2. Abre la app → **"+ Subscribe to topic"** → escribe el valor literal de
   `NTFY_TOPIC` (lo encuentras en `worker/wrangler.toml`, línea con `NTFY_TOPIC = "..."`).
3. Server: deja `https://ntfy.sh/` (por defecto).
4. Listo. Cuando un upstream se caiga 3h, recibes push automática en el móvil.

**Probar manualmente** desde terminal:
```bash
curl -X POST "https://ntfy.sh/<topic>" -d "test desde terminal"
```
→ En segundos llega la notificación al móvil (si estás suscrito).

Si NTFY_TOPIC está vacío en `wrangler.toml`, el cron solo logea `console.error` (visible
con `wrangler tail`) sin enviar push.

## Free tier limits (Render)

- 512 MB RAM
- 0.1 CPU
- 750 h/mes compute (= 24/7 para 1 instancia)
- Se duerme tras **15 min sin tráfico** (Free tier). Lo mantiene despierto una visita del
  Worker cada 5 minutos (`wakeBackupConverters`, ADR-0054)
- 100 GB bandwidth/mes (~10.000 canciones = suficiente para uso personal)

## Cuándo se usa cada upstream del pool

El Worker prueba en orden hasta encontrar uno "up":
1. **Mac** (convert.cometia.es) — más rápido, 8 workers, sin cuota
2. **Render** (reminiscencia-convert.onrender.com) — backup always-on, 4 workers, 1 de cada 8 vídeos

yttowav (`api.yttowav.org`) era el tercero; se quitó porque contesta 403 a todo.

Si uno falla, el Worker lo marca "caído 5 min" y pasa al siguiente.
