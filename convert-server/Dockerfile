# Imagen mínima para el conversor yt-dlp. Render construye desde aquí.
FROM python:3.12-slim

# ffmpeg + build tools mínimos (yt-dlp necesita ffmpeg para --extract-audio --audio-format wav).
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# yt-dlp directo con pip (siempre la última). Lo actualizamos al desplegar, YouTube cambia a menudo.
RUN pip install --no-cache-dir --upgrade yt-dlp

WORKDIR /app
COPY server.py /app/server.py

# Render asigna $PORT; el server.py lo lee. Exponemos 10000 como default.
EXPOSE 10000

# Health check (Render lo usa opcionalmente).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://localhost:${PORT:-10000}/ || exit 1

CMD ["python", "/app/server.py"]
