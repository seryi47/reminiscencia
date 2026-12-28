"""Contrato de los disparadores de android.yml: todo cambio de mobile/ que llega a main se analiza, se prueba y
compila el APK de depuración (antes solo corría a mano o con una etiqueta android-v*). Y de lo que publica una etiqueta."""

import re
from pathlib import Path

WORKFLOWS = Path(__file__).resolve().parents[2] / ".github" / "workflows"


def _text(name: str) -> str:
    return (WORKFLOWS / name).read_text(encoding="utf-8")


def _block(text: str, start: str, end: str) -> str:
    begin = text.index(start)
    return text[begin: text.index(end, begin + len(start))]


def test_android_runs_on_every_push_to_main_and_pull_request_that_touches_the_app():
    trigger = _block(_text("android.yml"), "\non:\n", "\npermissions:")
    push = _block(trigger, "\n  push:\n", "\n  pull_request:\n")
    pull_request = trigger[trigger.index("\n  pull_request:\n"):]

    assert "branches: [main]" in push
    assert '- "android-v*"' in push
    for section in (push, pull_request):
        assert '- "mobile/**"' in section
        assert '- ".github/workflows/android.yml"' in section
    assert "workflow_dispatch:" in trigger


def test_android_debug_job_analyzes_tests_and_builds_the_apk():
    text = _text("android.yml")
    debug = _block(text, "\n  depurar:\n", "\n  produccion:\n")

    for command in ("flutter analyze", "flutter test", "flutter build apk --debug", "scripts/android/verify_apk.sh"):
        assert command in debug
    assert "persist-credentials: false" in debug


def test_production_apk_only_on_demand_or_with_a_release_tag():
    text = _text("android.yml")
    production = _block(text, "\n  produccion:\n", "\n    steps:\n")

    assert "if: github.event_name == 'workflow_dispatch' || startsWith(github.ref, 'refs/tags/android-v')" in production


def test_a_tag_only_reaches_the_phones_after_its_tests_passed_on_main():
    """La etiqueta no repite las pruebas: sin esta espera, una versión con pruebas en rojo llegaría a los móviles."""
    production = _block(_text("android.yml"), "\n  produccion:\n", "\n  publicar:\n")

    assert "actions: read" in production
    gate = production.index("- name: Pruebas del mismo commit, en verde")
    assert gate < production.index("- name: Publicar APK ${{ matrix.target }} en R2")
    assert production.count("releases/android/latest-") == production[gate:].count("releases/android/latest-")
    step = _block(production, "- name: Pruebas del mismo commit, en verde", "\n      # Progressive publish")
    assert '"completed success"' in step
    assert step.rstrip().endswith("exit 1")


def test_the_release_only_asks_for_files_that_a_tag_builds():
    """En una etiqueta no se compila el APK de depuración: pedirlo dejó sin release de GitHub la 1.4.83 y la 1.4.84."""
    text = _text("android.yml")
    debug = _block(text, "\n  depurar:\n", "\n  produccion:\n")
    release = text[text.index("\n  publicar:\n"):]
    targets = re.findall(r"- target: (\S+)", text)

    assert "github.ref_type != 'tag'" in debug
    assert sorted(targets) == ["arm64-v8a", "armeabi-v7a", "universal", "x86_64"]
    assert sorted(re.findall(r"name: apk-(\S+)", release)) == sorted(f"produccion-{target}" for target in targets)
    assert f"-ne {len(targets)} ]" in release


def test_only_the_version_job_reads_its_own_steps():
    """La versión la calcula otro job: `steps.version` fuera de él es un texto vacío (el APK salía sin número)."""
    text = _text("android.yml")
    version = _block(text, "\n  version:\n", "\n  depurar:\n")

    assert text.count("steps.version.") == version.count("steps.version.")


def test_flutter_is_not_duplicated_in_the_backend_workflow():
    text = _text("backend.yml")

    assert "subosito/flutter-action" not in text
    assert "flutter test" not in text and "flutter analyze" not in text
