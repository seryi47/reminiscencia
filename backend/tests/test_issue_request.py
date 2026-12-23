import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from sonidos.issue_request import (
    RequestError,
    parse_request,
    request_from_env,
    summarize,
    to_github_env,
    validate_payload,
    write_github_env,
)

ROOT = Path(__file__).resolve().parents[2]
FOLDER = "0123456789"
SONG = "S0123456789abcdef"
IA_URL = "https://archive.org/details/charleston1925"
MP3_URL = "https://ejemplo.com/pistas/tema.mp3"
PLATFORMS = [
    "youtube.com", "youtu.be", "spotify.com", "music.apple.com", "soundcloud.com",
    "vimeo.com", "tiktok.com", "instagram.com", "facebook.com", "bandcamp.com",
]


def body(*lines: str) -> str:
    return "\n".join(lines)


def organize(payload: dict) -> str:
    return body("action: organize", "payload: " + json.dumps(payload))


def run_script(args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess:
    base = {"PATH": os.environ.get("PATH", "")}
    base.update(env)
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        env=base, capture_output=True, text=True, cwd=str(ROOT), check=False,
    )


# --- Import: fuentes y licencia ----------------------------------------------------------------


def test_import_archive_details_is_accepted():
    request = parse_request(body("action: import", f"url: {IA_URL}"))

    assert request == {"action": "import", "url": IA_URL, "license": None, "title": None, "payload": None}


def test_import_archive_download_is_accepted():
    request = parse_request(body("action: import", "url: https://archive.org/download/charleston1925/"))

    assert request["url"] == "https://archive.org/download/charleston1925/"


def test_import_archive_download_with_a_file_is_accepted_without_license():
    url = "https://archive.org/download/charleston1925/charleston.mp3"

    request = parse_request(body("action: import", f"url: {url}"))

    assert request == {"action": "import", "url": url, "license": None, "title": None, "payload": None}


@pytest.mark.parametrize(
    "url",
    [
        "https://archive.org/download/charleston1925/a/b.mp3",
        "https://archive.org/download/../charleston.mp3",
        "https://archive.org/download/charleston1925/..",
        "https://archive.org/download/charleston..1925/charleston.mp3",
        "https://archive.org/details/charleston1925/charleston.mp3",
    ],
)
def test_archive_forms_outside_the_contract_are_refused_in_a_request(url):
    with pytest.raises(RequestError, match="forma archive.org"):
        parse_request(body("action: import", f"url: {url}"))


def test_internet_archive_file_server_is_refused_in_a_request():
    with pytest.raises(RequestError, match="archive.org/details"):
        parse_request(
            body("action: import", "url: https://ia800100.us.archive.org/download/charleston1925/charleston.mp3")
        )


def test_import_direct_audio_with_license_keeps_license_and_title():
    request = parse_request(body("action: import", f"url: {MP3_URL}", "license: CC0 1.0", "title: Un tema"))

    assert request["license"] == "CC0 1.0"
    assert request["title"] == "Un tema"


def test_import_without_url_is_refused():
    with pytest.raises(RequestError, match="necesita la clave url"):
        parse_request("action: import")


def test_import_direct_file_without_license_is_refused():
    with pytest.raises(RequestError, match="indicar la licencia"):
        parse_request(body("action: import", f"url: {MP3_URL}"))


@pytest.mark.parametrize("host", PLATFORMS)
def test_blocked_platform_is_refused(host):
    with pytest.raises(RequestError, match="no se puede importar"):
        parse_request(body("action: import", f"url: https://{host}/watch?v=abc"))


@pytest.mark.parametrize(
    "url",
    [
        "https://m.youtube.com/watch?v=abc",
        "https://es.soundcloud.com/artista/tema",
        "https://open.spotify.com/track/xyz",
        "https://www.tiktok.com/@usuario/video/1",
    ],
)
def test_blocked_subdomain_is_refused(url):
    with pytest.raises(RequestError, match="no se puede importar"):
        parse_request(body("action: import", f"url: {url}"))


