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

  it('checkConvertPoolHealth: 200 OK mantiene up; streak limpia tras cada éxito', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      return new Response('', { status: 200 });
    };
    const snapshot = await checkConvertPoolHealth({
      upstreams: ['https://a.test', 'https://b.test'],
      fetchImpl,
    });
    assert.equal(calls.length, 2);
    assert.ok(calls[0].endsWith('/'));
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

  it('checkConvertPoolHealth: tras fallos sucesivos, un 200 resetea la racha y limpia caído', async () => {
    let fail = true;
    const fetchImpl = async () => (fail
      ? new Response('', { status: 500 })
      : new Response('', { status: 200 }));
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
});
