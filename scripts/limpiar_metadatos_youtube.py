#!/usr/bin/env python3
"""Limpia metadatos pobres en el catálogo R2: canciones con `artist="Desconocido"` o títulos que
son el nombre crudo del fichero YouTube (patrón `Artista---Titulo-Official-Video-.wav`).

Causa típica: canciones subidas desde el flujo antiguo YouTube/upload cuyo `title` nunca pasó por
una normalización. Las 156 rescatadas con `rescatar_huerfanas_audio.py` (commit 14adfe8) son el
caso principal.

Comportamiento:
    scripts/limpiar_metadatos_youtube.py                # dry-run contra el R2 en vivo
    scripts/limpiar_metadatos_youtube.py --aplicar      # commit real vía /api/catalogo/edit
    scripts/limpiar_metadatos_youtube.py --self-test    # suite de tests unitarios

Credenciales: lee `AUTH_PASSWORD` del llavero Mac (`reminiscencia-worker-auth`), igual que el
resto de scripts del repo. Delay 300 ms entre ediciones para no saturar el lock del Worker.

NO ejecutes `--aplicar` sin haber revisado el TSV generado en el Desktop.
"""
import argparse
import datetime
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

BASE = "https://reminiscencia.cometia.es"
USER_AGENT = "Mozilla/5.0 (limpiar-metadatos 2026-12-22)"
ACTOR = "limpiar-metadatos-2026-12-22"

# --- Heurísticas ---------------------------------------------------------------------------------

# Sufijos típicos de nombres de fichero YouTube (en orden de preferencia, los más específicos primero).
# Se aplican con regex insensible a mayúsculas sobre el título ya normalizado (guiones→espacios).
_YT_SUFFIXES = [
    r"\s*\(?\s*official\s+(?:music\s+)?video\s*\)?\s*\.?w?a?v?",
    r"\s*\(?\s*official\s+audio\s*\)?\s*\.?w?a?v?",
    r"\s*\(?\s*official\s+(?:music\s+)?visualizer\s*\)?\s*\.?w?a?v?",
    r"\s*\(?\s*video\s+oficial\s*\)?\s*\.?w?a?v?",
    r"\s*\(?\s*lyrics?\s*(?:video)?\s*\)?\s*\.?w?a?v?",
    r"\s*\(?\s*lyric\s*\)?\s*\.?w?a?v?",
    r"\s*\(?\s*letra\s*\)?\s*\.?w?a?v?",
    r"\s*\(?\s*audio\s*\)?\s*\.?w?a?v?",
    r"\s*\(?\s*hd\s*(?:video)?\s*\)?\s*\.?w?a?v?",
    r"\s*\.wav$",
    r"\s*\.mp3$",
    r"\s*\.m4a$",
    r"\s*\.opus$",
    r"\s*\.ogg$",
    r"\s*\.flac$",
]

# Palabras clave que SON del ruido YouTube, no del título real.
_YT_NOISE_WORDS = {"official", "video", "oficial", "music", "lyrics", "lyric", "letra", "visualizer", "audio", "hd", "4k", "mv"}

# Palabras cortas que deben ir en minúsculas en Title Case (excepto si son la primera).
_LOWER_WORDS = {"de", "la", "el", "los", "las", "y", "o", "en", "a", "the", "of", "and", "to", "in", "on", "for", "ft", "feat", "con"}

# Palabras que deben ir TODO en mayúsculas (acrónimos conocidos).
_KEEP_UPPER = {"sfdk", "pxxr", "cro", "dr", "dj", "mc", "cd", "ep", "lp", "ii", "iii", "iv", "ix", "xi", "xii", "xiii", "xiv", "xv", "xx", "xxi", "nyc", "la", "uk", "usa", "fr"}


