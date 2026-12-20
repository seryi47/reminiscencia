// Pruebas de las funciones puras del recortador de audio (ADR-0053, frontend/web/js/audio-editor.js).
// La UI del modal se cubre en los E2E; aquí validamos keepSegments / computeTrimmedDuration y que el
// fichero NO contenga trampas CSP (`onclick:` como atributo o `className`) que vuelvan a bloquear el editor
// en producción como pasó el 2026-12-14.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { keepSegments, computeTrimmedDuration, parseTime, fmtTimePrecise } from "../../frontend/web/js/audio-editor.js";

const EDITOR_PATH = new URL("../../frontend/web/js/audio-editor.js", import.meta.url);

describe("audio-editor.js: segmentos conservados (keepSegments)", () => {
  it("sin regiones conserva toda la pista", () => {
    assert.deepEqual(keepSegments(10, []), [[0, 10]]);
  });

  it("quita el principio", () => {
    assert.deepEqual(keepSegments(10, [{ start: 0, end: 2 }]), [[2, 10]]);
  });

  it("quita el final", () => {
    assert.deepEqual(keepSegments(10, [{ start: 8, end: 10 }]), [[0, 8]]);
  });

  it("quita un trozo del medio", () => {
    assert.deepEqual(keepSegments(10, [{ start: 3, end: 6 }]), [[0, 3], [6, 10]]);
  });

  it("fusiona regiones solapadas", () => {
    assert.deepEqual(keepSegments(10, [{ start: 2, end: 5 }, { start: 4, end: 7 }]), [[0, 2], [7, 10]]);
  });

  it("descarta segmentos menores a 100 ms (ffmpeg -c copy no garantiza precisión)", () => {
    // Tras quitar [0.00, 9.95] solo queda [9.95, 10] = 50 ms → descartado.
    assert.deepEqual(keepSegments(10, [{ start: 0, end: 9.95 }]), []);
  });

  it("acepta valores invertidos o fuera de rango sin romper", () => {
    assert.deepEqual(keepSegments(10, [{ start: -5, end: 3 }]), [[3, 10]]);
    assert.deepEqual(keepSegments(10, [{ start: 8, end: 20 }]), [[0, 8]]);
    assert.deepEqual(keepSegments(10, [{ start: 5, end: 5 }]), [[0, 10]]);
  });
});

describe("audio-editor.js: duración resultante", () => {
  it("sin regiones devuelve la duración total", () => {
    assert.equal(computeTrimmedDuration(180, []), 180);
  });

  it("resta las regiones", () => {
    assert.equal(computeTrimmedDuration(180, [{ start: 0, end: 30 }]), 150);
    assert.equal(computeTrimmedDuration(180, [{ start: 10, end: 20 }, { start: 100, end: 150 }]), 120);
  });
});

describe("audio-editor.js: parseTime (acepta m:ss, m:ss.d o un número en segundos, 2026-12-20)", () => {
  it("un número decimal se interpreta como segundos", () => {
    assert.equal(parseTime("12.5"), 12.5);
    assert.equal(parseTime("0"), 0);
    assert.equal(parseTime("90"), 90);
  });

  it("acepta m:ss", () => {
    assert.equal(parseTime("1:30"), 90);
    assert.equal(parseTime("0:05"), 5);
  });

  it("acepta m:ss.d con decimales", () => {
    assert.equal(parseTime("2:15.7"), 135.7);
    assert.equal(parseTime("10:00.0"), 600);
  });

  it("rechaza mal formato", () => {
    assert.equal(parseTime(""), null);
    assert.equal(parseTime(" "), null);
    assert.equal(parseTime("abc"), null);
    assert.equal(parseTime("1:60"), null);  // 60s en el campo segundos
    assert.equal(parseTime(":30"), null);
    assert.equal(parseTime("-5"), null);
    assert.equal(parseTime(null), null);
  });
});

describe("audio-editor.js: fmtTimePrecise (2026-12-20)", () => {
  it("formatea con 1 decimal", () => {
    assert.equal(fmtTimePrecise(0), "0:00.0");
    assert.equal(fmtTimePrecise(5.3), "0:05.3");
    assert.equal(fmtTimePrecise(65.7), "1:05.7");
    assert.equal(fmtTimePrecise(135), "2:15.0");
  });

  it("fallback a 0:00.0 con valores inválidos", () => {
    assert.equal(fmtTimePrecise(-5), "0:00.0");
    assert.equal(fmtTimePrecise(Infinity), "0:00.0");
    assert.equal(fmtTimePrecise(NaN), "0:00.0");
  });
});

describe("audio-editor.js: no contiene trampas CSP (2026-12-14)", () => {
  const source = readFileSync(EDITOR_PATH, "utf8");

  it("ningún `onclick:` como atributo (acabaría en setAttribute y la CSP lo bloquea como inline event handler)", () => {
    // Quitamos comentarios de línea (// …) y comentarios de bloque antes de buscar: nuestras propias notas
    // llevan la palabra `onclick:` en el texto y no deberían contar como código.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !/^\s*\/\//.test(line))
      .join('\n');
    const inlineAttr = /\bonclick\s*:/.test(code);
    assert.equal(inlineAttr, false, "audio-editor.js no debe pasar `onclick:` como atributo a el() (CSP lo rechaza como inline event handler)");
    for (const name of ["onchange", "onkeydown", "onkeyup", "onkeypress", "oninput", "onblur", "onfocus", "onmousedown", "onmouseup", "onsubmit", "onload"]) {
      assert.equal(new RegExp(`\\b${name}\\s*:`).test(code), false, `audio-editor.js no debe pasar \`${name}:\` como atributo a el()`);
    }
  });

  it("no usa `className:` (ui/dom.js:18 lo pasa literal a setAttribute, no mapea a `class`)", () => {
    assert.equal(/\bclassName\s*:/.test(source), false, "usar `class:` en lugar de `className:` dentro de el()");
  });
});
