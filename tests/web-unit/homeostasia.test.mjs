// Suelo de duración de la transferencia web (ADR-0046): wavDurationSeconds mide la duración real de un WAV por su cabecera
// (byteRate del trozo «fmt » y bytes reales de «data»), espejo de la lógica de la APK, para rechazar descargas truncadas.
// Ejecución: node --test tests/web-unit/homeostasia.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { MIN_TRANSFER_DURATION_S, downloadWav, enoughToPlay, wavDurationSeconds, wavLayout, wavStart } from '../../frontend/web/js/views/homeostasia.js';

// Construye una cabecera WAV con un `fmt ` real (byteRate dado) y un `data` declarado; devuelve {head, totalSize} donde
// totalSize simula el tamaño REAL del blob (= 44 + dataBytes), que es lo que mide la función (no el tamaño declarado).
function wav({ byteRate, dataBytes }) {
  const total = 44 + dataBytes;
  const b = new Uint8Array(Math.min(total, 65536));
  const str = (o, s) => { for (let i = 0; i < s.length; i += 1) b[o + i] = s.charCodeAt(i); };
  const le32 = (o, v) => { b[o] = v & 0xff; b[o + 1] = (v >> 8) & 0xff; b[o + 2] = (v >> 16) & 0xff; b[o + 3] = (v >> 24) & 0xff; };
  const le16 = (o, v) => { b[o] = v & 0xff; b[o + 1] = (v >> 8) & 0xff; };
  str(0, 'RIFF'); le32(4, total - 8); str(8, 'WAVE');
  str(12, 'fmt '); le32(16, 16); le16(20, 1); le16(22, 2); le32(24, 48000); le32(28, byteRate); le16(32, 4); le16(34, 16);
  str(36, 'data'); le32(40, dataBytes);
  return { head: b, totalSize: total };
}

describe('wavDurationSeconds (suelo de 90 s en la transferencia web)', () => {
  test('mide la duración por byteRate y bytes reales, no por lo que declara la cabecera', () => {
    const { head, totalSize } = wav({ byteRate: 100, dataBytes: 18000 }); // 180 s
    assert.equal(wavDurationSeconds(head, totalSize), 180);
  });

  test('detecta un WAV truncado (duración por debajo del suelo)', () => {
    const { head, totalSize } = wav({ byteRate: 100, dataBytes: 1000 }); // 10 s
    assert.ok(wavDurationSeconds(head, totalSize) < MIN_TRANSFER_DURATION_S);
  });

  test('no se fía del tamaño declarado: usa el tamaño real del blob', () => {
    // La cabecera declara data=18000 (180 s), pero el blob real solo trae 1000 bytes de data → 10 s.
    const { head } = wav({ byteRate: 100, dataBytes: 18000 });
    assert.equal(wavDurationSeconds(head, 44 + 1000), 10);
  });

  test('devuelve null si no es un WAV legible (no rechaza por no poder medir)', () => {
    assert.equal(wavDurationSeconds(new Uint8Array([1, 2, 3]), 3), null);
    const noFmt = new Uint8Array(12);
    'RIFF'.split('').forEach((c, i) => { noFmt[i] = c.charCodeAt(0); });
    'WAVE'.split('').forEach((c, i) => { noFmt[8 + i] = c.charCodeAt(0); });
    assert.equal(wavDurationSeconds(noFmt, 12), null);
  });
});

