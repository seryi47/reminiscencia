#!/usr/bin/env python3
"""Auditoría de integridad de la biblioteca (2026-12-22, sección 9 del user).

Consulta el endpoint admin del Worker `GET /api/catalogo/auditoria` (que cruza el catálogo con
los objetos `audio/*` del bucket R2) y vuelca el resultado a un TSV en el Desktop del maintainer.

Etiquetas (acumulables):
  OK                 Fichero presente y tamaño >= 3500 B/s x duration_s
  SIN_FICHERO        Catálogo tiene la entry pero no hay audio/<id>.opus en R2
  TRUNCADO           Fichero presente pero tamaño < suelo esperado
  DURACION_ANOMALA   duration_s fuera de [10, 7200] s
  SIN_METADATOS      artist vacío/Desconocido o title con pinta de nombre de fichero YouTube
  DUPLICADO_SHA256   Mismo sha256 en más de 1 canción
Y lista aparte:
  HUERFANO_FICHERO   audio/<id>.opus en el bucket sin entry en el catálogo

Modos:
  --dry-run          (default) Solo lee, escribe TSV, no modifica nada
  --self-test        Ejecuta tests sintéticos del serializador TSV y sale
  --reparar          RESERVADO, sin efecto todavía. Las reparaciones destructivas (borrar
                     huérfanos, borrar entries sin fichero) requieren confirmación caso a caso.

Credenciales: AUTH_PASSWORD del llavero Mac (reminiscencia-worker-auth).
"""
import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import date
from pathlib import Path

BASE = "https://reminiscencia.cometia.es"
USER_AGENT = "Mozilla/5.0 (auditar-biblioteca 2026-12-22)"


def auth_from_keychain() -> str:
    user = os.environ.get("USER") or subprocess.getoutput("whoami").strip()
    res = subprocess.run(
        ["security", "find-generic-password", "-a", user,
         "-s", "reminiscencia-worker-auth", "-w"],
        capture_output=True, text=True,
    )
    if res.returncode != 0:
        print("No se pudo leer AUTH_PASSWORD del llavero.", file=sys.stderr)
        sys.exit(1)
    return res.stdout.strip()


def http_get(url: str, auth: str, timeout: int = 180):
    req = urllib.request.Request(url, headers={
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
        "X-Auth": auth,
    })
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.status, json.loads(resp.read())


def write_tsv(path: Path, report: dict) -> None:
    songs = report.get("songs", []) or []
    orphans = report.get("orphans", []) or []
    with path.open("w") as f:
        f.write("# AUDITORIA DE BIBLIOTECA v{} @ {}\n".format(
            report.get("version"), report.get("updated_at")))
        f.write("# counts: {}\n".format(
            json.dumps(report.get("counts", {}), sort_keys=True)))
        f.write("\n## CANCIONES\n")
        f.write("tags\tid\ttitle\tartist\tduration_s\tbucket_size_bytes\tmin_size_bytes\tsha256\tduplicate_ids\n")
        for s in songs:
            f.write("\t".join([
                ",".join(s.get("tags", []) or []),
                s.get("id", ""),
                (s.get("title") or "").replace("\t", " "),
                (s.get("artist") or "").replace("\t", " "),
                str(s.get("duration_s") or ""),
                str(s.get("bucket_size_bytes") or ""),
                str(s.get("min_size_bytes") or ""),
                s.get("sha256") or "",
                ",".join(s.get("duplicate_ids", []) or []),
            ]) + "\n")
        f.write("\n## HUERFANOS (fichero en R2 sin entry en catalogo)\n")
        f.write("id\tbucket_size_bytes\tkey\n")
        for o in orphans:
            f.write("\t".join([
                o.get("id", ""),
                str(o.get("bucket_size_bytes") or ""),
                o.get("key", ""),
            ]) + "\n")


def summarize(report: dict) -> str:
    counts = report.get("counts", {})
    songs_total = len(report.get("songs", []) or [])
    orphans_total = len(report.get("orphans", []) or [])
    lines = [
        f"Catalogo v{report.get('version')} @ {report.get('updated_at')}",
        f"Canciones: {songs_total}",
        f"Huerfanos (fichero sin entry): {orphans_total}",
        "Recuento por etiqueta:",
    ]
    for k in sorted(counts.keys()):
        lines.append(f"  {k:20s}  {counts[k]}")
    return "\n".join(lines)


