// Pruebas de la salud del pool de conversores y su cron (ADR-0054, 2026-12-19).
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkConvertPoolHealth,
  snapshotConverterUpstreamHealth,
  resetConverterUpstreamHealth,
  resetConverterFailureStreaks,
  converterFailureStreak,
  isConverterUpstreamUp,
  CONVERT_UPSTREAM_ALERT_STREAK,
} from '../../frontend/web/server/youtube-common.js';

describe('pool de conversores: salud y alertas', () => {
  beforeEach(() => {
    resetConverterUpstreamHealth();
    resetConverterFailureStreaks();
  });

  it('snapshot: por defecto todo up, downUntil null', () => {
    const snapshot = snapshotConverterUpstreamHealth(['https://a.test', 'https://b.test']);
    assert.equal(snapshot.length, 2);
    for (const entry of snapshot) {
      assert.equal(entry.up, true);
      assert.equal(entry.downUntil, null);
      assert.equal(entry.msRemaining, 0);
    }
  });

  it('checkConvertPoolHealth: POST /api/convert con jobId válido mantiene up; streak limpia tras cada éxito', async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, method: init.method });
      return new Response(JSON.stringify({ jobId: 'abc123' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const snapshot = await checkConvertPoolHealth({
      upstreams: ['https://a.test', 'https://b.test'],
      fetchImpl,
    });
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.endsWith('/api/convert'));
    assert.equal(calls[0].method, 'POST');
    assert.ok(snapshot.every((entry) => entry.up));
    assert.equal(converterFailureStreak('https://a.test'), 0);
  });

  it('checkConvertPoolHealth: fallo marca caído y suma a streak; 3 fallos → alerta', async () => {
    const original = console.error;
    const alerts = [];
    console.error = (...args) => alerts.push(args.join(' '));
    try {
      const fetchImpl = async () => { throw new TypeError('network down'); };
      for (let i = 1; i <= 3; i += 1) {
        await checkConvertPoolHealth({
          upstreams: ['https://a.test'],
          fetchImpl,
        });
        assert.equal(converterFailureStreak('https://a.test'), i);
      }
      // En el 3er fallo debe haber salido la alerta.
      assert.ok(alerts.some((msg) => /ALERTA.*https:\/\/a\.test/.test(msg)));
      // Y el upstream está marcado caído.
      assert.equal(isConverterUpstreamUp('https://a.test'), false);
    } finally {
      console.error = original;
    }
  });

  it('checkConvertPoolHealth: tras fallos sucesivos, un 200 con jobId resetea la racha y limpia caído', async () => {
    let fail = true;
    const fetchImpl = async () => (fail
      ? new Response('', { status: 500 })
      : new Response(JSON.stringify({ jobId: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await checkConvertPoolHealth({ upstreams: ['https://a.test'], fetchImpl });
    await checkConvertPoolHealth({ upstreams: ['https://a.test'], fetchImpl });
    assert.equal(converterFailureStreak('https://a.test'), 2);
    assert.equal(isConverterUpstreamUp('https://a.test'), false);
    fail = false;
    await checkConvertPoolHealth({ upstreams: ['https://a.test'], fetchImpl });
    assert.equal(converterFailureStreak('https://a.test'), 0);
    assert.equal(isConverterUpstreamUp('https://a.test'), true);
  });

  it('CONVERT_UPSTREAM_ALERT_STREAK está exportado y vale 3 (racha para alerta)', () => {
    assert.equal(CONVERT_UPSTREAM_ALERT_STREAK, 3);
  });

  it('ntfyTopic vacío: NO llama a ntfy.sh (solo console.error como fallback)', async () => {
    const original = console.error;
    console.error = () => {}; // silenciar ALERTA
    const ntfyCalls = [];
    try {
      const fetchImpl = async (url) => {
        if (url.includes('ntfy.sh')) ntfyCalls.push(url);
        throw new TypeError('down');
      };
      for (let i = 0; i < 3; i += 1) {
        await checkConvertPoolHealth({ upstreams: ['https://x.test'], fetchImpl, ntfyTopic: '' });
      }
      assert.equal(ntfyCalls.length, 0, 'sin topic no debe tocar ntfy.sh');
    } finally {
      console.error = original;
    }
  });

  it('ntfyTopic puesto + racha ≥ 3: POST a https://ntfy.sh/<topic> con Priority high', async () => {
    const original = console.error;
    console.error = () => {};
    const ntfyCalls = [];
    try {
      const fetchImpl = async (url, init = {}) => {
        if (String(url).startsWith('https://ntfy.sh/')) {
          ntfyCalls.push({ url: String(url), init });
          return new Response('', { status: 200 });
        }
        throw new TypeError('convert down');
      };
      // Dos fallos: todavía NO notifica.
      for (let i = 0; i < 2; i += 1) {
        await checkConvertPoolHealth({ upstreams: ['https://y.test'], fetchImpl, ntfyTopic: 'mi-topic-secreto' });
      }
      assert.equal(ntfyCalls.length, 0, 'por debajo del umbral, sin notificación');
      // Tercer fallo → alcanza la racha.
      await checkConvertPoolHealth({ upstreams: ['https://y.test'], fetchImpl, ntfyTopic: 'mi-topic-secreto' });
      assert.equal(ntfyCalls.length, 1, 'al alcanzar racha se notifica una vez');
      const call = ntfyCalls[0];
      assert.equal(call.url, 'https://ntfy.sh/mi-topic-secreto');
      assert.equal(call.init.method, 'POST');
      assert.equal(call.init.headers?.Priority, 'high');
      assert.ok(String(call.init.body).includes('https://y.test'));
    } finally {
      console.error = original;
    }
  });

  it('si ntfy.sh también falla, el cron no se bloquea (silencia el error)', async () => {
    const original = console.error;
    console.error = () => {};
    try {
      const fetchImpl = async (url) => {
        if (String(url).startsWith('https://ntfy.sh/')) throw new TypeError('ntfy down too');
        throw new TypeError('convert down');
      };
      for (let i = 0; i < 3; i += 1) {
        await checkConvertPoolHealth({ upstreams: ['https://z.test'], fetchImpl, ntfyTopic: 'otro' });
      }
      // No lanza: sobrevive el error de ntfy.
      assert.equal(converterFailureStreak('https://z.test'), 3);
    } finally {
      console.error = original;
    }
  });
});
