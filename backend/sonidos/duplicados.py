"""Regla común de «posible duplicado» (ADR-0026).

Hasta ahora solo se detectaban los ficheros idénticos (misma huella SHA-256). Esta regla avisa también de la misma
canción en otro fichero: título normalizado igual y duración dentro de ±2 s; o, si falta alguna duración, título y
artista normalizados iguales. Desde ADR-0032 (títulos limpios), el título de una también vale si es «artista título»
de la otra («Bad Bunny - Monaco.mp3» frente a «Monaco» de «Bad Bunny»): entonces el artista ya coincide y solo cuenta
la duración. Solo avisa: nunca bloquea una subida.

La web (frontend/web/js/duplicates.js) y la APK (mobile/lib/duplicates.dart) aplican exactamente la misma regla con los
mismos datos. Los datos (pliegue de letras, etiquetas entre paréntesis o corchetes y marcas de featuring) y los casos de
prueba están en tests/contrato/duplicados.json, que leen las tres suites de pruebas y comparan con las constantes de
cada implementación.

Normalización del título: minúsculas; sin marcas diacríticas combinantes (U+0300 a U+036F) y con las letras de FOLD_FROM
plegadas a FOLD_TO; sin los grupos entre paréntesis o corchetes cuyo contenido, sin signos, es una de las TAGS o empieza
por una marca de FEATURING; todo lo que no es letra ni número pasa a espacio; desde la primera marca de featuring que no
es la primera palabra, se corta el resto; espacios simples. El artista se normaliza igual, sin quitar grupos ni cortar.
"""

from __future__ import annotations

import math
import re
from collections.abc import Iterable, Mapping

TOLERANCE_S = 2
# Tabla ADAPTATIVA (2026-12-23, ADR-0026 ampliado): la tolerancia crece con la duración de la canción más corta de
# las dos, para que remasters de 3-5 s de diferencia en temas largos no se escapen. tolerance_for_duration() lo aplica.
TOLERANCE_S_ADAPTIVE: tuple[tuple[float, int], ...] = (
    (180.0, 2),
    (300.0, 3),
    (float("inf"), 5),
)
# Separadores de nombres en un crédito de artista (2026-12-23): «A, B & C y D» → {"a", "b", "c", "d"}. Los símbolos no
# necesitan espacios; las palabras sí (van en medio del nombre). Es la misma lista que titulos.CREDIT_SEPARATORS.
CREDIT_SIGNS = (",", "&", "+", "/")
CREDIT_WORDS = ("y", "x", "e", "and", "vs", "feat", "ft", "featuring", "con", "with")
FOLD_FROM = "áàäâãåāéèëêēíìïîīóòöôõøōúùüûūñçýÿ"
FOLD_TO = "aaaaaaaeeeeeiiiiiooooooouuuuuncyy"
# Contenido de un paréntesis o corchete que se quita del título («(Official Video)», «[HD]», «(Letra)»…), ya
# normalizado (minúsculas, sin acentos ni signos).
TAGS = (
    "official video",
    "official music video",
    "official animated music video",
    "official animated video",
    "animated music video",
    "official mv",
    "mv",
    "official audio",
    "official lyric video",
    "official visualizer",
    "lyric video",
    "lyrics video",
    "video lyric",
    "video lyrics",
    "video oficial",
    "videoclip oficial",
    "videoclip",
    "video",
    "audio oficial",
    "audio",
    "letra",
    "con letra",
    "lyrics",
    "lyric",
    "visualizer",
    "hd",
    "hq",
    "4k",
)
FEATURING = ("ft", "feat", "featuring")
# Dentro de un grupo `(...)` cuentan también «con» y «with» como featuring. NO entran en FEATURING top-level
# porque cortarían títulos tipo «Hablando con Dios» en «Hablando». Ampliación 2026-12-24.
FEATURING_IN_GROUPS = ("ft", "feat", "featuring", "con", "with")
# Palabras-ruido sueltas: si TODAS las del grupo están aquí, el grupo se elimina aunque la frase completa no sea
# una etiqueta reconocida («(Official Video - Clean Version)», «(Animated Music Video)»). «Live», «Remix»,
# «Acoustic» NO entran: cambian la grabación.
GROUP_NOISE_WORDS = (
    "official", "oficial", "video", "videoclip", "music", "mv", "lyric", "lyrics", "audio", "letra",
    "visualizer", "hd", "hq", "4k", "clean", "version", "edit", "original", "animated",
)

