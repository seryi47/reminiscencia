// Una canción de YouTube con el Mac dormido, en el Worker de verdad (workerd) y con dos conversores de prueba: el primero contesta lo mismo que
// Cloudflare por un ordenador dormido, y el segundo es la reserva. Se ejecuta con: node --test tests/worker-e2e/mac-dormido.test.mjs

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';

import { startLocalServer } from '../../scripts/servidor_local.mjs';

const SIZE = 6 * 1024 * 1024;
const WAV = Buffer.alloc(SIZE, 5);
WAV.write('RIFF', 0, 'latin1');
WAV.writeUInt32LE(SIZE - 8, 4);
WAV.write('WAVE', 8, 'latin1');

const servers = [];
let local;
let asleep = false;
const asked = [];

async function converter(name) {
  const server = http.createServer((request, response) => {
    asked.push(name);
    if (name === 'mac' && asleep) { response.writeHead(530, { 'Content-Type': 'text/plain' }).end('error code: 1033'); return; }
    const url = new URL(request.url, 'http://conversor');
    const json = (body) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/api/convert') json({ jobId: `cancion-${name}` });
    else if (url.pathname === '/api/status') json({ status: 'completed', downloadUrl: '/api/download/cancion' });
    else response.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(SIZE) }).end(WAV);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

before(async () => {
  const upstreams = [await converter('mac'), await converter('reserva')].join(',');
  local = await startLocalServer({ ...(process.env.WORKER_DIR ? { workerDir: process.env.WORKER_DIR } : {}), convertUpstreams: upstreams });
});

after(async () => {
  await local?.stop();
  for (const server of servers) { server.closeAllConnections(); server.close(); }
});

const convert = () => fetch(`${local.url}/api/youtube/convert`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abcdefghijk' }),
});

test('el Mac se duerme con una canción a medias: se hace otra vez en la reserva y llega entera', async () => {
  const started = await (await convert()).json();
  assert.equal(started.jobId, '0#cancion-mac');
  asleep = true;
  assert.equal((await fetch(`${local.url}/api/youtube/status?jobId=${encodeURIComponent(started.jobId)}`)).status, 404);

  const again = await convert();
  assert.equal(again.status, 200);
  const { jobId } = await again.json();
  assert.equal(jobId, '1#cancion-reserva');
  const response = await fetch(`${local.url}/api/youtube/download?jobId=${encodeURIComponent(jobId)}`);
  assert.equal(response.status, 200);
  assert.ok(Buffer.from(await response.arrayBuffer()).equals(WAV));
  assert.ok(asked.includes('mac') && asked.includes('reserva'));
});
