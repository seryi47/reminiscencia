// La identidad con la que la app del móvil le pide el audio a YouTube, publicada en la web (ADR-0063). La app la lee solo cuando la
// que lleva dentro deja de servir: un error aquí no se nota hasta ese día. Que la app la entiende lo prueba además
// mobile/test/youtube_direct_test.dart, pero esas pruebas no corren si solo se toca este fichero.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SHELL_ASSETS, isShellRequest } from '../../frontend/web/js/offline-core.js';

const WEB = new URL('../../frontend/web/', import.meta.url);

test('tiene lo que la app necesita para presentarse', () => {
  const { number, client, player } = JSON.parse(readFileSync(new URL('youtube-app.json', WEB), 'utf8'));
  assert.ok(Number.isInteger(number), 'el número del reproductor');
  for (const field of ['clientName', 'clientVersion', 'userAgent']) {
    // Van en cabeceras HTTP: una tilde o un salto de línea y la petición no sale.
    assert.match(client[field], /^[\x20-\x7e]+$/, field);
  }
  assert.ok(player === undefined || (typeof player === 'object' && player !== null && !Array.isArray(player)));
  for (const field of ['hl', 'gl', 'visitorData']) assert.ok(!(field in client), `${field} lo pone la app`);
});

test('se publica con la web y no se queda guardada en el navegador', () => {
  const ignored = readFileSync(new URL('.assetsignore', WEB), 'utf8').split('\n').map((line) => line.trim());
  assert.ok(!ignored.includes('youtube-app.json'));
  assert.ok(!SHELL_ASSETS.some((asset) => asset.includes('youtube-app')));
  assert.equal(isShellRequest('/youtube-app.json'), false);
});