_FOLD = str.maketrans(FOLD_FROM, FOLD_TO)
_TAGS = frozenset(TAGS)
_FEATURING = frozenset(FEATURING)
_FEATURING_IN_GROUPS = frozenset(FEATURING_IN_GROUPS)
_GROUP_NOISE_WORDS = frozenset(GROUP_NOISE_WORDS)
_COMBINING = re.compile("[̀-ͯ]")
# Lo que no es letra ni número (\w de Python son las letras y los números Unicode, más el guion bajo).
_SIGNS = re.compile(r"[\W_]+")
_GROUP = re.compile(r"[(\[]([^()\[\]]*)[)\]]")


def _fold(text: object) -> str:
    value = text if isinstance(text, str) else ""
    return _COMBINING.sub("", value.lower()).translate(_FOLD)


def _words(text: str) -> list[str]:
    return _SIGNS.sub(" ", text).split()


def _drop_group(match: re.Match) -> str:
    words = _words(match.group(1))
    if not words:
        return " "
    if " ".join(words) in _TAGS:
        return " "
    if words[0] in _FEATURING_IN_GROUPS:
        return " "
    if all(w in _GROUP_NOISE_WORDS for w in words):
        return " "
    return f" {match.group(1)} "


def normalize_title(title: object) -> str:
    """El título comparable (ver el docstring del módulo). Puede quedar vacío."""
    words = _words(_GROUP.sub(_drop_group, _fold(title)))
    for index, word in enumerate(words):
        if index > 0 and word in _FEATURING:
            words = words[:index]
            break
    return " ".join(words)


def normalize_artist(artist: object) -> str:
    """El artista comparable: minúsculas, sin acentos ni signos y con espacios simples."""
    return " ".join(_words(_fold(artist)))


_CREDIT_SIGNS_RE = re.compile(
    r"\s*[" + "".join(re.escape(sign) for sign in CREDIT_SIGNS) + r"]\s*"
)
_CREDIT_WORDS_RE = re.compile(
    r"\s+(?:" + "|".join(re.escape(word) for word in CREDIT_WORDS) + r")\s+"
)


def artist_credits(artist: object) -> frozenset[str]:
    """Los nombres independientes del crédito de un artista (ADR-0026 ampliado, 2026-12-23): «Rihanna, Mikky Ekko»
    → {"rihanna", "mikky ekko"}. Útil para detectar duplicados que solo cambian en artistas secundarios: «Stay» /
    «Rihanna» vs «Stay ft. Mikky Ekko» / «Rihanna, Mikky Ekko» tienen el mismo artista principal.

    Si el split por separadores no deja ninguna palabra (p. ej. el artista es «X» y «x» es también un separador),
    se devuelve el artista entero normalizado como único nombre: así un nombre de una sola palabra «rara» no se come."""
    full = normalize_artist(artist)
    if not full:
        return frozenset()
    names: set[str] = set()
    for part in _CREDIT_SIGNS_RE.split(_fold(artist)):
        for name in _CREDIT_WORDS_RE.split(f" {part} "):
            normalized = " ".join(_words(name))
            if normalized:
                names.add(normalized)
    return frozenset(names) if names else frozenset({full})


def artist_credits_overlap(a: object, b: object) -> bool:
    """¿Los dos créditos comparten algún nombre? Si los DOS están vacíos, True (misma política que antes: dos canciones
    sin artista cuentan igual). Si solo uno está vacío, False (no hay cómo comparar). 2026-12-23."""
    credits_a, credits_b = artist_credits(a), artist_credits(b)
    if not credits_a and not credits_b:
        return True
    if not credits_a or not credits_b:
        return False
    return not credits_a.isdisjoint(credits_b)