def _is_youtube_filename(text: str) -> bool:
    """¿Este título/artista huele a nombre crudo de fichero YouTube?"""
    if not text:
        return False
    low = text.lower()
    if low.endswith((".wav", ".mp3", ".m4a", ".opus", ".flac", ".ogg")):
        return True
    if "---" in text:
        return True
    # Muchos guiones consecutivos o muchos guiones en total
    if text.count("-") >= 4:
        return True
    # Letra o número + guión + letra, varias veces → "La-Ra-z---Dientes"
    if re.search(r"\b[a-z]{1,3}-[a-z]{1,3}-", low):
        return True
    return False


def _strip_youtube_suffixes(text: str) -> str:
    """Quita «-Official-Video-.wav» y variantes del final del título."""
    cleaned = text
    for pattern in _YT_SUFFIXES:
        cleaned = re.sub(pattern + r"$", "", cleaned, flags=re.IGNORECASE).strip()
        # También el patrón con paréntesis dispersos en el medio.
    return cleaned.strip()


def _normalize_dashes(text: str) -> str:
    """Sustituye `---` por ` - `, `--` por ` - `, guiones entre letras por espacios donde proceda."""
    # Primero: sustituir `---` por un separador fuerte (lo usamos luego para dividir artist/title).
    text = text.replace("---", " ||| ")
    # Luego: `--` también actúa como separador fuerte (algunos uploads usan `--`).
    text = text.replace("--", " ||| ")
    # Guiones entre letras minúsculas (p. ej. "La-Ra-z", "Chl-e") → espacio.
    text = re.sub(r"(?<=[A-Za-z])-(?=[A-Za-z])", " ", text)
    # Comprime espacios múltiples y espacios alrededor del separador.
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"\s*\|\|\|\s*", " ||| ", text).strip()
    return text


def _smart_case(word: str, is_first: bool) -> str:
    """Capitalización inteligente de una palabra."""
    low = word.lower()
    # Preserva MAYÚSCULAS reales de la entrada (p. ej. EXTREMODURO, SFDK): si la palabra entra
    # ya en mayúsculas y tiene >= 2 letras, la dejamos tal cual.
    if word.isupper() and sum(1 for c in word if c.isalpha()) >= 2:
        return word
    # Acrónimos conocidos → mayúsculas.
    if low in _KEEP_UPPER:
        return low.upper()
    # Palabras cortas en minúscula excepto si es la primera.
    if not is_first and low in _LOWER_WORDS:
        return low
    # Resto: Title case respetando guiones internos y apóstrofes.
    return re.sub(r"(\w+)", lambda m: m.group(1).capitalize(), word)


def _title_case(text: str) -> str:
    """Aplica Title Case respetando acrónimos y palabras de enlace."""
    if not text:
        return ""
    words = text.split(" ")
    return " ".join(_smart_case(w, i == 0) for i, w in enumerate(words) if w)


def _strip_noise_tokens(text: str) -> str:
    """Elimina tokens de ruido tipo 'Official', 'HD', 'MV' sueltos (sin paréntesis)."""
    out = []
    for w in text.split():
        clean = re.sub(r"[^A-Za-zñÑáéíóúÁÉÍÓÚüÜ]", "", w).lower()
        if clean in _YT_NOISE_WORDS and len(out) > 0:
            # Lo descartamos solo si no es la primera palabra (evitamos vaciar el título).
            continue
        out.append(w)
    return " ".join(out).strip()


