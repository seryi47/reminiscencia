// Pruebas del helper que calcula la huella acústica del Opus antes de publicar (ADR-0048 Fase B, 2026-12-23).
//
// No se monta WebAudio real: inyectamos `decode`, `fingerprint`, `OfflineCtor` y `AudioCtor` para describir el
// contrato completo sin depender del navegador. Verifica:
//   1. El payload que llega a `sendBuzonPublish` incluye `fingerprint:{hashes,offsets}` cuando el audio decodifica.
//   2. Si el decodificador lanza (fichero corrupto), la huella sale `null` y la publicación sigue SIN el campo.
//   3. Si no hay WebAudio en el entorno (sin AudioContext/OfflineAudioContext), la huella sale `null`.
//   4. El tope `MAX_HASHES` recorta pares desmesurados sin crecer el payload sin límite.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  computeFingerprintForOpus,
  decodeOpusTo16kMono,
  MAX_HASHES,
} from '../../frontend/web/js/cuidador/fingerprint-opus.js';
import { sendBuzonPublish } from '../../frontend/web/js/catalog-remote.js';

// -- Mocks mínimos de WebAudio -------------------------------------------------
function fakeAudioBuffer({ duration = 2.5, sampleRate = 48000, channels = 1, samples = null } = {}) {
  const data = samples ?? new Float32Array(Math.ceil(duration * sampleRate));
  return {
    duration,
    sampleRate,
    numberOfChannels: channels,
    getChannelData: () => data,
  };
}

class FakeAudioContext {
  constructor() { this.closed = false; }
  async close() { this.closed = true; }
}

class FakeOfflineAudioContext {
  constructor(channels, length, sampleRate) {
    this.channels = channels; this.length = length; this.sampleRate = sampleRate;
    this.destination = {};
  }
  createBufferSource() { return { buffer: null, connect() {}, start() {} }; }
  async startRendering() {
    // Devuelve algo con el número de muestras esperado; el valor concreto no importa (el `fingerprint` está mockeado).
    const data = new Float32Array(this.length);
    return { getChannelData: () => data };
  }
}

// -- Tests ---------------------------------------------------------------------

describe('computeFingerprintForOpus', () => {
  test('devuelve {hashes, offsets} con audio decodificable', async () => {
    const decode = async () => fakeAudioBuffer({ duration: 1 });
    const fingerprint = () => [
      { hash: 10, offset: 0 },
      { hash: 20, offset: 2 },
      { hash: 30, offset: 5 },
    ];
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const fp = await computeFingerprintForOpus(bytes, {
      decode,
      fingerprint,
      AudioCtor: FakeAudioContext,
      OfflineCtor: FakeOfflineAudioContext,
    });
    assert.ok(fp, 'debe devolver un objeto');
    assert.deepEqual(fp.hashes, [10, 20, 30]);
    assert.deepEqual(fp.offsets, [0, 2, 5]);
  });

  test('con fallo al decodificar (audio corrupto) devuelve null y no lanza', async () => {
    const decode = async () => { throw new Error('Opus roto'); };
    const logs = [];
    const fp = await computeFingerprintForOpus(new Uint8Array([0]), {
      decode,
      fingerprint: () => [{ hash: 1, offset: 0 }],
      AudioCtor: FakeAudioContext,
      OfflineCtor: FakeOfflineAudioContext,
      logger: { warn: (...args) => logs.push(args) },
    });
    assert.equal(fp, null);
    assert.ok(logs.length === 1, 'debe loguear un aviso, no bloquear');
  });

  test('sin WebAudio en el entorno devuelve null', async () => {
    const fp = await computeFingerprintForOpus(new Uint8Array([1]), {
      AudioCtor: null,
      OfflineCtor: null,
      logger: { warn: () => {} },
    });
    assert.equal(fp, null);
  });

  test('bytes vacíos → null (sin tocar WebAudio)', async () => {
    const fp = await computeFingerprintForOpus(new Uint8Array(0));
    assert.equal(fp, null);
  });

  test('recorta a maxHashes (protege el payload)', async () => {
    const big = new Array(MAX_HASHES + 50).fill(null).map((_, i) => ({ hash: i, offset: i }));
    const fp = await computeFingerprintForOpus(new Uint8Array([1]), {
      decode: async () => fakeAudioBuffer({ duration: 60 }),
      fingerprint: () => big,
      AudioCtor: FakeAudioContext,
      OfflineCtor: FakeOfflineAudioContext,
      maxHashes: 100,
    });
    assert.ok(fp);
    assert.equal(fp.hashes.length, 100);
    assert.equal(fp.offsets.length, 100);
    assert.equal(fp.hashes[0], 0);
    assert.equal(fp.hashes[99], 99);
  });

  test('fingerprint vacío → null (no manda campo inútil)', async () => {
    const fp = await computeFingerprintForOpus(new Uint8Array([1]), {
      decode: async () => fakeAudioBuffer({ duration: 1 }),
      fingerprint: () => [],
      AudioCtor: FakeAudioContext,
      OfflineCtor: FakeOfflineAudioContext,
    });
    assert.equal(fp, null);
  });
});