@pytest.mark.parametrize(
    "host",
    [
        "youtube.com.",
        "www.youtube.com.",
        "ｙｏｕｔｕｂｅ.com",
        "youtube。com",
    ],
)
def test_blocked_platform_is_refused_whatever_the_spelling_of_the_host(host):
    with pytest.raises(RequestError, match="no se puede importar"):
        parse_request(body("action: import", f"url: https://{host}/tema.mp3", "license: CC0 1.0"))


def test_soft_hyphen_in_a_request_is_refused_as_a_format_character():
    # El guion blando es un carácter de formato: una petición no lo admite (el caso de plataforma con
    # guion blando se prueba con classify en test_sources.py).
    with pytest.raises(RequestError, match="caracteres de control"):
        parse_request(body("action: import", "url: https://youtu­.be/tema.mp3", "license: CC0"))


def test_lookalike_host_is_not_blocked_but_is_unsupported():
    with pytest.raises(RequestError, match="no soportada"):
        parse_request(body("action: import", "url: https://youtube.com.ejemplo.org/tema.html", "license: CC0"))


def test_archive_identifier_cannot_escape_the_staging_folder():
    with pytest.raises(RequestError, match="forma archive.org"):
        parse_request(body("action: import", "url: https://archive.org/details/.."))


def test_url_with_spaces_is_refused():
    with pytest.raises(RequestError, match="espacios"):
        parse_request(body("action: import", "url: https://ejemplo.com/mi tema.mp3", "license: CC0"))


def test_import_rejects_payload():
    with pytest.raises(RequestError, match="import no admite payload"):
        parse_request(body("action: import", f"url: {IA_URL}", 'payload: {"op":"delete_folder"}'))


# --- Formato de la petición --------------------------------------------------------------------


def test_unknown_key_is_refused():
    with pytest.raises(RequestError, match="clave desconocida: comentario"):
        parse_request(body("action: import", f"url: {IA_URL}", "comentario: hola"))


def test_repeated_key_is_refused():
    with pytest.raises(RequestError, match="clave repetida: url"):
        parse_request(body("action: import", f"url: {IA_URL}", f"url: {IA_URL}"))


def test_unknown_action_is_refused_and_publish_no_longer_exists():
    with pytest.raises(RequestError, match="acción desconocida"):
        parse_request(body("action: publish", f"url: {IA_URL}"))


def test_missing_action_is_refused():
    with pytest.raises(RequestError, match="falta la clave action"):
        parse_request(f"url: {IA_URL}")


def test_lines_without_colon_are_ignored():
    request = parse_request(body("Hola, quiero importar esto", "action: import", f"url: {IA_URL}", "gracias"))

    assert request["url"] == IA_URL


def test_empty_value_counts_as_absent_for_optional_keys():
    request = parse_request(body("action: import", f"url: {IA_URL}", "license:", "title:", "payload:"))

    assert request["license"] is None and request["title"] is None


def test_empty_url_counts_as_missing():
    with pytest.raises(RequestError, match="necesita la clave url"):
        parse_request(body("action: import", "url:   "))


def test_control_characters_in_values_are_refused():
    with pytest.raises(RequestError, match="caracteres de control"):
        parse_request(body("action: import", f"url: {IA_URL}", "title: uno\tdos"))


def test_crlf_line_endings_are_accepted():
    request = parse_request(f"action: import\r\nurl: {IA_URL}\r\n")

    assert request["url"] == IA_URL


def test_body_limit_is_8000_characters():
    prefix = body("action: import", f"url: {IA_URL}") + "\n"
    accepted = prefix + "x" * (8000 - len(prefix))

    assert len(accepted) == 8000
    assert parse_request(accepted)["url"] == IA_URL
    with pytest.raises(RequestError, match="8000 caracteres"):
        parse_request(accepted + "x")


def test_url_of_exactly_2048_characters_is_accepted():
    url = "https://ejemplo.com/" + "a" * (2048 - len("https://ejemplo.com/.mp3")) + ".mp3"
    assert len(url) == 2048

    request = parse_request(body("action: import", f"url: {url}", "license: CC0"))

    assert request["url"] == url


