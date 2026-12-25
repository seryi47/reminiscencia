// Tests del move privado→público del buzón (ADR-0052 fix 2026-12-25). Simula un bucket privado con 40
// huérfanas acumuladas (~100 MB) y comprueba que:
//   - El flujo EXPLÍCITO (upload_id) mueve en O(1): 1 LIST pequeña + 1 GET + 1 hash + 1 PUT + 1 DELETE por canción.
//     No lee los ficheros de las OTRAS huérfanas; no hace sha256 de archivos ajenos; no revienta por CPU.
//   - El flujo FALLBACK (sin upload_id, size-filter) solo hashea candidatos con `size` igual al del batch; nunca
//     procesa el bucket entero. Así cubrimos las subidas antiguas y clientes viejos que no mandan upload_id.
//   - La seguridad se mantiene: si el sha256 real no coincide con el `sha256` del song (cliente miente o fichero
//     alterado), NO se mueve nada y no se asocia fichero incorrecto a songId.
//
// Mide instrumentando GET y hash: el test FALLA si el nº de GETs excede lo esperado — eso es exactamente lo que
// causó el bug original (iterar y hashear todas las huérfanas, agotando CPU).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';

import { fakeR2 } from './r2-falso.mjs';
import { _testing as catalogTesting } from '../../worker/src/catalog-api.js';

const { moveExplicitUploads, matchAndMoveOrphanedUploads } = catalogTesting;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fillBytes = (size, seed) => {
  const buf = new Uint8Array(size);
  let x = (seed * 2654435761) >>> 0;
  for (let i = 0; i < size; i += 1) {
    x = (x * 1664525 + 1013904223) >>> 0;
    buf[i] = x & 0xff;
  }
  return buf;
};

/** Crea 40 huérfanas en el bucket privado con tamaños distintos y filename genérico,
 *  igual que las observadas en producción el 25-dic. Devuelve el conjunto de {uploadId, bytes, sha, size}. */
async function seedOrphans(privateBucket, n = 40) {
  const result = [];
  for (let i = 0; i < n; i += 1) {
    // Tamaños entre 1 y 4 MB para alcanzar ~100 MB totales, como en producción (33 huérfanas de 1.6-4.2 MB).
    const size = 1_000_000 + (i * 73_019) % 3_200_000;
    const bytes = fillBytes(size, i + 1);
    const uploadId = `uuid-${String(i).padStart(4, '0')}`;
    await privateBucket.put(`entrada/${uploadId}/upload.opus`, bytes, {
      httpMetadata: { contentType: 'audio/ogg' },
    });
    result.push({ uploadId, bytes, sha: sha256(bytes), size });
  }
  return result;
}

/** Envuelve un bucket con contadores para medir GETs y PUTs — detecta regresiones de rendimiento. */
function instrument(bucket) {
  const counts = { get: 0, put: 0, list: 0, head: 0, deleteKeys: 0 };
  const wrapped = {
    get: async (key) => { counts.get += 1; return bucket.get(key); },
    put: async (...args) => { counts.put += 1; return bucket.put(...args); },
    head: async (key) => { counts.head += 1; return bucket.head(key); },
    delete: async (key) => { counts.deleteKeys += 1; return bucket.delete(key); },
    list: async (...args) => { counts.list += 1; return bucket.list(...args); },
  };
  return { wrapped, counts };
}