describe('decodeOpusTo16kMono', () => {
  test('pide OfflineAudioContext a 16 kHz y 1 canal', async () => {
    let seenArgs = null;
    class SpyOfflineCtor extends FakeOfflineAudioContext {
      constructor(channels, length, sampleRate) {
        super(channels, length, sampleRate);
        seenArgs = { channels, length, sampleRate };
      }
    }
    await decodeOpusTo16kMono(new Uint8Array([1, 2, 3]), {
      AudioCtor: FakeAudioContext,
      OfflineCtor: SpyOfflineCtor,
      decode: async () => fakeAudioBuffer({ duration: 2 }),
    });
    assert.deepEqual(seenArgs, { channels: 1, length: Math.ceil(2 * 16000), sampleRate: 16000 });
  });

  test('lanza si el audio decodifica a duración cero', async () => {
    await assert.rejects(
      () => decodeOpusTo16kMono(new Uint8Array([1]), {
        AudioCtor: FakeAudioContext,
        OfflineCtor: FakeOfflineAudioContext,
        decode: async () => fakeAudioBuffer({ duration: 0 }),
      }),
      /vacío o sin duración/,
    );
  });
});

// -- Integración con el payload que llega al Worker ---------------------------

describe('payload de /api/buzon/publish con huella', () => {
  function makeAuthorizedFetch() {
    let seen = null;
    const fetchImpl = async (path, init) => {
      seen = { path, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ ok: true, version: 1 }), { status: 200 });
    };
    return { fetchImpl, getSeen: () => seen };
  }

  test('el campo fingerprint llega en cada canción cuando se calcula bien', async () => {
    const { fetchImpl, getSeen } = makeAuthorizedFetch();

    // Simula lo que hace app.js::publishToCatalog: calcular huella y añadirla al payload que recibe sendBuzonPublish.
    const fingerprint = await computeFingerprintForOpus(new Uint8Array([1, 2, 3]), {
      decode: async () => fakeAudioBuffer({ duration: 1 }),
      fingerprint: () => [{ hash: 42, offset: 0 }, { hash: 99, offset: 3 }],
      AudioCtor: FakeAudioContext,
      OfflineCtor: FakeOfflineAudioContext,
    });
    const payload = {
      sha256: 'a'.repeat(64),
      title: 'Test',
      codec: 'opus',
      source: 'web-buzon',
      public: true,
      ...(fingerprint ? { fingerprint } : {}),
    };
    await sendBuzonPublish({ songs: [payload], ifMatch: 7 }, { authorizedFetch: fetchImpl });

    const seen = getSeen();
    assert.equal(seen.body.if_match, 7);
    assert.equal(seen.body.songs.length, 1);
    assert.deepEqual(seen.body.songs[0].fingerprint, { hashes: [42, 99], offsets: [0, 3] });
  });

  test('cuando el decodificador falla, la canción se envía SIN fingerprint (no bloquea)', async () => {
    const { fetchImpl, getSeen } = makeAuthorizedFetch();
    const fingerprint = await computeFingerprintForOpus(new Uint8Array([1, 2, 3]), {
      decode: async () => { throw new Error('corrupto'); },
      AudioCtor: FakeAudioContext,
      OfflineCtor: FakeOfflineAudioContext,
      logger: { warn: () => {} },
    });
    assert.equal(fingerprint, null, 'el helper debe devolver null con audio corrupto');
    const payload = {
      sha256: 'b'.repeat(64),
      title: 'Test corrupto',
      codec: 'opus',
      source: 'web-buzon',
      public: true,
      ...(fingerprint ? { fingerprint } : {}),
    };
    await sendBuzonPublish({ songs: [payload], ifMatch: 0 }, { authorizedFetch: fetchImpl });

    const seen = getSeen();
    assert.equal(seen.body.songs.length, 1);
    assert.ok(!('fingerprint' in seen.body.songs[0]), 'el payload no debe llevar fingerprint cuando no se pudo calcular');
    // El resto de campos del contrato siguen intactos.
    assert.equal(seen.body.songs[0].sha256, 'b'.repeat(64));
    assert.equal(seen.body.songs[0].title, 'Test corrupto');
  });
});
