#!/usr/bin/env python3
"""Reminiscencia convert-server — Render.com deploy.

Replica del server.py del Mac (misma API). Se despliega en Render.com free tier
(1 instancia 750h/mes = 24/7) como backup del Mac en el pool `CONVERT_UPSTREAMS`
del Worker.

Pool resultante en `worker/wrangler.toml`:
  CONVERT_UPSTREAMS = "https://convert.cometia.es,https://reminiscencia-convert.onrender.com,https://api.yttowav.org"
                       ↑ Mac                       ↑ Render                            ↑ fallback

Endpoints (compatibles con yttowav.org y con el Mac):
  POST /api/convert     body {url, title?}      → {jobId}
  GET  /api/status?jobId=X                      → {status, progress?, downloadUrl?}
  GET  /api/download/<jobId>                    → stream WAV (Content-Type audio/wav)
  GET  /                                        → health check (200 OK + cabecera)
"""
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

# Configuración de red (env vars):
#   - PORT: Render lo asigna (fijado a algo tipo 10000); Mac local no lo pone → default 7823 (donde apunta
#           el tunnel de Cloudflare).
#   - HOST: en Render debe ser 0.0.0.0 (contenedor Docker, acepta cualquier interface); en Mac basta loopback.
# AUTODETECCIÓN: si PORT viene del entorno, estamos en un host remoto (típicamente Render/Fly/Heroku) y
# por defecto escuchamos en 0.0.0.0; si no, estamos en Mac local y usamos 127.0.0.1. Así el deploy en
# Render funciona aunque la env HOST explícita del render.yaml no se propague (incidente 2026-12-20:
# render.yaml tenía HOST=0.0.0.0 pero Render arrancó con HOST default 127.0.0.1 y el port-scanner no
# encontró puertos abiertos en 0.0.0.0).
_PORT_FROM_ENV = "PORT" in os.environ
HOST = os.environ.get("HOST", "0.0.0.0" if _PORT_FROM_ENV else "127.0.0.1")
PORT = int(os.environ.get("PORT", "7823"))
# Render free tier solo tiene 512MB RAM; reducimos workers y hacemos yt-dlp ligero.
WORKERS = int(os.environ.get("WORKERS", "4"))
JOB_TTL_SECONDS = 3600
WORK_DIR = Path(tempfile.gettempdir()) / "reminiscencia-convert"
WORK_DIR.mkdir(parents=True, exist_ok=True)

YT_URL_RE = re.compile(
    r"^https?://(?:www\.|m\.|music\.)?(?:youtube\.com/watch\?v=|youtu\.be/)([A-Za-z0-9_-]{11})",
)

jobs_lock = threading.Lock()
jobs = {}
executor = ThreadPoolExecutor(max_workers=WORKERS, thread_name_prefix="convert")


def log(*parts):
    msg = " ".join(str(p) for p in parts)
    print(f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}  {msg}", flush=True)


def extract_video_id(url: str):
    match = YT_URL_RE.match(url or "")
    return match.group(1) if match else None


# Fichero de cookies Netscape opcional para saltarse el bloqueo "Sign in to confirm you're not a bot"
# que YouTube aplica cada vez más a yt-dlp (2026-12-20). Cómo generarlo UNA vez:
#   1. En Chrome/Edge/Opera, instala la extensión "Get cookies.txt LOCALLY" (open source).
#   2. Ve a youtube.com logueado con tu cuenta.
#   3. Pulsa la extensión → "Export" → guarda como `youtube-cookies.txt` AL LADO de este server.py
#      (o en /etc/reminiscencia-convert/ si quieres path global).
#   4. Las cookies duran típicamente 3-6 meses; si vuelve a bloquear, re-exporta.
# Sin este fichero se intenta `--cookies-from-browser safari` (Mac local). En Render no hay navegador,
# así que los vídeos bot-protegidos fallarán; el pool cae al siguiente upstream (yttowav).
COOKIES_FILE = Path(__file__).parent / "youtube-cookies.txt"
FALLBACK_BROWSER = os.environ.get("COOKIES_BROWSER", "safari")  # 'safari' en Mac, '' en Render


def _cookie_args():
    if COOKIES_FILE.exists():
        return ["--cookies", str(COOKIES_FILE)]
    if FALLBACK_BROWSER:
        return ["--cookies-from-browser", FALLBACK_BROWSER]
    return []


# Duración mínima aceptable del WAV generado (ADR-0054 ampliado 2026-12-24). Hemos visto a yt-dlp devolver
# returncode=0 con un stream TRUNCADO (3-14 s) para vídeos de 4+ min: el proceso acaba OK pero el audio no.
# En vez de dejar que el cliente baje la basura y luego la rechace con "La descarga salió demasiado corta",
# validamos aquí con ffprobe y marcamos el job como error. El Worker lo verá y, en el flujo de Spotify,
# el fallback probará el siguiente candidato; en el flujo de playlist YouTube, el cliente marca la pista
# como fallida pero sigue con las demás, en vez de entregar un fichero WAV inservible.
MIN_WAV_DURATION_S = 30.0


