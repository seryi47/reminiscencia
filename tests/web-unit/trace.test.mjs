// Tests del módulo de observabilidad del Worker (worker/src/trace.js, sección 11 del user).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { newTraceId, traceFor, TRACE_HEADER } from '../../worker/src/trace.js';

describe('newTraceId', () => {
  it('devuelve 16 caracteres hex minúscula', () => {
    for (let i = 0; i < 20; i++) {
      const id = newTraceId();
      assert.match(id, /^[0-9a-f]{16}$/);
    }
  });

  it('cada llamada genera un id distinto (entropía razonable)', () => {
    const ids = new Set();
    for (let i = 0; i < 100; i++) ids.add(newTraceId());
    assert.equal(ids.size, 100, 'ningún par repetido en 100 iteraciones');
  });
});

describe('traceFor', () => {
  it('usa el X-Trace-Id del request cuando es válido', () => {
    const req = new Request('https://x', { headers: { 'X-Trace-Id': 'deadbeefcafebabe' } });
    assert.equal(traceFor(req), 'deadbeefcafebabe');
  });

  it('acepta mayúsculas y las normaliza a minúsculas', () => {
    const req = new Request('https://x', { headers: { 'X-Trace-Id': 'DEADBEEFCAFEBABE' } });
    assert.equal(traceFor(req), 'deadbeefcafebabe');
  });

  it('acepta de 8 a 64 hex (rango flexible)', () => {
    for (const valid of ['12345678', 'a'.repeat(32), 'f'.repeat(64)]) {
      const req = new Request('https://x', { headers: { 'X-Trace-Id': valid } });
      assert.equal(traceFor(req), valid.toLowerCase());
    }
  });

  it('genera uno nuevo si el header es inválido', () => {
    for (const invalid of ['', 'short', 'ZZZZ', 'f'.repeat(65), 'xyz', 'no-hex-123g']) {
      const req = new Request('https://x', { headers: { 'X-Trace-Id': invalid } });
      const id = traceFor(req);
      assert.match(id, /^[0-9a-f]{16}$/);
      assert.notEqual(id, invalid);
    }
  });

  it('genera uno nuevo si el header no existe', () => {
    const req = new Request('https://x');
    const id = traceFor(req);
    assert.match(id, /^[0-9a-f]{16}$/);
  });

  it('TRACE_HEADER es el nombre canónico', () => {
    assert.equal(TRACE_HEADER, 'X-Trace-Id');
  });
});

describe('handleRequest propaga X-Trace-Id en la respuesta', () => {
  it('request con X-Trace-Id lo devuelve en la respuesta', async () => {
    const { handleRequest } = await import('../../worker/src/index.js');
    const req = new Request('https://reminiscencia.cometia.es/api/salud', {
      headers: { 'X-Trace-Id': '1234567890abcdef' },
    });
    const res = await handleRequest(req, {});
    assert.equal(res.headers.get('X-Trace-Id'), '1234567890abcdef');
  });

  it('request SIN X-Trace-Id recibe uno nuevo en la respuesta', async () => {
    const { handleRequest } = await import('../../worker/src/index.js');
    const req = new Request('https://reminiscencia.cometia.es/api/salud');
    const res = await handleRequest(req, {});
    const id = res.headers.get('X-Trace-Id');
    assert.match(id, /^[0-9a-f]{16}$/);
  });
});