describe('move privado→público del buzón (ADR-0052 fix 2026-12-25)', () => {
  test('flujo EXPLÍCITO: con 40 huérfanas acumuladas, solo toca la del upload_id', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    const orphans = await seedOrphans(priv, 40);
    const target = orphans[17];  // publicamos la del medio
    const songId = 'S0000000000000017';

    const privInst = instrument(priv);
    const pubInst = instrument(pub);
    await moveExplicitUploads(
      { PRIVATE_BUCKET: privInst.wrapped, PUBLIC_BUCKET: pubInst.wrapped },
      [{ songId, uploadId: target.uploadId, expectedSha: target.sha }],
    );

    // El audio aparece en el público con el sha correcto.
    const moved = await pub.get(`audio/${songId}.opus`);
    assert.ok(moved, 'el audio debe estar en el bucket público');
    const movedSha = sha256(new Uint8Array(await moved.arrayBuffer()));
    assert.equal(movedSha, target.sha);

    // Y el privado NO tiene la huérfana movida.
    const stillThere = await priv.get(`entrada/${target.uploadId}/upload.opus`);
    assert.equal(stillThere, null, 'la huérfana debe quedar limpiada del privado');

    // Las OTRAS 39 huérfanas siguen intactas (no las tocamos).
    for (const o of orphans) {
      if (o.uploadId === target.uploadId) continue;
      const other = await priv.get(`entrada/${o.uploadId}/upload.opus`);
      assert.ok(other, `huérfana ${o.uploadId} debe seguir en el privado`);
    }

    // Rendimiento: en el explícito solo leemos la del uploadId objetivo. 1 LIST (el prefix de ese upload), 1 GET
    // (el fichero), 1 HEAD (comprobar si existe en público), 1 PUT (al público), 1 DELETE (limpieza privada).
    // El test anterior al fix hubiera hecho 40 GETs y 40 hashes aunque solo publicáramos 1 canción.
    assert.equal(privInst.counts.list, 1, '1 LIST (prefix del uploadId)');
    assert.equal(privInst.counts.get, 1, '1 GET del fichero');
    assert.equal(pubInst.counts.head, 1, '1 HEAD de audio/<songId>.opus');
    assert.equal(pubInst.counts.put, 1, '1 PUT al público');
  });

  test('flujo FALLBACK (size-filter): solo hashea candidatos con `size` del batch', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    const orphans = await seedOrphans(priv, 40);
    const target = orphans[7];
    const songId = 'S0000000000000007';

    const privInst = instrument(priv);
    const pubInst = instrument(pub);
    // bySha solo contiene nuestro target; sizesWanted solo su size.
    await matchAndMoveOrphanedUploads(
      { PRIVATE_BUCKET: privInst.wrapped, PUBLIC_BUCKET: pubInst.wrapped },
      { [target.sha]: songId },
      new Set([target.size]),
    );

    const moved = await pub.get(`audio/${songId}.opus`);
    assert.ok(moved, 'el audio debe estar en el bucket público');
    assert.equal(sha256(new Uint8Array(await moved.arrayBuffer())), target.sha);

    // CRÍTICO: el fallback hace 1 LIST global de entrada/ (sin cursor porque entran todos) y SOLO GET de las
    // huérfanas con `size` que coincide con sizesWanted. Como todos los tamaños del seed son distintos, solo hay
    // 1 candidata que pase el filtro. Antes del fix, se leían las 40 huérfanas (~100 MB) en cada publish y se
    // agotaba el CPU del Worker; aquí verificamos que no vuelve a pasar.
    assert.equal(privInst.counts.get, 1, 'solo 1 GET (el del tamaño coincidente)');
    assert.equal(pubInst.counts.put, 1, '1 PUT al público');
  });

  test('FALLBACK con varias huérfanas del mismo tamaño pero sha distinto: hashea todas, mueve la correcta', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    // 3 huérfanas del MISMO tamaño exacto pero contenido distinto (sha256 distintos).
    const SIZE = 1_500_000;
    const a = { uploadId: 'uuid-a', bytes: fillBytes(SIZE, 1) };
    const b = { uploadId: 'uuid-b', bytes: fillBytes(SIZE, 2) };
    const c = { uploadId: 'uuid-c', bytes: fillBytes(SIZE, 3) };
    for (const o of [a, b, c]) {
      await priv.put(`entrada/${o.uploadId}/upload.opus`, o.bytes, { httpMetadata: { contentType: 'audio/ogg' } });
      o.sha = sha256(o.bytes);
    }
    // Solo publicamos `b`. Las otras 2 son "ruido".
    const songId = 'S00000000000000bb';
    const privInst = instrument(priv);
    const pubInst = instrument(pub);
    await matchAndMoveOrphanedUploads(
      { PRIVATE_BUCKET: privInst.wrapped, PUBLIC_BUCKET: pubInst.wrapped },
      { [b.sha]: songId },
      new Set([SIZE]),
    );
    const moved = await pub.get(`audio/${songId}.opus`);
    assert.ok(moved);
    assert.equal(sha256(new Uint8Array(await moved.arrayBuffer())), b.sha, 'debe asociar fichero correcto');
    // Hasheó a, b y c (los 3 del tamaño coincidente), pero solo movió b.
    assert.ok(privInst.counts.get <= 3, 'como mucho 3 GETs (los del tamaño coincidente)');
    assert.equal(pubInst.counts.put, 1, '1 PUT (solo el que matchea sha)');
  });

  test('EXPLÍCITO con sha mismatch: NO mueve nada (seguridad)', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    const bytes = fillBytes(500_000, 42);
    await priv.put('entrada/uuid-x/upload.opus', bytes, { httpMetadata: { contentType: 'audio/ogg' } });
    const songId = 'S00000000000000ff';
    const wrongSha = 'a'.repeat(64);  // intencionalmente distinto al real
    await moveExplicitUploads(
      { PRIVATE_BUCKET: priv, PUBLIC_BUCKET: pub },
      [{ songId, uploadId: 'uuid-x', expectedSha: wrongSha }],
    );
    const moved = await pub.get(`audio/${songId}.opus`);
    assert.equal(moved, null, 'NO debe asociar un fichero con sha distinto al declarado');
    // El privado debe quedar intacto (no limpiamos huérfanas con sha mismatch).
    const stillThere = await priv.get('entrada/uuid-x/upload.opus');
    assert.ok(stillThere, 'la huérfana queda en el privado hasta investigar');
  });

  test('EXPLÍCITO con upload_id inexistente: no revienta, pasa al siguiente', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    // Preparamos solo 1 huérfana real.
    const real = fillBytes(800_000, 7);
    await priv.put('entrada/uuid-real/upload.opus', real, { httpMetadata: { contentType: 'audio/ogg' } });
    const realSha = sha256(real);
    await moveExplicitUploads(
      { PRIVATE_BUCKET: priv, PUBLIC_BUCKET: pub },
      [
        { songId: 'Sfake', uploadId: 'uuid-noexiste', expectedSha: 'b'.repeat(64) },
        { songId: 'Sreal', uploadId: 'uuid-real', expectedSha: realSha },
      ],
    );
    // La real se movió; la fake se ignora sin romper el flujo.
    assert.ok(await pub.get('audio/Sreal.opus'));
    assert.equal(await pub.get('audio/Sfake.opus'), null);
  });

  test('EXPLÍCITO con r2_key: usa GET directo y evita LIST (eventually consistent)', async () => {
    // Simula el caso real de producción: PUT presigned recién hecho, list() aún no ve el objeto (eventually
    // consistent). El fix pasa r2_key explícito del cliente y usa get() directo (strongly consistent).
    const priv = fakeR2();
    const pub = fakeR2();
    const bytes = fillBytes(300_000, 11);
    const sha = sha256(bytes);
    await priv.put('entrada/uuid-live/live-verify.opus', bytes, { httpMetadata: { contentType: 'audio/ogg' } });

    const privInst = instrument(priv);
    const pubInst = instrument(pub);
    await moveExplicitUploads(
      { PRIVATE_BUCKET: privInst.wrapped, PUBLIC_BUCKET: pubInst.wrapped },
      [{ songId: 'Slive', uploadId: 'uuid-live', expectedSha: sha, r2Key: 'entrada/uuid-live/live-verify.opus' }],
    );
    const moved = await pub.get('audio/Slive.opus');
    assert.ok(moved, 'debe mover el audio al público');
    // CRÍTICO: con r2Key, NO hay list() previa al get. Antes del fix, el list() podía devolver vacío por
    // consistencia eventual, y el move fallaba silenciosamente (síntoma observado en live_verify.py 25-dic).
    // Hay solo 1 list de LIMPIEZA al final (después del put al público).
    assert.equal(privInst.counts.list, 1, '1 LIST (solo la de limpieza final)');
    assert.equal(privInst.counts.get, 1, '1 GET directo');
    assert.equal(pubInst.counts.put, 1, '1 PUT al público');
  });

  test('EXPLÍCITO no sobrescribe si el audio ya existe en el público (idempotente)', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    const bytes = fillBytes(600_000, 99);
    const sha = sha256(bytes);
    await priv.put('entrada/uuid-z/upload.opus', bytes, { httpMetadata: { contentType: 'audio/ogg' } });
    // El rescate manual ya dejó algo en el público (p. ej. versión reeditada).
    const existingPublic = fillBytes(600_000, 999);
    await pub.put('audio/Spre.opus', existingPublic, { httpMetadata: { contentType: 'audio/ogg' } });

    const pubInst = instrument(pub);
    await moveExplicitUploads(
      { PRIVATE_BUCKET: priv, PUBLIC_BUCKET: { ...pubInst.wrapped, head: pub.head.bind(pub), get: pub.get.bind(pub) } },
      [{ songId: 'Spre', uploadId: 'uuid-z', expectedSha: sha }],
    );
    // No sobrescribe: el bytes público sigue siendo el "existingPublic".
    const after = await pub.get('audio/Spre.opus');
    assert.equal(sha256(new Uint8Array(await after.arrayBuffer())), sha256(existingPublic));
  });
});