def tolerance_for_duration(duration_s: float) -> int:
    """La tolerancia adaptativa en segundos para la MÁS CORTA de las dos duraciones. Temas cortos son estrictos,
    remasters de temas largos se admiten con hasta 5 s (2026-12-23). Si la duración es <=0 o no finita, el mínimo."""
    if not math.isfinite(duration_s) or duration_s <= 0:
        return TOLERANCE_S_ADAPTIVE[0][1]
    for upper, tolerance in TOLERANCE_S_ADAPTIVE:
        if duration_s < upper:
            return tolerance
    return TOLERANCE_S_ADAPTIVE[-1][1]


def _duration(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value) or value <= 0:
        return None
    return float(value)


def title_with_artist(song: Mapping) -> str:
    """«artista título» normalizado (ADR-0032), para comparar con un nombre de archivo «Artista - Título»: el artista
    normalizado, un espacio y el título normalizado. Vacío si falta alguno de los dos."""
    artist = normalize_artist(song.get("artist"))
    title = normalize_title(song.get("title"))
    return f"{artist} {title}" if artist and title else ""


def _youtube_id(song: Mapping) -> str:
    """El id del vídeo de YouTube de donde salió esa canción (ADR-0026 ampliado, 2026-12-23), o cadena vacía si no
    está. Campo top-level `youtube_video_id`: si dos canciones lo comparten, es LITERALMENTE el mismo audio aunque
    título/artista/duración difieran. (El campo top-level `source` sigue siendo una URL, no un dict.)"""
    value = song.get("youtube_video_id")
    return value.strip() if isinstance(value, str) else ""


def is_possible_duplicate(a: Mapping, b: Mapping) -> bool:
    """¿Parecen la misma canción? a y b tienen "title", "artist" y "duration_s" (este puede faltar o ser None).
    Opcionalmente a y b pueden llevar source.youtube_id (ADR-0026 ampliado, 2026-12-23): si ambos lo llevan y coinciden,
    es la misma y nada más importa.

    Los títulos coinciden si sus normalizados son iguales y no vacíos (y entonces, sin las dos duraciones, decide el
    artista), o si el título de una es «artista título» de la otra (title_with_artist: «Bad Bunny - Monaco.mp3» frente
    a «Monaco» de «Bad Bunny»; ADR-0032), y entonces el artista ya coincide: solo cuenta la duración, si están las
    dos. La tolerancia de duración es ADAPTATIVA según la duración de la más corta (tolerance_for_duration). Los
    artistas se comparan con artist_credits_overlap: «Rihanna» y «Rihanna, Mikky Ekko» comparten crédito y cuentan."""
    # Dedup «duro» por videoId YT: si los dos lo tienen y coinciden, es la misma canción sin más.
    yt_a, yt_b = _youtube_id(a), _youtube_id(b)
    if yt_a and yt_b and yt_a == yt_b:
        return True
    title_a = normalize_title(a.get("title"))
    title_b = normalize_title(b.get("title"))
    same_title = bool(title_a) and title_a == title_b
    crossed = (bool(title_a) and title_a == title_with_artist(b)) or (bool(title_b) and title_b == title_with_artist(a))
    if not same_title and not crossed:
        return False
    duration_a = _duration(a.get("duration_s"))
    duration_b = _duration(b.get("duration_s"))
    if duration_a is not None and duration_b is not None:
        tolerance = tolerance_for_duration(min(duration_a, duration_b))
        return abs(duration_a - duration_b) <= tolerance
    return crossed or artist_credits_overlap(a.get("artist"), b.get("artist"))


def possible_duplicates(candidate: Mapping, songs: Iterable[Mapping]) -> list[Mapping]:
    """Las canciones de songs que parecen la misma que candidate (sin contarla a ella misma, por su "id")."""
    own_id = candidate.get("id")
    return [
        song for song in songs
        if (own_id is None or song.get("id") != own_id) and is_possible_duplicate(candidate, song)
    ]


def format_duration(seconds: object) -> str:
    """«3:21», «1:02:05» o «—», como la web y la APK."""
    value = _duration(seconds)
    if value is None:
        return "—"
    total = int(value)
    hours, rest = divmod(total, 3600)
    minutes, secs = divmod(rest, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes}:{secs:02d}"