def _probe_wav_duration(path):  # -> Optional[float], Py3.9 compat
    try:
        result = subprocess.run(
            ["ffprobe", "-hide_banner", "-loglevel", "error",
             "-show_entries", "format=duration", "-of", "default=nk=1:nw=1", str(path)],
            capture_output=True, text=True, timeout=10,
        )
        if result.returncode != 0:
            return None
        return float(result.stdout.strip() or 0.0)
    except Exception:
        return None


def run_convert(job_id: str, url: str, title: str):
    out_dir = WORK_DIR / job_id
    out_dir.mkdir(parents=True, exist_ok=True)
    out_tpl = str(out_dir / "%(id)s.%(ext)s")
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--no-warnings",
        "--quiet",
        "--extract-audio",
        "--audio-format", "wav",
        "--audio-quality", "0",
        "-o", out_tpl,
        *_cookie_args(),
        url,
    ]
    with jobs_lock:
        jobs[job_id]["status"] = "downloading"
    try:
        log("yt-dlp start", job_id, url)
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
        if result.returncode != 0:
            raise RuntimeError(f"yt-dlp exit {result.returncode}: {result.stderr[:500]}")
        wavs = sorted(out_dir.glob("*.wav"))
        if not wavs:
            raise RuntimeError("no WAV generado")
        wav_path = wavs[0]
        dur = _probe_wav_duration(wav_path)
        if dur is None:
            raise RuntimeError("no se pudo leer la duración del WAV con ffprobe")
        if dur < MIN_WAV_DURATION_S:
            # Borramos el WAV truncado para no dejar basura en /tmp.
            try: wav_path.unlink()
            except Exception: pass
            raise RuntimeError(f"audio truncado ({dur:.1f}s < {MIN_WAV_DURATION_S}s); yt-dlp acabó OK pero el stream vino cortado")
        with jobs_lock:
            jobs[job_id].update(status="completed", progress=100, path=str(wav_path))
        log("yt-dlp done", job_id, wav_path, f"dur={dur:.1f}s")
    except Exception as exc:  # noqa: BLE001
        log("yt-dlp failed", job_id, repr(exc))
        with jobs_lock:
            jobs[job_id].update(status="error", error=str(exc)[:500])


def cleanup_old_jobs():
    now = time.time()
    with jobs_lock:
        stale = [jid for jid, j in jobs.items() if now - j["created_at"] > JOB_TTL_SECONDS]
        for jid in stale:
            path = jobs[jid].get("path")
            jobs.pop(jid, None)
            if path:
                shutil.rmtree(Path(path).parent, ignore_errors=True)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        log("http", self.command, self.path, fmt % args)

    def _json(self, status: int, body: dict):
        payload = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("X-Reminiscencia-Convert", "render")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):  # noqa: N802
        cleanup_old_jobs()
        parsed = urlparse(self.path)
        if parsed.path == "/":
            self._json(200, {"ok": True, "service": "reminiscencia-convert", "workers": WORKERS, "deploy": "render"})
            return
        if parsed.path == "/api/status":
            params = parse_qs(parsed.query)
            job_id = (params.get("jobId") or [""])[0]
            with jobs_lock:
                job = jobs.get(job_id)
            if not job:
                self._json(404, {"status": "error", "error": "jobId no encontrado"})
                return
            resp = {"status": job["status"], "progress": job.get("progress", 0)}
            if job["status"] == "completed":
                resp["downloadUrl"] = f"/api/download/{job_id}"
            if job["status"] == "error":
                resp["error"] = job.get("error", "fallo desconocido")
            self._json(200, resp)
            return
        if parsed.path.startswith("/api/download/"):
            job_id = parsed.path[len("/api/download/"):].split("?", 1)[0]
            with jobs_lock:
                job = jobs.get(job_id)
            if not job or job.get("status") != "completed" or not job.get("path"):
                self._json(409, {"ok": False, "error": "la conversión no está terminada"})
                return
            path = Path(job["path"])
            if not path.exists():
                self._json(410, {"ok": False, "error": "fichero caducado"})
                return
            size = path.stat().st_size
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(size))
            self.send_header("X-Reminiscencia-Convert", "render")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Disposition", f'attachment; filename="{job_id}.wav"')
            self.end_headers()
            with path.open("rb") as handle:
                shutil.copyfileobj(handle, self.wfile, length=1024 * 1024)
            return
        self._json(404, {"ok": False, "error": "ruta desconocida"})

    def do_POST(self):  # noqa: N802
        cleanup_old_jobs()
        if urlparse(self.path).path != "/api/convert":
            self._json(404, {"ok": False, "error": "ruta desconocida"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b"{}"
            body = json.loads(raw.decode() or "{}")
        except Exception:  # noqa: BLE001
            self._json(400, {"ok": False, "error": "cuerpo JSON inválido"})
            return
        url = body.get("url", "")
        if not extract_video_id(url):
            self._json(400, {"ok": False, "error": "URL de YouTube inválida"})
            return
        title = (body.get("title") or "")[:200]
        job_id = uuid.uuid4().hex
        with jobs_lock:
            jobs[job_id] = {
                "status": "pending",
                "progress": 0,
                "path": None,
                "error": None,
                "created_at": time.time(),
                "title": title,
            }
        executor.submit(run_convert, job_id, url, title)
        self._json(200, {"jobId": job_id})


def main():
    log("listen", HOST, PORT, "workers:", WORKERS)
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