// Lo que se pide con «Escuchar» suena mientras se baja (ADR-0021): el WAV de una canción son unos 50 MB.
describe('escuchar un WAV que todavía está llegando', () => {
  const byteRate = 176_400; // 44,1 kHz, estéreo, 16 bits
  const total = 282 * byteRate;
  const after = (elapsedMs, bytesPerSecond) => enoughToPlay({ received: Math.min(total, bytesPerSecond * elapsedMs / 1000), total, byteRate, elapsedMs });

  test('con buena conexión suena al segundo y pico; con una lenta espera a que no se vaya a parar', () => {
    assert.equal(after(500, 3_600_000), false, 'medio segundo: diez segundos de canción y quedan catorce de descarga');
    assert.equal(after(1500, 3_600_000), true);
    assert.equal(after(1500, 400_000), false);
    assert.equal(after(40_000, 400_000), false, 'lo que hay duraría muy poco más que el resto de la descarga');
    assert.equal(after(52_000, 400_000), true);
    assert.equal(after(60_000, 100_000), false, 'más lento que la canción: solo cuando casi ha llegado entera');
  });

  test('sin nada recibido o sin saber cuánto ocupa un segundo, no suena', () => {
    assert.equal(enoughToPlay({ received: 0, total, byteRate, elapsedMs: 10 }), false);
    assert.equal(enoughToPlay({ received: 1000, total, byteRate: 0, elapsedMs: 10 }), false);
  });

  test('el principio es un WAV completo: dice lo que de verdad trae y no parte una muestra', () => {
    const { head } = wav({ byteRate: 100, dataBytes: 18_000 });
    const layout = wavLayout(head);
    assert.deepEqual(layout, { byteRate: 100, blockAlign: 4, dataStart: 44, dataBytes: 18_000 });
    const { header, audioBytes } = wavStart(head, layout, 44 + 1003);
    assert.equal(audioBytes, 1000);
    assert.equal(header.length, 44);
    assert.equal(wavDurationSeconds(header, 44 + audioBytes), 10);
    const view = new DataView(header.buffer);
    assert.equal(view.getUint32(4, true), 36 + 1000);
    assert.equal(view.getUint32(40, true), 1000);
    assert.equal(new DataView(head.buffer).getUint32(40, true), 18_000, 'no toca la cabecera recibida');
  });

  // El Worker reenvía el WAV por trozos y sin Content-Length: sin mirar su cabecera, la canción no sonaba hasta tenerla entera.
  const DATA = 20_000;
  const arriving = ({ headers = {}, declared = DATA, size = 44 + DATA, breaks = false } = {}) => {
    const bytes = new Uint8Array(size);
    bytes.set(wav({ byteRate: 100, dataBytes: declared }).head.slice(0, 44));
    let sent = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (sent < size) { controller.enqueue(bytes.slice(sent, sent + 1500)); sent += 1500; return; }
        if (breaks) controller.error(new TypeError('network error')); else controller.close();
      },
    }), { headers: { 'Content-Type': 'audio/wav', ...headers } });
  };
  const downloading = (...responses) => {
    const asked = [];
    const heard = [];
    const fetchImpl = async (url) => { asked.push(url); return responses[asked.length - 1](); };
    return { asked, heard, run: () => downloadWav('/api/youtube/download?jobId=1', { fetchImpl, onAudio: (audio) => heard.push(audio) }) };
  };

  for (const [name, headers] of [['sin Content-Length', {}], ['con Content-Length', { 'Content-Length': String(44 + DATA) }]]) {
    test(`${name}, avisa una sola vez con el principio y devuelve el WAV entero`, async () => {
      const { asked, heard, run } = downloading(() => arriving({ headers }));
      const blob = await run();
      assert.equal(blob.size, 44 + DATA);
      assert.equal(asked.length, 1);
      assert.equal(heard.length, 1);
      assert.equal(heard[0].seconds, 200, 'la duración de la canción entera, no la del principio');
      assert.equal(heard[0].partial, true);
      assert.ok(heard[0].blob.size < blob.size, 'suena antes de haber llegado entera');
    });
  }

  test('si la cabecera no dice cuánto audio hay, espera a tenerla entera', async () => {
    const { heard, run } = downloading(() => arriving({ declared: 0 }));
    assert.equal((await run()).size, 44 + DATA);
    assert.deepEqual(heard, []);
  });

  // Visto el 2026-12-29: una descarga terminó «bien» con 24 MB de 35. Eran más de 90 s, así que habría entrado cortada.
  test('una descarga que se corta sin dar error se vuelve a pedir, y lo que ya sonaba no se avisa otra vez', async () => {
    const { asked, heard, run } = downloading(() => arriving({ size: 14_000 }), () => arriving());
    assert.equal((await run()).size, 44 + DATA);
    assert.equal(asked.length, 2);
    assert.equal(heard.length, 1);
  });

  test('una descarga que falla a medias se vuelve a pedir', async () => {
    const { asked, run } = downloading(() => arriving({ size: 6000, breaks: true }), () => arriving());
    assert.equal((await run()).size, 44 + DATA);
    assert.equal(asked.length, 2);
  });

  test('si se corta siempre, falla en vez de entregar un trozo', async () => {
    const { asked, run } = downloading(...[14_000, 9000, 12_000].map((size) => () => arriving({ size })));
    await assert.rejects(run(), /se ha cortado varias veces/);
    assert.equal(asked.length, 3);
  });

  test('si llega dos veces lo mismo, la cabecera declara de más y el audio es ese', async () => {
    const { asked, run } = downloading(() => arriving({ size: 14_000 }), () => arriving({ size: 14_000 }));
    assert.equal((await run()).size, 14_000);
    assert.equal(asked.length, 2);
  });
});