def test_url_longer_than_2048_characters_is_refused():
    url = "https://ejemplo.com/" + "a" * (2049 - len("https://ejemplo.com/.mp3")) + ".mp3"
    assert len(url) == 2049

    with pytest.raises(RequestError, match="url supera los 2048 caracteres"):
        parse_request(body("action: import", f"url: {url}", "license: CC0"))


def test_license_longer_than_300_characters_is_refused():
    with pytest.raises(RequestError, match="license supera los 300 caracteres"):
        parse_request(body("action: import", f"url: {MP3_URL}", f"license: {'L' * 301}"))


def test_title_longer_than_200_characters_is_refused():
    with pytest.raises(RequestError, match="title supera los 200 caracteres"):
        parse_request(body("action: import", f"url: {MP3_URL}", "license: CC0", f"title: {'T' * 201}"))


def test_payload_length_limit_is_4000_characters():
    raw = json.dumps({"op": "create_folder", "name": "n" * 4000}, ensure_ascii=False, separators=(",", ":"))
    assert len(raw) > 4000
    with pytest.raises(RequestError, match="payload supera los 4000 caracteres"):
        parse_request(body("action: organize", "payload: " + raw))


# --- Organize: forma y operaciones -------------------------------------------------------------


@pytest.mark.parametrize("key", ["url", "license", "title"])
def test_organize_with_url_license_or_title_is_refused(key):
    with pytest.raises(RequestError, match=f"organize no admite la clave {key}"):
        parse_request(body("action: organize", f"{key}: algo", f"payload: {json.dumps({'op': 'delete_folder', 'folder_id': FOLDER})}"))


def test_organize_with_url_present_and_payload_is_refused():
    with pytest.raises(RequestError, match="organize no admite la clave url"):
        parse_request(body("action: organize", f"url: {IA_URL}", f'payload: {{"op":"delete_folder","folder_id":"{FOLDER}"}}'))


def test_organize_without_payload_is_refused():
    with pytest.raises(RequestError, match="necesita la clave payload"):
        parse_request("action: organize")


def test_payload_that_is_not_json_is_refused():
    with pytest.raises(RequestError, match="no es JSON válido"):
        parse_request(body("action: organize", 'payload: {"op": "delete_folder"'))


def test_multiline_payload_is_refused():
    with pytest.raises(RequestError):
        parse_request(body("action: organize", "payload: {", '  "op": "delete_folder",', f'  "folder_id": "{FOLDER}"', "}"))


def test_payload_that_is_a_list_is_refused():
    with pytest.raises(RequestError, match="objeto JSON"):
        parse_request(body("action: organize", 'payload: [{"op": "delete_folder"}]'))


def test_payload_with_duplicate_keys_is_refused():
    with pytest.raises(RequestError, match="clave repetida en el payload"):
        parse_request(body("action: organize", f'payload: {{"op":"delete_folder","op":"edit_song","folder_id":"{FOLDER}"}}'))


def test_unknown_operation_is_refused():
    with pytest.raises(RequestError, match="operación desconocida"):
        parse_request(organize({"op": "drop_catalog"}))


def test_operation_must_be_a_string():
    with pytest.raises(RequestError, match="operación desconocida"):
        validate_payload({"op": ["edit_song"]})


def test_unknown_field_in_edit_song_is_refused():
    with pytest.raises(RequestError, match="campo desconocido en edit_song: sha256"):
        parse_request(organize({"op": "edit_song", "song_id": SONG, "public": True, "sha256": "x"}))


def test_edit_song_without_any_change_is_refused():
    with pytest.raises(RequestError, match="al menos un campo que cambiar"):
        parse_request(organize({"op": "edit_song", "song_id": SONG}))


