// Pruebas de la lógica pura del recortador (ADR-0053):
//  - audio-editor.js: computo de segmentos a conservar + duración resultante.
//  - worker/src/catalog-actions.js: acción replace_song_audio (validaciones + mutación).
//  - worker/src/replace-audio.js: parseOpusMetadata con un Ogg Opus sintético mínimo.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { keepSegments, computeTrimmedDuration } from '../../frontend/web/js/audio-editor.js';
import { applyAction } from '../../worker/src/catalog-actions.js';
import { parseOpusMetadata } from '../../worker/src/replace-audio.js';

describe('audio-editor: keepSegments', () => {
  test('sin regiones conserva todo', () => {
    assert.deepEqual(keepSegments(60, []), [[0, 60]]);
  });

  test('recorte del principio', () => {
    assert.deepEqual(keepSegments(60, [{ start: 0, end: 5 }]), [[5, 60]]);
  });

  test('recorte del final', () => {
    assert.deepEqual(keepSegments(60, [{ start: 55, end: 60 }]), [[0, 55]]);
  });

  test('varios cortes del medio', () => {
    const segs = keepSegments(120, [
      { start: 10, end: 15 },
      { start: 40, end: 50 },
      { start: 100, end: 115 },
    ]);
    assert.deepEqual(segs, [[0, 10], [15, 40], [50, 100], [115, 120]]);
  });

  test('regiones solapadas se fusionan', () => {
    const segs = keepSegments(60, [
      { start: 10, end: 20 },
      { start: 15, end: 25 },
    ]);
    assert.deepEqual(segs, [[0, 10], [25, 60]]);
  });

  test('segmentos < 100 ms se descartan (no aportan y ffmpeg -c copy no los puede cortar fino)', () => {
    const segs = keepSegments(10, [{ start: 0.05, end: 9.96 }]);
    assert.deepEqual(segs, []);
  });

  test('computeTrimmedDuration suma los conservados', () => {
    const d = computeTrimmedDuration(120, [
      { start: 10, end: 15 },
      { start: 40, end: 50 },
    ]);
    assert.equal(d, 120 - 5 - 10);
  });
});

describe('catalog-actions: replace_song_audio', () => {
  const baseCatalog = Object.freeze({
    version: 10,
    updated_at: '2026-12-14T00:00:00Z',
    folders: [],
    songs: [{
      id: 'S1111111111111111',
      title: 'X',
      artist: 'Y',
      sha256: 'a'.repeat(64),
      duration_s: 200,
      size_bytes: 100000,
      audio: 'audio/S1111111111111111.opus',
      tags: [],
    }],
  });

  const good = {
    song_id: 'S1111111111111111',
    sha256: 'b'.repeat(64),
    duration_s: 140.123,
    size_bytes: 85000,
  };

  test('actualiza sha256, duración, size y audio?v=', () => {
    const { catalog, event } = applyAction(baseCatalog, 'replace_song_audio', good);
    const song = catalog.songs[0];
    assert.equal(song.sha256, 'b'.repeat(64));
    assert.equal(song.duration_s, 140.123);
    assert.equal(song.size_bytes, 85000);
    assert.equal(song.audio, 'audio/S1111111111111111.opus?v=bbbbbbbb');
    assert.equal(event.kind, 'replace_song_audio');
    assert.equal(event.song_id, 'S1111111111111111');
  });

  test('canción inexistente -> 404', () => {
    assert.throws(() => applyAction(baseCatalog, 'replace_song_audio', { ...good, song_id: 'S0000000000000000' }), (e) => e.status === 404);
  });

  test('sha256 mal formado -> 400', () => {
    assert.throws(() => applyAction(baseCatalog, 'replace_song_audio', { ...good, sha256: 'nope' }), (e) => e.status === 400);
  });

  test('duración 0 -> 400', () => {
    assert.throws(() => applyAction(baseCatalog, 'replace_song_audio', { ...good, duration_s: 0 }), (e) => e.status === 400);
  });

  test('size negativo -> 400', () => {
    assert.throws(() => applyAction(baseCatalog, 'replace_song_audio', { ...good, size_bytes: -1 }), (e) => e.status === 400);
  });
});

