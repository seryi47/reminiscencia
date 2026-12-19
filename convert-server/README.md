# reminiscencia-convert-server

Réplica del `server.py` del Mac para Render.com (free tier). Backup del pool
`CONVERT_UPSTREAMS` del Worker cuando el Mac esté apagado.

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
CONVERT_UPSTREAMS = "https://convert.cometia.es,https://reminiscencia-convert.onrender.com,https://api.yttowav.org"
```
Y `wrangler deploy` del Worker.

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

## Free tier limits (Render)

- 512 MB RAM
- 0.1 CPU
- 750 h/mes compute (= 24/7 para 1 instancia)
- Se duerme tras **15 min sin tráfico** (Free tier). Para evitarlo:
  - Health check cada 10 min (automático desde Render)
  - O upgrade a $7/mes para always-on real
- 100 GB bandwidth/mes (~10.000 canciones = suficiente para uso personal)

## Cuándo se usa cada upstream del pool

El Worker prueba en orden hasta encontrar uno "up":
1. **Mac** (convert.cometia.es) — más rápido, 8 workers, sin cuota
2. **Render** (reminiscencia-convert.onrender.com) — backup always-on, 4 workers
3. **yttowav** (api.yttowav.org) — último respaldo externo, 40/día/IP

Si uno falla, el Worker lo marca "caído 5 min" y pasa al siguiente.