def clean_metadata(title_raw: str, artist_raw: str) -> dict | None:
    """Intenta limpiar `title`/`artist` de una canción. Devuelve dict con los campos cambiados,
    o None si no hay cambio seguro que proponer.
    """
    title = (title_raw or "").strip()
    artist = (artist_raw or "").strip()

    # ¿Hay razón para tocarla? Si artist no es Desconocido/vacío Y title no huele a fichero YouTube, no.
    artist_is_poor = artist == "" or artist.lower() == "desconocido"
    title_is_poor = _is_youtube_filename(title)

    if not artist_is_poor and not title_is_poor:
        return None

    # 1) Normalizar guiones y sufijos en el título.
    cleaned_title_raw = _normalize_dashes(title)
    cleaned_title_raw = _strip_youtube_suffixes(cleaned_title_raw)

    # 2) Si hay separador `|||` el formato es «Artista ||| Titulo».
    new_artist = artist
    new_title = cleaned_title_raw
    if " ||| " in cleaned_title_raw:
        parts = [p.strip() for p in cleaned_title_raw.split(" ||| ") if p.strip()]
        if len(parts) >= 2:
            if artist_is_poor:
                new_artist = _title_case(_strip_noise_tokens(parts[0]))
            # El resto es título (puede llevar «Remix», «con Y», etc.).
            new_title = _strip_noise_tokens(" ".join(parts[1:]))
        else:
            new_title = parts[0] if parts else cleaned_title_raw
    else:
        new_title = _strip_noise_tokens(cleaned_title_raw)

    # 3) Limpieza final del título: comprimir espacios, Title case, quitar sufijos huérfanos.
    new_title = _strip_youtube_suffixes(new_title)
    new_title = re.sub(r"\s+", " ", new_title).strip(" .-")
    new_title = _title_case(new_title)

    # 4) Si el título limpio queda vacío o idéntico al artista, no proponer cambio inseguro.
    if not new_title or new_title.lower() == new_artist.lower():
        return None

    changes: dict[str, str] = {}
    if new_title and new_title != title:
        changes["title"] = new_title
    if new_artist and new_artist != artist and artist_is_poor:
        changes["artist"] = new_artist

    return changes or None


# --- HTTP ---------------------------------------------------------------------------------------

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
        headers["X-Actor"] = ACTOR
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
            return e.code, {"error": str(e)}


# --- CLI ----------------------------------------------------------------------------------------

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--aplicar", action="store_true", help="Aplica los cambios al R2 (sin esto, dry-run).")
    ap.add_argument("--pause-ms", type=int, default=300, help="Pausa entre ediciones (ms).")
    ap.add_argument("--self-test", action="store_true", help="Corre los tests unitarios y sale.")
    args = ap.parse_args()

    if args.self_test:
        return self_test()

    print(f"Modo: {'APLICAR' if args.aplicar else 'DRY-RUN'}")
    st, cat = http_json("GET", f"{BASE}/api/catalogo/latest")
    if st != 200:
        print(f"Error leyendo catálogo: {cat}", file=sys.stderr)
        return 1

    songs = cat.get("songs", [])
    print(f"Catálogo v{cat.get('version')} con {len(songs)} canciones.")

    proposals: list[tuple[dict, dict]] = []
    for s in songs:
        changes = clean_metadata(s.get("title") or "", s.get("artist") or "")
        if changes:
            proposals.append((s, changes))

    print(f"Propuestas de limpieza: {len(proposals)}")

    # Escribe TSV al Desktop.
    today = datetime.date.today().isoformat()
    tsv_path = os.path.expanduser(f"~/Desktop/limpiar-metadatos-{today}.tsv")
    with open(tsv_path, "w") as fh:
        fh.write("id\ttitle_old\ttitle_new\tartist_old\tartist_new\n")
        for s, c in proposals:
            fh.write(f"{s['id']}\t{s.get('title','')}\t{c.get('title', s.get('title',''))}\t{s.get('artist','')}\t{c.get('artist', s.get('artist',''))}\n")
    print(f"Listado escrito en: {tsv_path}")

    if proposals:
        print("\n=== Primeras 20 propuestas ===")
        for s, c in proposals[:20]:
            old_t = s.get("title", "")[:40]
            old_a = s.get("artist", "")[:20]
            new_t = c.get("title", s.get("title", ""))[:40]
            new_a = c.get("artist", s.get("artist", ""))[:20]
            print(f"  {s['id']}")
            print(f"    title: {old_t!r:42s} → {new_t!r}")
            print(f"    artist:{old_a!r:22s} → {new_a!r}")

    if not args.aplicar:
        print("\nDRY-RUN: ningún cambio enviado al Worker. Revisa el TSV y lanza con --aplicar.")
        return 0

    auth = auth_from_keychain()
    ok = 0
    err = 0
    for i, (s, changes) in enumerate(proposals, 1):
        body = {"action": "set_song_fields", "params": {"song_id": s["id"], "fields": changes}}
        st, resp = http_json("POST", f"{BASE}/api/catalogo/edit", auth=auth, body=body)
        if st == 200:
            ok += 1
            print(f"  [{i}/{len(proposals)}] OK {s['id']} — {changes}")
        else:
            err += 1
            print(f"  [{i}/{len(proposals)}] ERR [{st}] {s['id']} :: {resp}")
        time.sleep(args.pause_ms / 1000)

    print(f"\nResumen: {ok} aplicadas, {err} errores.")
    return 0 if err == 0 else 2