def self_test() -> int:
    import tempfile
    sample = {
        "ok": True,
        "version": 42,
        "updated_at": "2026-12-22T00:00:00Z",
        "counts": {"OK": 3, "SIN_FICHERO": 1, "TRUNCADO": 1,
                   "DURACION_ANOMALA": 1, "SIN_METADATOS": 1, "DUPLICADO_SHA256": 2,
                   "HUERFANO_FICHERO": 1},
        "songs": [
            {"id": "Sa", "title": "Buena", "artist": "X", "duration_s": 180,
             "sha256": "a" * 64, "bucket_size_bytes": 1_200_000,
             "min_size_bytes": 630_000, "duplicate_ids": [], "tags": ["OK"]},
            {"id": "Sb", "title": "Rota---sin---fichero", "artist": "Desconocido",
             "duration_s": 200, "sha256": "b" * 64,
             "bucket_size_bytes": None, "min_size_bytes": 700_000,
             "duplicate_ids": [], "tags": ["SIN_FICHERO", "SIN_METADATOS"]},
            {"id": "Sc", "title": "Corta", "artist": "Y", "duration_s": 300,
             "sha256": "c" * 64, "bucket_size_bytes": 12_000,
             "min_size_bytes": 1_050_000, "duplicate_ids": [],
             "tags": ["TRUNCADO"]},
            {"id": "Sd1", "title": "Igual", "artist": "Z", "duration_s": 200,
             "sha256": "d" * 64, "bucket_size_bytes": 800_000,
             "min_size_bytes": 700_000, "duplicate_ids": ["Sd2"],
             "tags": ["OK", "DUPLICADO_SHA256"]},
            {"id": "Sd2", "title": "Igual", "artist": "Z", "duration_s": 200,
             "sha256": "d" * 64, "bucket_size_bytes": 800_000,
             "min_size_bytes": 700_000, "duplicate_ids": ["Sd1"],
             "tags": ["OK", "DUPLICADO_SHA256"]},
            {"id": "Se", "title": "Rara", "artist": "W", "duration_s": 3,
             "sha256": "e" * 64, "bucket_size_bytes": 50_000,
             "min_size_bytes": 10_500, "duplicate_ids": [],
             "tags": ["OK", "DURACION_ANOMALA"]},
        ],
        "orphans": [
            {"id": "Shuerfana", "bucket_size_bytes": 500_000,
             "key": "audio/Shuerfana.opus"},
        ],
    }
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "test.tsv"
        write_tsv(p, sample)
        content = p.read_text()
    assert "Sb\tRota---sin---fichero\tDesconocido" in content, "fila SIN_FICHERO perdida"
    assert "SIN_FICHERO,SIN_METADATOS\tSb" in content, "orden/formato tags roto"
    assert "Shuerfana\t500000\taudio/Shuerfana.opus" in content, "seccion HUERFANOS rota"
    assert "## CANCIONES" in content
    assert "## HUERFANOS" in content
    assert "counts" in content, "cabecera counts ausente"
    summary = summarize(sample)
    assert "Canciones: 6" in summary
    assert "DUPLICADO_SHA256" in summary and "  2" in summary
    print("self-test: 8/8 asserts verdes")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--dry-run", action="store_true",
                    help="solo lee y escribe TSV (comportamiento por defecto)")
    ap.add_argument("--self-test", action="store_true",
                    help="valida el serializador con datos sinteticos y sale")
    ap.add_argument("--reparar", action="store_true",
                    help="RESERVADO: sin efecto todavia")
    ap.add_argument("--base", default=BASE, help=f"base del Worker (default {BASE})")
    ap.add_argument("--out", default=None,
                    help="path del TSV de salida (default: ~/Desktop/auditoria-biblioteca-<fecha>.tsv)")
    args = ap.parse_args()

    if args.self_test:
        return self_test()
    if args.reparar:
        print("--reparar sin efecto todavia. Usa el TSV para revisar y actuar caso a caso.",
              file=sys.stderr)

    auth = auth_from_keychain()
    try:
        st, data = http_get(f"{args.base}/api/catalogo/auditoria", auth)
    except urllib.error.HTTPError as e:
        print(f"HTTP {e.code} al llamar /api/catalogo/auditoria", file=sys.stderr)
        sys.exit(1)
    if st != 200:
        print(f"Respuesta inesperada: {st}", file=sys.stderr)
        print(json.dumps(data, indent=2)[:500], file=sys.stderr)
        sys.exit(1)

    out_path = Path(args.out) if args.out else (
        Path.home() / "Desktop"
        / f"auditoria-biblioteca-{date.today().isoformat()}.tsv"
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    write_tsv(out_path, data)
    print(summarize(data))
    print()
    print(f"TSV: {out_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