@pytest.mark.parametrize(
    "payload",
    [
        # Las operaciones sobre folders EXISTENTES aceptan ahora el patrón amplio del Worker
        # (`^[A-Za-z0-9_-]{1,64}$`, memoria reminiscencia-folder-ids-worker-amplio), así que un id con dos puntos
        # o pasado de 64 caracteres sigue rechazado pero ya no por «mayúsculas» o «11 hex».
        {"op": "rename_folder", "folder_id": "a" * 65, "name": "x"},
        {"op": "delete_folder", "folder_id": "0123:456789a"},
        # parent_id de create_folder sigue restringido al formato canónico (lo origina el cliente).
        {"op": "create_folder", "name": "x", "parent_id": "zzzzzzzzzz"},
        {"op": "edit_song", "song_id": "S0123456789ABCDEF", "public": True},
        {"op": "edit_song", "song_id": "0123456789abcdef", "public": True},
        {"op": "edit_song", "song_id": "S0123456789abcdef\n", "public": True},
        {"op": "edit_song", "song_id": SONG, "folder_id": "0123456789\n", "public": True},
    ],
)
def test_folder_and_song_ids_must_match_their_format(payload):
    with pytest.raises(RequestError, match="id de"):
        parse_request(organize(payload))


@pytest.mark.parametrize(
    "folder_id",
    # Playlists que el Worker auto-crea al publicar (ver memoria reminiscencia-folder-ids-worker-amplio).
    # Aquí la petición ORGANIZE tiene que poder referenciarlas en operaciones sobre folders existentes.
    [
        "PLVU-jIOit29A_Sxs78VmE_C_f_v9TqLWJ",  # YouTube playlist (PL + 32 chars)
        "LMabc123xyz_789",                       # Liked Music (LM + …)
        "spotify_playlist_abc123",               # auto-generada por el pipeline del Worker
        "a",                                      # 1 carácter, el mínimo
        "F" + "0" * 16,                          # el canónico también sigue valiendo
    ],
)
def test_existing_folder_ops_accept_known_worker_folder_ids(folder_id):
    # delete, edit, rename, order y move_songs admiten el patrón amplio; la existencia la comprueba el Worker.
    assert validate_payload({"op": "delete_folder", "folder_id": folder_id})["folder_id"] == folder_id
    assert validate_payload({"op": "rename_folder", "folder_id": folder_id, "name": "x"})["folder_id"] == folder_id
    assert validate_payload({"op": "edit_folder", "folder_id": folder_id, "name": "x"})["folder_id"] == folder_id
    assert validate_payload({"op": "move_songs", "song_ids": [SONG], "folder_id": folder_id})["folder_id"] == folder_id
    assert validate_payload({"op": "order_album", "folder_id": folder_id, "song_ids": [SONG]})["folder_id"] == folder_id
    assert validate_payload({"op": "edit_song", "song_id": SONG, "folder_id": folder_id})["folder_id"] == folder_id


def test_create_folder_parent_id_stays_canonical_even_for_worker_known_ids():
    # `parent_id` de create_folder lo ORIGINA el cliente: debe seguir con el formato canónico (F + 16 hex | 10 hex)
    # aunque el folder referenciado podría existir como id amplio en el catálogo. El cliente no «crea bajo» una
    # carpeta auto-generada de playlist; si hiciera falta, bastaría con quitar `canonical=True` en el validador.
    with pytest.raises(RequestError, match="id de"):
        validate_payload({"op": "create_folder", "name": "Nueva", "parent_id": "PLabc123xyz_789"})


@pytest.mark.parametrize("year", [999, 2101, "1925", True, 1925.5])
def test_year_must_be_an_integer_in_range(year):
    with pytest.raises(RequestError, match="year debe ser un entero"):
        parse_request(organize({"op": "edit_song", "song_id": SONG, "year": year}))


@pytest.mark.parametrize("year", [1000, 2100, None])
def test_year_limits_and_null_are_accepted(year):
    payload = validate_payload({"op": "edit_song", "song_id": SONG, "year": year})

    assert payload["year"] == year


@pytest.mark.parametrize("public", ["true", "false", 1, 0, None])
def test_public_must_be_a_json_boolean(public):
    with pytest.raises(RequestError, match="public debe ser true o false"):
        parse_request(organize({"op": "edit_song", "song_id": SONG, "public": public}))


