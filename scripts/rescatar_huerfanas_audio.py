#!/usr/bin/env python3
"""Rescata canciones huérfanas: metadata en el catálogo R2 pero `audio=null`, con el fichero
`audio/<id>.opus` ya presente en el bucket público.

Causa (2026-12-20): un bug del pipeline antiguo `biblioteca.yml` (retirado por ADR-0052) que
guardaba el fichero en R2 pero no actualizaba el campo `audio` del catálogo. ADR-0054 y el
`rescatar_subidas_atascadas_v2.py` (commit 3ea06b2, 2026-12-14) rescataron 165; este script
rescata las 239 restantes.

Comportamiento:
  --rescatar     ÚNICAS (sin duplicado por título+artista en canciones con audio): manda
                 `link_audio_by_id` por cada una (nueva acción en catalog-actions.js).
  --purgar-dup   DUPLICADAS (ya existe otra canción con mismo title+artist y audio): las
                 elimina con `delete_song`. Las 157 únicas quedan intactas (deben rescatarse).
  --purgar-dup --rescatar: ambas cosas, en ese orden (purga primero, rescate después).
  --aplicar      obligatorio para hacer cambios de verdad; sin esta bandera es dry-run.

Credenciales: lee `AUTH_PASSWORD` del llavero de la Mac (`reminiscencia-worker-auth`), igual
que los otros scripts.
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

BASE = "https://reminiscencia.cometia.es"
USER_AGENT = "Mozilla/5.0 (rescate-huerfanas 2026-12-20)"


def auth_from_keychain() -> str:
    user = os.environ.get("USER") or subprocess.getoutput("whoami").strip()
    res = subprocess.run(
        ["security", "find-generic-password", "-a", user, "-s", "reminiscencia-worker-auth", "-w"],
        capture_output=True, text=True,
    )
    if res.returncode != 0:
        print("No se pudo leer AUTH_PASSWORD del llavero.", file=sys.stderr)
        sys.exit(1)
    return res.stdout.strip()


def http_json(method: str, url: str, auth: str | None = None, body=None, timeout: int = 60):
    headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
    if auth:
        headers["X-Auth"] = auth
        headers["X-Actor"] = "rescate-huerfanas-2026-12-20"
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read())
        except Exception:
            return e.code, {"ok": False, "error": str(e)}


def head_audio_size(song_id: str, timeout: int = 20) -> int | None:
    req = urllib.request.Request(
        f"{BASE}/audio/{song_id}.opus",
        method="HEAD",
        headers={"User-Agent": USER_AGENT},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            return int(resp.headers.get("Content-Length", "0")) or None
    except Exception:
        return None


def classify(songs: list[dict]) -> tuple[list[dict], list[dict], list[dict]]:
    """Devuelve (huérfanas_únicas, huérfanas_duplicadas, canciones_con_audio).
    Clave de duplicado = (title.lower.strip, artist.lower.strip)."""
    with_audio = [s for s in songs if s.get("audio")]
    no_audio = [s for s in songs if not s.get("audio")]

    def key(s): return (
        (s.get("title") or "").strip().lower(),
        (s.get("artist") or "").strip().lower(),
    )

    present_keys = {key(s) for s in with_audio}
    uniques, dupes = [], []
    for s in no_audio:
        (dupes if key(s) in present_keys else uniques).append(s)
    return uniques, dupes, with_audio


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rescatar", action="store_true", help="rescatar las huérfanas únicas")
    ap.add_argument("--purgar-dup", action="store_true", help="eliminar las huérfanas duplicadas")
    ap.add_argument("--aplicar", action="store_true", help="aplicar cambios (sin esto, dry-run)")
    ap.add_argument("--pause-ms", type=int, default=200, help="pausa entre llamadas")
    args = ap.parse_args()

    if not args.rescatar and not args.purgar_dup:
        print("Nada que hacer: usa --rescatar y/o --purgar-dup (y --aplicar para hacerlo real).")
        sys.exit(1)

    print(f"Modo: {'APLICAR' if args.aplicar else 'DRY-RUN'}")
    auth = auth_from_keychain()

    st, cat = http_json("GET", f"{BASE}/api/catalogo/latest")
    if st != 200:
        print("Error leyendo catálogo:", cat); sys.exit(1)
    songs = cat.get("songs", [])
    print(f"Catálogo v{cat.get('version')} con {len(songs)} canciones.")

    uniques, dupes, _ = classify(songs)
    print(f"Huérfanas únicas: {len(uniques)} · duplicadas: {len(dupes)}")

    counters = {"purgadas": 0, "rescatadas": 0, "errores": 0, "sin_fichero": 0, "ya_tenia_audio": 0}

    # 1) Purgar duplicadas
    if args.purgar_dup:
        print()
        print(f"=== PURGA de {len(dupes)} duplicadas ===")
        for i, s in enumerate(dupes, 1):
            label = f"[{i}/{len(dupes)}] {s['id']} — {s.get('artist','?')[:25]} / {s.get('title','?')[:40]}"
            if not args.aplicar:
                print(f"  (dry-run) {label}")
                continue
            st, resp = http_json(
                "POST", f"{BASE}/api/catalogo/edit", auth=auth,
                body={"action": "delete_song", "params": {"song_id": s["id"]}},
            )
            if st == 200:
                counters["purgadas"] += 1
                print(f"  OK {label}")
            else:
                counters["errores"] += 1
                print(f"  ERR [{st}] {label} :: {resp}")
            time.sleep(args.pause_ms / 1000)

    # 2) Rescatar únicas: HEAD cada una y link_audio_by_id
    if args.rescatar:
        print()
        print(f"=== RESCATE de {len(uniques)} únicas ===")
        for i, s in enumerate(uniques, 1):
            label = f"[{i}/{len(uniques)}] {s['id']} — {s.get('artist','?')[:25]} / {s.get('title','?')[:40]}"
            size = head_audio_size(s["id"])
            if not size:
                counters["sin_fichero"] += 1
                print(f"  SIN FICHERO {label} (saltada; no está en R2)")
                continue
            if not args.aplicar:
                print(f"  (dry-run) {label} size={size}")
                continue
            st, resp = http_json(
                "POST", f"{BASE}/api/catalogo/edit", auth=auth,
                body={"action": "link_audio_by_id", "params": {"song_id": s["id"], "size_bytes": size}},
            )
            if st == 200:
                counters["rescatadas"] += 1
                print(f"  OK {label} size={size}")
            elif st == 409 and "ya tiene audio" in str(resp):
                counters["ya_tenia_audio"] += 1
                print(f"  SKIP {label} (ya tenía audio tras refetch)")
            else:
                counters["errores"] += 1
                print(f"  ERR [{st}] {label} :: {resp}")
            time.sleep(args.pause_ms / 1000)

    print()
    print("Resumen:", counters)


if __name__ == "__main__":
    main()