describe('catalog-actions: link_audio_by_id (rescate de huérfanas 2026-12-20)', () => {
  const orphanCatalog = Object.freeze({
    version: 10,
    updated_at: '2026-12-20T00:00:00Z',
    folders: [],
    songs: [{
      id: 'S2222222222222222',
      title: 'Huérfana',
      artist: 'Rescatable',
      duration_s: 180,
      audio: null,  // <-- huérfana
      tags: [],
    }, {
      id: 'S3333333333333333',
      title: 'Ya suena',
      artist: 'OK',
      audio: 'audio/S3333333333333333.opus',  // <-- ya tiene audio
      size_bytes: 123,
      tags: [],
    }],
  });

  test('engancha una canción huérfana a su fichero y setea size_bytes', () => {
    const { catalog, event } = applyAction(orphanCatalog, 'link_audio_by_id', {
      song_id: 'S2222222222222222',
      size_bytes: 456789,
    });
    const song = catalog.songs.find((s) => s.id === 'S2222222222222222');
    assert.equal(song.audio, 'audio/S2222222222222222.opus');
    assert.equal(song.size_bytes, 456789);
    assert.equal(event.kind, 'link_audio_by_id');
    assert.equal(event.audio, 'audio/S2222222222222222.opus');
  });

  test('una canción que ya tiene audio -> 409 (idempotencia opt-in del caller)', () => {
    assert.throws(
      () => applyAction(orphanCatalog, 'link_audio_by_id', { song_id: 'S3333333333333333', size_bytes: 123 }),
      (e) => e.status === 409,
    );
  });

  test('song_id inexistente -> 404', () => {
    assert.throws(
      () => applyAction(orphanCatalog, 'link_audio_by_id', { song_id: 'S0000000000000000', size_bytes: 1 }),
      (e) => e.status === 404,
    );
  });

  test('size_bytes negativo o no entero -> 400', () => {
    assert.throws(() => applyAction(orphanCatalog, 'link_audio_by_id', { song_id: 'S2222222222222222', size_bytes: -1 }), (e) => e.status === 400);
    assert.throws(() => applyAction(orphanCatalog, 'link_audio_by_id', { song_id: 'S2222222222222222', size_bytes: 1.5 }), (e) => e.status === 400);
  });
});

describe('replace-audio: parseOpusMetadata', () => {
  /** Construye un Ogg Opus mínimo sintético:
   *  - Page #1: header con "OggS", granule=0, "OpusHead" (channels=1, preskip=312, rate=48000).
   *  - Page #2: fake audio con granule_position = 48000 * 2 (2 segundos).
   */
  function syntheticOpus({ granuleSamples }) {
    function page({ granule, serial, pageSeq, flags, segments, payload }) {
      // OggS header: 27 bytes + lacing table
      const header = new Uint8Array(27 + segments.length);
      header.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
      header[4] = 0; // version
      header[5] = flags; // header type
      // granule_position (8 bytes LE)
      let g = BigInt(granule);
      for (let i = 0; i < 8; i++) { header[6 + i] = Number(g & 0xffn); g >>= 8n; }
      header[14] = serial & 0xff; header[15] = (serial >> 8) & 0xff;
      header[18] = pageSeq & 0xff;
      header[26] = segments.length;
      for (let i = 0; i < segments.length; i++) header[27 + i] = segments[i];
      const out = new Uint8Array(header.length + payload.length);
      out.set(header, 0);
      out.set(payload, header.length);
      return out;
    }
    // OpusHead: 19 bytes (magic 8 + ver 1 + ch 1 + preskip 2 + rate 4 + gain 2 + mapping 1)
    const head = new Uint8Array(19);
    head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
    head[8] = 1; // version
    head[9] = 1; // channels
    head[10] = 0x38; head[11] = 0x01; // preskip = 312 (LE)
    head[12] = 0x80; head[13] = 0xbb; head[14] = 0x00; head[15] = 0x00; // rate = 48000 (LE)
    const page1 = page({ granule: 0, serial: 1, pageSeq: 0, flags: 0x02, segments: [19], payload: head });
    const audio = new Uint8Array([0x7c, 0x01, 0x02, 0x03, 0x04]); // payload cualquiera
    const page2 = page({ granule: granuleSamples, serial: 1, pageSeq: 1, flags: 0x04, segments: [audio.length], payload: audio });
    const combined = new Uint8Array(page1.length + page2.length);
    combined.set(page1, 0);
    combined.set(page2, page1.length);
    // parseOpusMetadata exige un mínimo de 1024 bytes: rellenamos sin más páginas Ogg (sin "OggS") para no romper el escaneo de granule.
    const padded = new Uint8Array(1200);
    padded.set(combined, 0);
    return padded;
  }

  test('ogg opus bueno con 2 segundos', () => {
    const bytes = syntheticOpus({ granuleSamples: 48000 * 2 + 312 });
    const meta = parseOpusMetadata(bytes);
    assert.ok(meta.durationS > 1.99 && meta.durationS < 2.01, `durationS=${meta.durationS}`);
    assert.equal(meta.declaredSampleRate, 48000);
    assert.equal(meta.preskip, 312);
  });

  test('cuerpo demasiado pequeño -> 400', () => {
    const bytes = new Uint8Array(10);
    assert.throws(() => parseOpusMetadata(bytes), (e) => e.status === 400);
  });

  test('no empieza por OggS -> 415', () => {
    const bytes = new Uint8Array(1024);
    bytes[0] = 0x00;
    assert.throws(() => parseOpusMetadata(bytes), (e) => e.status === 415);
  });
});