def test_edit_song_public_true_is_accepted():
    request = parse_request(organize({"op": "edit_song", "song_id": SONG, "public": True}))

    assert request["payload"] == {"op": "edit_song", "song_id": SONG, "public": True}


def test_tags_are_normalized_and_deduplicated():
    payload = validate_payload({"op": "edit_song", "song_id": SONG, "tags": ["Jazz", " jazz ", "Años 20", ""]})

    assert payload["tags"] == ["jazz", "años 20"]


def test_tags_limits_are_enforced():
    with pytest.raises(RequestError, match="como máximo 20"):
        validate_payload({"op": "edit_song", "song_id": SONG, "tags": [f"t{i}" for i in range(21)]})
    with pytest.raises(RequestError, match="como máximo 40"):
        validate_payload({"op": "edit_song", "song_id": SONG, "tags": ["x" * 41]})
    assert len(validate_payload({"op": "edit_song", "song_id": SONG, "tags": [f"t{i}" for i in range(20)]})["tags"]) == 20


def test_tags_must_be_a_list_of_strings():
    with pytest.raises(RequestError, match="lista de cadenas"):
        validate_payload({"op": "edit_song", "song_id": SONG, "tags": "jazz, blues"})
    with pytest.raises(RequestError, match="debe ser una cadena"):
        validate_payload({"op": "edit_song", "song_id": SONG, "tags": [1925]})


def test_edit_song_text_fields_have_their_limits():
    with pytest.raises(RequestError, match="title no puede estar vacío"):
        validate_payload({"op": "edit_song", "song_id": SONG, "title": "   "})
    with pytest.raises(RequestError, match="title supera los 200"):
        validate_payload({"op": "edit_song", "song_id": SONG, "title": "t" * 201})
    with pytest.raises(RequestError, match="artist supera los 200"):
        validate_payload({"op": "edit_song", "song_id": SONG, "artist": "a" * 201})
    with pytest.raises(RequestError, match="title debe ser texto"):
        validate_payload({"op": "edit_song", "song_id": SONG, "title": 5})


def test_edit_song_accepts_null_folder_and_empty_artist():
    payload = validate_payload({"op": "edit_song", "song_id": SONG, "folder_id": None, "artist": "  "})

    assert payload == {"op": "edit_song", "song_id": SONG, "folder_id": None, "artist": ""}


def test_create_folder_name_limits_and_null_parent():
    with pytest.raises(RequestError, match="name no puede estar vacío"):
        validate_payload({"op": "create_folder", "name": "   "})
    with pytest.raises(RequestError, match="name supera los 80"):
        validate_payload({"op": "create_folder", "name": "n" * 81})
    payload = validate_payload({"op": "create_folder", "name": "  Jazz  ", "parent_id": None})

    assert payload == {"op": "create_folder", "name": "Jazz", "parent_id": None}


def test_rename_and_delete_folder_are_accepted():
    renamed = validate_payload({"op": "rename_folder", "folder_id": FOLDER, "name": "Blues"})
    deleted = validate_payload({"op": "delete_folder", "folder_id": FOLDER})

    assert renamed == {"op": "rename_folder", "folder_id": FOLDER, "name": "Blues"}
    assert deleted == {"op": "delete_folder", "folder_id": FOLDER}


def test_organize_youtube_playlist_validates_and_normalizes_all_song_artists():
    payload = validate_payload({
        "op": "organize_youtube_playlist",
        "playlist_id": "PLVU-jIOit29A",
        "name": "  Nuestro desacato ",
        "songs": [{"song_id": SONG, "artist": " Desakato "}],
    })

    assert payload == {
        "op": "organize_youtube_playlist",
        "playlist_id": "PLVU-jIOit29A",
        "name": "Nuestro desacato",
        "songs": [{"song_id": SONG, "artist": "Desakato"}],
    }