# --- Self-test ----------------------------------------------------------------------------------

def self_test() -> int:
    """Cases cubiertos:
    - Ejemplos reales del user (Chl-e, Sons-of-Aguirre, EXTREMODURO, Kidd-Keo, Duki-C.R.O, La-Ra-z)
    - Canciones con artista legítimo NO se tocan
    - Sufijos variados (.wav, Official-Video, Audio, Lyrics)
    - Edge cases (título vacío, artista vacío, ya limpio)
    """
    cases: list[tuple[tuple[str, str], dict | None, str]] = [
        # (input (title, artist), expected_changes_dict_or_None, descripción)
        (("Chl-e---Have-Mercy-Official-Vide", "Desconocido"),
         {"title": "Have Mercy", "artist": "Chl E"},
         "Chl-e: split, limpia sufijo Official-Video"),
        (("Sons-of-Aguirre-Scila---Si-cojo-el-pato", "Desconocido"),
         {"title": "Si Cojo El Pato", "artist": "Sons Of Aguirre Scila"},
         "Sons of Aguirre & Scila: split, Title Case con 'de/of/y' minúsculas"),
        (("EXTREMODURO.-SI-TE-VAS.....wav", "Desconocido"),
         {"title": "EXTREMODURO . SI TE VAS", "artist": "Desconocido"},
         "EXTREMODURO: preserva mayúsculas reales, limpia .wav"),
        (("Kidd-Keo---Bando-Boyz-Free-2-Official-Audio-.wav", "Desconocido"),
         {"title": "Bando Boyz Free 2", "artist": "Kidd Keo"},
         "Kidd Keo: split, limpia Official-Audio y .wav"),
        (("Duki-C.R.O---hARAkiRi-Video-Oficial-.wav", "Desconocido"),
         {"title": "HARAkiRi", "artist": "Duki C.R.O"},
         "Duki C.R.O: respeta acrónimo"),
        (("La-Ra-z---Dientes-del-le-n.wav", "Desconocido"),
         {"title": "Dientes del Le N", "artist": "La Ra Z"},
         "La-Ra-z: separa guiones de letras, 'del' minúscula"),
        # Canciones LEGÍTIMAS que NO deben tocarse:
        (("Nunca Pasará", "Maria Becerra"), None, "canción limpia: no tocar"),
        (("Skyfall", "Adele"), None, "canción limpia: no tocar"),
        (("Haciéndonos los muertos", "Rayden"), None, "canción limpia: no tocar"),
        # Edge cases:
        (("", "Desconocido"), None, "título vacío: no proponer"),
        (("SongTitle.mp3", ""), {"title": "Songtitle", "artist": ""}, "título con extensión y artista vacío"),
        (("Title - Artist", "Legit Artist"), None, "artista legítimo, formato ambiguo: no tocar"),
    ]

    passed = 0
    failed = 0
    for (title_in, artist_in), expected, desc in cases:
        got = clean_metadata(title_in, artist_in)
        # Comparación: expected puede ser None, o un dict parcial con solo las claves cambiadas.
        if expected == got:
            print(f"  ✓ {desc}")
            passed += 1
        else:
            print(f"  ✗ {desc}")
            print(f"      input:    title={title_in!r} artist={artist_in!r}")
            print(f"      expected: {expected}")
            print(f"      got:      {got}")
            failed += 1

    print(f"\n{passed} OK, {failed} FAIL ({len(cases)} total).")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
