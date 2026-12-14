"""Rescata subidas atascadas SOPORTANDO sha256 duplicados.

Diferencias con rescatar_subidas_atascadas.py (v1):
  - Publica canción a canción, no en bulk, para que un 409 de una sola no
    aborte el rescate entero.
  - Si llega 409 (sha256 ya publicado), busca el song_id ya existente en el
    catálogo y reutilizalo para `finalizar` (así el audio/<song_id>.opus
    público queda refrescado y se limpia la entrada R2).
  - Soporta tanto el flujo legacy (manifiesto + chunks) como el flujo
    presigned (fichero único), gracias al cambio en worker/src/rescate.js.

Uso:
  python3 scripts/rescatar_subidas_atascadas_v2.py --aplicar
"""
import argparse
import json
import subprocess
import sys
import urllib.request

BASE = "https://reminiscencia.cometia.es"


def get_auth():
    r = subprocess.run(
        ["security", "find-generic-password", "-a", subprocess.getoutput("echo $USER"),
         "-s", "reminiscencia-worker-auth", "-w"],
        capture_output=True, text=True,
    )
    if r.returncode != 0:
        print("No se pudo leer AUTH_PASSWORD del llavero."); sys.exit(1)
    return r.stdout.strip()


def http(method, url, auth=None, body=None, timeout=120):
    headers = {
        "Accept": "application/json",
        "User-Agent": "Mozilla/5.0 (rescate-v2)",
    }
    if auth:
        headers["X-Auth"] = auth
        headers["X-Actor"] = "rescate-v2"
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read())
        except Exception:
            return e.code, {"ok": False, "error": str(e)}


def build_sha_index(catalog):
    """catalog['catalog']['songs'] es una lista de {id, title, sha256, public,...}."""
    songs = (catalog.get("catalog", {}) or {}).get("songs") or catalog.get("songs") or []
    return {s.get("sha256"): s.get("id") for s in songs if s.get("sha256") and s.get("id")}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--aplicar", action="store_true", required=True)
    args = ap.parse_args()

    auth = get_auth()

    # 1) Catálogo actual
    st, cat = http("GET", f"{BASE}/api/catalogo/latest")
    if st != 200:
        print("Error catálogo:", cat); sys.exit(1)
    sha_to_id = build_sha_index(cat)
    print(f"Catálogo v{cat.get('version')} con {len(sha_to_id)} canciones indexadas por sha256.")

    # 2) Entradas pendientes
    st, data = http("GET", f"{BASE}/api/admin/entradas-pendientes", auth=auth)
    if st != 200:
        print("Error listando:", data); sys.exit(1)
    entries = data["entries"]
    print(f"Entradas pendientes en R2: {len(entries)}")

    published = 0
    republished = 0  # se fusionan con canciones existentes (duplicados sha256)
    finalized = 0
    errors = []

    for i, e in enumerate(entries, 1):
        uid = e["uploadId"]

        # 2.1) Preparar (idempotente: deja combined.opus en R2)
        st, p = http("POST", f"{BASE}/api/admin/rescate/preparar?uploadId={uid}", auth=auth)
        if st != 200 or not p.get("ok"):
            msg = p.get("error", p)
            print(f"[{i}/{len(entries)}] {uid[:12]} preparar FAIL: {msg}")
            errors.append((uid, "preparar", msg)); continue
        sha = p["sha256"]
        title = p["title"]

        # 2.2) ¿Ya existe esa canción en el catálogo (unpublished o no)?
        existing_id = sha_to_id.get(sha)
        song_id = None
        action = None
        if existing_id:
            song_id = existing_id
            action = "repub"
        else:
            # Publicar como canción nueva (bulk de 1)
            songs_payload = [{
                "title": title,
                "sha256": sha,
                "duration_s": p["duration_s"],
                "size_bytes": p["size_bytes"],
                "codec": "opus",
                "public": True,
                "source": "rescate-v2-2026-12-14",
            }]
            # No forzamos if_match: el Worker usa versión actual al momento.
            st2, pub = http("POST", f"{BASE}/api/buzon/publish", auth=auth,
                            body={"songs": songs_payload}, timeout=60)
            if st2 == 200 and pub.get("ok"):
                added = pub.get("event", {}).get("added") or []
                rpub = pub.get("event", {}).get("republished") or []
                if added:
                    song_id = added[0]["id"]
                    action = "nueva"
                    sha_to_id[sha] = song_id
                    published += 1
                elif rpub:
                    song_id = rpub[0] if isinstance(rpub[0], str) else rpub[0].get("id")
                    action = "repub-auto"
                    sha_to_id[sha] = song_id
                    republished += 1
                else:
                    print(f"[{i}/{len(entries)}] {uid[:12]} publicada pero sin id devuelto: {pub}")
                    errors.append((uid, "publish-no-id", pub)); continue
            elif st2 == 409:
                # Carrera: alguien más la añadió. Refresca catálogo y reintenta lookup.
                st3, cat3 = http("GET", f"{BASE}/api/catalogo/latest")
                sha_to_id = build_sha_index(cat3)
                existing_id = sha_to_id.get(sha)
                if existing_id:
                    song_id = existing_id
                    action = "repub-409"
                else:
                    print(f"[{i}/{len(entries)}] {uid[:12]} 409 sin id: {pub}")
                    errors.append((uid, "409-sin-id", pub)); continue
            else:
                print(f"[{i}/{len(entries)}] {uid[:12]} publish HTTP {st2}: {pub}")
                errors.append((uid, "publish", pub)); continue

        # 2.3) Finalizar: mover combined.opus a audio/<song_id>.opus y limpiar entrada/
        st3, f = http("POST", f"{BASE}/api/admin/rescate/finalizar?uploadId={uid}", auth=auth,
                      body={"songId": song_id}, timeout=60)
        if st3 == 200 and f.get("ok"):
            finalized += 1
            print(f"[{i}/{len(entries)}] {uid[:12]} {action} {song_id} ({round(f['movedBytes']/1024,1)} KB) {title[:40]}")
        else:
            print(f"[{i}/{len(entries)}] {uid[:12]} finalizar FAIL: {f}")
            errors.append((uid, "finalizar", f))

    print()
    print("=== RESUMEN ===")
    print(f"Publicadas NUEVAS:         {published}")
    print(f"Republicadas auto (unpub): {republished}")
    print(f"Finalizadas (audio+limpia): {finalized}")
    print(f"Errores:                   {len(errors)}")
    if errors:
        for e in errors[:15]:
            print(" ", e)

    print()
    print("Para limpiar el navegador del usuario:")
    print("  localStorage.removeItem('reminiscencia.subidas'); location.reload();")


if __name__ == "__main__":
    main()