def test_organize_youtube_playlist_rejects_bad_song_entries_and_duplicates():
    base = {
        "op": "organize_youtube_playlist",
        "playlist_id": "PL_demo",
        "name": "Playlist",
        "songs": [{"song_id": SONG, "artist": "Artista"}],
    }
    for update, message in [
        ({"playlist_id": "bad/id"}, "playlist_id no es válido"),
        ({"songs": []}, "entre 1 y 200"),
        ({"songs": [{"song_id": SONG, "artist": "A"}, {"song_id": SONG, "artist": "B"}]}, "repetido"),
        ({"songs": [{"song_id": SONG}]}, "solo song_id y artist"),
        ({"songs": [{"song_id": "invalid", "artist": "A"}]}, "song_id no es un id"),
    ]:
        with pytest.raises(RequestError, match=message):
            validate_payload({**base, **update})


ALBUM = "F0123456789abcdef"


def test_folder_ids_accept_the_new_f_format_and_the_previous_one():
    for folder_id in (ALBUM, FOLDER):
        assert validate_payload({"op": "delete_folder", "folder_id": folder_id})["folder_id"] == folder_id
    # El validador acepta ahora el patrón amplio del Worker (memoria reminiscencia-folder-ids-worker-amplio), así
    # que un id con letras, mayúsculas o longitud distinta de 10/17 es válido mientras entre en [A-Za-z0-9_-]{1,64}.
    # Siguen rechazados los que meten caracteres fuera de ese conjunto o pasan de 64.
    for bad in ("S0123:456789abcdef", "a" * 65, "", "folder id con espacio"):
        with pytest.raises(RequestError, match="id de carpeta"):
            validate_payload({"op": "delete_folder", "folder_id": bad})


def test_create_folder_accepts_an_optional_artist_of_up_to_80_characters():
    payload = validate_payload({"op": "create_folder", "name": "Boleros", "artist": "  Antonio Machín  "})

    assert payload == {"op": "create_folder", "name": "Boleros", "parent_id": None, "artist": "Antonio Machín"}
    assert validate_payload({"op": "create_folder", "name": "B", "artist": ""})["artist"] == ""
    assert len(validate_payload({"op": "create_folder", "name": "B", "artist": "a" * 80})["artist"]) == 80
    with pytest.raises(RequestError, match="artist supera los 80"):
        validate_payload({"op": "create_folder", "name": "B", "artist": "a" * 81})


def test_edit_folder_needs_folder_id_and_name_and_accepts_an_optional_artist():
    request = parse_request(organize({"op": "edit_folder", "folder_id": ALBUM, "name": " Coplas ", "artist": "Concha Piquer"}))

    assert request["payload"] == {"op": "edit_folder", "folder_id": ALBUM, "name": "Coplas", "artist": "Concha Piquer"}
    assert validate_payload({"op": "edit_folder", "folder_id": ALBUM, "name": "Coplas"}) == {
        "op": "edit_folder", "folder_id": ALBUM, "name": "Coplas",
    }
    assert validate_payload({"op": "edit_folder", "folder_id": ALBUM, "name": "C", "artist": " "})["artist"] == ""
    with pytest.raises(RequestError, match="falta el campo name"):
        validate_payload({"op": "edit_folder", "folder_id": ALBUM, "artist": "x"})
    with pytest.raises(RequestError, match="falta el campo folder_id"):
        validate_payload({"op": "edit_folder", "name": "x"})
    with pytest.raises(RequestError, match="name no puede estar vacío"):
        validate_payload({"op": "edit_folder", "folder_id": ALBUM, "name": "  "})
    with pytest.raises(RequestError, match="name supera los 80"):
        validate_payload({"op": "edit_folder", "folder_id": ALBUM, "name": "n" * 81})
    with pytest.raises(RequestError, match="artist supera los 80"):
        validate_payload({"op": "edit_folder", "folder_id": ALBUM, "name": "n", "artist": "a" * 81})
    with pytest.raises(RequestError, match="campo desconocido en edit_folder: cover"):
        validate_payload({"op": "edit_folder", "folder_id": ALBUM, "name": "n", "cover": "covers/x.jpg"})
    with pytest.raises(RequestError, match="artist debe ser texto"):
        validate_payload({"op": "edit_folder", "folder_id": ALBUM, "name": "n", "artist": None})


