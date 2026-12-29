// El audio de YouTube pasa entero por el Worker de verdad (workerd), con un conversor de prueba. Se ejecuta con:
//   node --test tests/worker-e2e/descarga-youtube.test.mjs
//
// El fallo que cubre (2026-12-29): el Worker reenviaba el WAV sin decir cuánto pesaba y, si la respuesta se cortaba, el
// navegador la daba por terminada: la canción entraba a medias en la biblioteca.

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { startLocalServer } from '../../scripts/servidor_local.mjs';

const SIZE = 6 * 1024 * 1024;
const WAV = Buffer.alloc(SIZE, 7);
WAV.write('RIFF', 0, 'latin1');
WAV.writeUInt32LE(SIZE - 8, 4);
WAV.write('WAVE', 8, 'latin1');

let converter;
let local;

before(async () => {
  converter = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://conversor');
    if (url.pathname === '/api/status') {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'completed', downloadUrl: `/api/download/${url.searchParams.get('jobId')}` }));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(SIZE) });
    if (url.pathname.endsWith('/entera')) response.end(WAV);
    else response.write(WAV.subarray(0, SIZE / 2), () => response.destroy());
  });
  await new Promise((resolve) => { converter.listen(0, '127.0.0.1', resolve); });
  // Con WORKER_DIR se prueba otra copia del Worker, como en publicar.test.mjs.
  local = await startLocalServer({ ...(process.env.WORKER_DIR ? { workerDir: process.env.WORKER_DIR } : {}), convertUpstreams: `http://127.0.0.1:${converter.address().port}` });
});

after(async () => {
  await local?.stop();
  converter?.closeAllConnections();
  converter?.close();
});

const download = (job) => fetch(`${local.url}/api/youtube/download?jobId=${encodeURIComponent(`0#${job}`)}`);

describe('descargar el WAV de una canción de YouTube', () => {
  test('llega entero, byte a byte, y con su tamaño', async () => {
    const response = await download('entera');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-length'), String(SIZE));
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(WAV));
  });

  test('si el conversor se corta a medias, la descarga falla en vez de parecer una canción más corta', async () => {
    const response = await download('cortada');
    assert.equal(response.status, 200);
    await assert.rejects(response.arrayBuffer());
  });
});
