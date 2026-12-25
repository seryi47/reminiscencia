// Tests del nuevo endpoint R2 de distribución de APKs (25-dic-2026).
// Verifican que `handleApkDownload`, `handleManifestByTarget` y `handleConsolidatedManifest` sirvan desde el bucket
// público, respondan 404 cuando no existe, y que el consolidated manifest combine los 4 archs correctamente.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apkKeyOf,
  handleApkDownload,
  handleConsolidatedManifest,
  handleManifestByTarget,
  isConsolidatedManifest,
  manifestTargetOf,
  _testing,
} from '../../worker/src/releases.js';
import { fakeR2 } from './r2-falso.mjs';

function envWith(bucket) {
  return { PUBLIC_BUCKET: bucket };
}

test('apkKeyOf reconoce rutas válidas y descarta el resto', () => {
  assert.equal(apkKeyOf('/releases/android/1.4.80/arm64-v8a.apk'), 'releases/android/1.4.80/arm64-v8a.apk');
  assert.equal(apkKeyOf('/releases/android/1.4.80/universal.apk'), 'releases/android/1.4.80/universal.apk');
  assert.equal(apkKeyOf('/releases/android/1.4.80/x86_64.apk'), 'releases/android/1.4.80/x86_64.apk');
  assert.equal(apkKeyOf('/releases/android/v1.4.80/arm64-v8a.apk'), null, 'version con v no vale');
  assert.equal(apkKeyOf('/releases/android/1.4.80/mips.apk'), null, 'arch desconocida');
  assert.equal(apkKeyOf('/releases/android/1.4/arm64-v8a.apk'), null, 'version X.Y no vale');
  assert.equal(apkKeyOf('/foo.apk'), null);
});

test('manifestTargetOf e isConsolidatedManifest', () => {
  assert.equal(manifestTargetOf('/api/releases/android/latest-arm64-v8a'), 'arm64-v8a');
  assert.equal(manifestTargetOf('/api/releases/android/latest-universal'), 'universal');
  assert.equal(manifestTargetOf('/api/releases/android/latest-mips'), null);
  assert.equal(manifestTargetOf('/api/releases/android/latest-arm64-v8a.json'), null, 'sin extensión');
  assert.equal(isConsolidatedManifest('/api/releases/android/latest'), true);
  assert.equal(isConsolidatedManifest('/api/releases/android/latest-arm64-v8a'), false);
});

test('handleApkDownload devuelve 404 si la APK no está en el bucket', async () => {
  const bucket = fakeR2();
  const req = new Request('https://x/releases/android/1.4.80/arm64-v8a.apk');
  const res = await handleApkDownload(req, envWith(bucket), '/releases/android/1.4.80/arm64-v8a.apk');
  assert.equal(res.status, 404);
});

test('handleApkDownload sirve la APK con content-type correcto', async () => {
  const bucket = fakeR2();
  const apkBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]); // cabecera ZIP válida
  await bucket.put('releases/android/1.4.80/arm64-v8a.apk', apkBytes);
  const req = new Request('https://x/releases/android/1.4.80/arm64-v8a.apk');
  const res = await handleApkDownload(req, envWith(bucket), '/releases/android/1.4.80/arm64-v8a.apk');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/vnd.android.package-archive');
  assert.match(res.headers.get('cache-control') || '', /immutable/);
});

test('handleApkDownload HEAD devuelve cabeceras sin cuerpo', async () => {
  const bucket = fakeR2();
  await bucket.put('releases/android/1.4.80/universal.apk', new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
  const req = new Request('https://x/releases/android/1.4.80/universal.apk', { method: 'HEAD' });
  const res = await handleApkDownload(req, envWith(bucket), '/releases/android/1.4.80/universal.apk');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), '4');
});

test('handleManifestByTarget sirve JSON de latest-<target>.json', async () => {
  const bucket = fakeR2();
  const manifest = {
    version: '1.4.80',
    arch: 'arm64-v8a',
    url: 'https://reminiscencia.cometia.es/releases/android/1.4.80/arm64-v8a.apk',
    sha256: 'deadbeef',
    published_at: '2026-12-25T20:00:00Z',
  };
  await bucket.put('releases/android/latest-arm64-v8a.json', JSON.stringify(manifest));
  const req = new Request('https://x/api/releases/android/latest-arm64-v8a');
  const res = await handleManifestByTarget(req, envWith(bucket), '/api/releases/android/latest-arm64-v8a');
  assert.equal(res.status, 200);
  const body = JSON.parse(await res.text());
  assert.equal(body.version, '1.4.80');
  assert.equal(body.arch, 'arm64-v8a');
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('handleManifestByTarget 404 si no existe el manifest', async () => {
  const bucket = fakeR2();
  const req = new Request('https://x/api/releases/android/latest-arm64-v8a');
  const res = await handleManifestByTarget(req, envWith(bucket), '/api/releases/android/latest-arm64-v8a');
  assert.equal(res.status, 404);
});

test('handleConsolidatedManifest une los manifests arch presentes y devuelve la versión MÁS NUEVA', async () => {
  const bucket = fakeR2();
  // arm64 ya en 1.4.80 (progressive publish terminó primero), los demás aún en 1.4.79.
  await bucket.put('releases/android/latest-arm64-v8a.json', JSON.stringify({
    version: '1.4.80', arch: 'arm64-v8a', url: 'https://x/80/arm64.apk', sha256: 'a', published_at: '2026-12-25T20:00:01Z',
  }));
  await bucket.put('releases/android/latest-universal.json', JSON.stringify({
    version: '1.4.79', arch: 'universal', url: 'https://x/79/u.apk', sha256: 'b', published_at: '2026-12-25T18:00:00Z',
  }));
  const req = new Request('https://x/api/releases/android/latest');
  const res = await handleConsolidatedManifest(req, envWith(bucket));
  assert.equal(res.status, 200);
  const body = JSON.parse(await res.text());
  assert.equal(body.version, '1.4.80', 'la versión consolidada es la más nueva entre los archs disponibles');
  assert.equal(body.assets.length, 2);
  const archs = body.assets.map(a => a.arch).sort();
  assert.deepEqual(archs, ['arm64-v8a', 'universal']);
});

test('handleConsolidatedManifest 404 si no hay ningún manifest', async () => {
  const bucket = fakeR2();
  const req = new Request('https://x/api/releases/android/latest');
  const res = await handleConsolidatedManifest(req, envWith(bucket));
  assert.equal(res.status, 404);
});

test('compareVersions trata campos faltantes como 0', () => {
  const { compareVersions } = _testing;
  assert.ok(compareVersions('1.4.80', '1.4.79') > 0);
  assert.ok(compareVersions('1.5.0', '1.4.99') > 0);
  assert.equal(compareVersions('1.4.80', '1.4.80'), 0);
  assert.ok(compareVersions('', '1.0.0') < 0);
  assert.ok(compareVersions('1.0.0', '') > 0);
});