@pytest.mark.parametrize("field", ["name", "artist"])
@pytest.mark.parametrize("op", ["create_folder", "edit_folder"])
@pytest.mark.parametrize("separator", ["\n", "\r", "\u2028", "\u2029", "\u202e"])
def test_album_name_and_artist_are_a_single_line(op, field, separator):
    data = {"op": op, "name": "Álbum", "folder_id": ALBUM, "artist": "Artista"}
    if op == "create_folder":
        del data["folder_id"]
    data[field] = f"una{separator}dos"
    with pytest.raises(RequestError, match="caracteres de control"):
        validate_payload(data)


def test_edit_song_changes_title_and_artist():
    request = parse_request(organize({"op": "edit_song", "song_id": SONG, "title": " Ojos verdes ", "artist": "Concha Piquer"}))

    assert request["payload"] == {"op": "edit_song", "song_id": SONG, "title": "Ojos verdes", "artist": "Concha Piquer"}


def test_payload_must_include_op():
    with pytest.raises(RequestError, match="falta el campo op"):
        validate_payload({"name": "x"})


# --- Corrección de la ronda 2 (2026-11-02) -----------------------------------------------------


def test_title_with_bidi_override_or_zero_width_characters_is_refused():
    for title in ("Hola‮mundo", "Hola​mundo"):
        with pytest.raises(RequestError, match="caracteres de control"):
            parse_request(body("action: import", f"url: {MP3_URL}", "license: CC0", f"title: {title}"))


def test_summary_never_shows_the_query_of_the_url():
    # Las firmas temporales de un enlace no deben salir en el registro del workflow ni en el comentario.
    request = parse_request(
        body("action: import", "url: https://files.example/a.mp3?X-Amz-Signature=SECRETO123", "license: CC0")
    )

    summary = summarize(request)

    assert summary["url"] == "https://files.example/a.mp3"
    assert "SECRETO123" not in json.dumps(summary)


# --- move_songs: varias canciones a un álbum, o fuera de su álbum, en una sola petición (ADR-0023) ------------------

SONG_B = "Sfedcba9876543210"
NEW_FOLDER = "F0123456789abcdef"


def test_move_songs_to_an_album_and_out_of_it():
    request = parse_request(organize({"op": "move_songs", "song_ids": [SONG, SONG_B], "folder_id": NEW_FOLDER}))
    assert request["payload"] == {"op": "move_songs", "song_ids": [SONG, SONG_B], "folder_id": NEW_FOLDER}
    out = parse_request(organize({"op": "move_songs", "song_ids": [SONG], "folder_id": None}))
    assert out["payload"]["folder_id"] is None


@pytest.mark.parametrize("payload, message", [
    ({"op": "move_songs", "song_ids": [], "folder_id": NEW_FOLDER}, "entre 1 y 100"),
    ({"op": "move_songs", "song_ids": SONG, "folder_id": NEW_FOLDER}, "entre 1 y 100"),
    ({"op": "move_songs", "song_ids": [f"S{index:016x}" for index in range(101)], "folder_id": NEW_FOLDER},
     "entre 1 y 100"),
    ({"op": "move_songs", "song_ids": [SONG, SONG], "folder_id": NEW_FOLDER}, "repetidas"),
    ({"op": "move_songs", "song_ids": ["../x"], "folder_id": NEW_FOLDER}, "song_id"),
    ({"op": "move_songs", "song_ids": [SONG], "folder_id": "../x"}, "folder_id no es un id"),
    ({"op": "move_songs", "song_ids": [SONG]}, "falta el campo folder_id"),
    ({"op": "move_songs", "song_ids": [SONG], "folder_id": NEW_FOLDER, "public": True}, "campo desconocido"),
])
def test_move_songs_refuses_bad_lists_ids_and_extra_fields(payload, message):
    with pytest.raises(RequestError, match=message):
        validate_payload(payload)


def test_one_hundred_songs_fit_in_the_payload_limit():
    ids = [f"S{index:016x}" for index in range(100)]
    request = parse_request(organize({"op": "move_songs", "song_ids": ids, "folder_id": NEW_FOLDER}))
    assert len(request["payload"]["song_ids"]) == 100
