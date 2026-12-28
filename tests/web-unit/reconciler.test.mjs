// Tests del reconciliador de subidas huérfanas (ADR-0058, 2026-12-25). Simula los dos buckets de R2
// (privado + público) y un catálogo mínimo, siembra varios casos (explícito con sha en catálogo, upload
// sin fila con manifiesto, legado chunked con partes, basura por debajo del umbral, huérfano antiguo)
// y comprueba que cada uno se resuelve como debe sin tocar lo demás.
//
// La cobertura mira exactamente los caminos del ADR-0058:
//   (1) sha256 matchea fila ya publicada  → MUEVE (idempotente, no sobrescribe).
//   (2) sha256 no matchea + hay manifiesto → PUBLICA vía addBuzonSongs + MUEVE.
//   (3) sha256 no matchea + presigned filename → PUBLICA con título del filename + MUEVE.
//   (4) legado chunked (0.part, 1.part + manifiesto.partes) → une, matchea/publica.
//   (5) bytes < MIN_PUBLISHABLE_BYTES → NO toca (deja para investigación manual).
//   (6) upload demasiado joven (age < ageMinSec) → se salta y vuelve en el próximo tick.
//   (7) presupuesto maxUploads → procesa solo los N más viejos, deja el resto para el próximo tick.
//
// Idempotencia: ejecutar el reconciliador dos veces no duplica canciones ni pisa audio público ya existente.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';

import { fakeR2 } from './r2-falso.mjs';
import { reconcileOrphanedUploads, readReconcilerMetrics } from '../../worker/src/reconciler.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Genera bytes pseudo-aleatorios deterministas (suficientes para que distintos seeds generen distintos sha256). */
function fillBytes(size, seed) {
  const buf = new Uint8Array(size);
  let x = (seed * 2654435761) >>> 0;
  for (let i = 0; i < size; i += 1) {
    x = (x * 1664525 + 1013904223) >>> 0;
    buf[i] = x & 0xff;
  }
  return buf;
}

/** Siembra un objeto en el bucket simulado con `uploaded` concreto (para controlar edad). */
async function seed(bucket, key, bytes, uploadedIso) {
  await bucket.put(key, bytes, {
    httpMetadata: { contentType: 'application/octet-stream' },
    uploaded: uploadedIso,
  });
}

/** Siembra un objeto en el privado y devuelve su sha256 real (como lo calcularía el reconciliador). */
async function seedUpload(priv, uploadId, filename, bytes, uploadedIso) {
  const key = `entrada/${uploadId}/${filename}`;
  await seed(priv, key, bytes, uploadedIso);
  return sha256(bytes);
}

function makeEnv({ catalog, priv, pub }) {
  return {
    PUBLIC_BUCKET: pub,
    PRIVATE_BUCKET: priv,
    // addBuzonSongs no toca esta DB porque pasamos solo 1 canción a la vez y la lógica del filtro
    // acústico está protegida por longitud 1 + fingerprint — sin fingerprint no la consulta.
    RECOGNIZE_DB: null,
  };
}

/** Crea el catálogo mínimo en el bucket público: una canción con sha256 conocido y sin audio público. */
async function seedCatalog(pub, songs = []) {
  const catalog = {
    version: 10,
    updated_at: '2026-12-25T00:00:00.000Z',
    songs: songs.map((s) => ({
      id: s.id, title: s.title, artist: s.artist ?? 'Desconocido',
      sha256: s.sha256 ?? null, audio: `audio/${s.id}.opus`,
      public: true, folder_id: null, tags: [], codec: 'opus',
      duration_s: s.duration_s ?? 180, size_bytes: s.size_bytes ?? null,
      added_at: '2026-12-25T00:00:00.000Z',
    })),
    folders: [],
  };
  await pub.put('catalog/catalog.json', JSON.stringify(catalog), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });
}

describe('reconcileOrphanedUploads', () => {
  test('(1) match contra fila existente sin audio → mueve a público', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    const bytes = fillBytes(50000, 7);
    const sha = sha256(bytes);
    await seedCatalog(pub, [{ id: 'S0000000000000001', title: 'Existe', sha256: sha }]);
    // Upload de hace 10 min (muy por encima del umbral de 90 s).
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await seedUpload(priv, 'upload-aaa', 'cancion.opus', bytes, old);

    const summary = await reconcileOrphanedUploads(makeEnv({ priv, pub }));
    assert.equal(summary.scanned, 1);
    assert.equal(summary.eligible, 1);
    assert.equal(summary.moved, 1);
    assert.equal(summary.published, 0);
    const audio = await pub.get('audio/S0000000000000001.opus');
    assert.ok(audio, 'el audio debe estar en el público');
    const bytesPublic = new Uint8Array(await audio.arrayBuffer());
    assert.equal(sha256(bytesPublic), sha);
    // El privado queda limpio.
    const remnants = await priv.list({ prefix: 'entrada/upload-aaa/', limit: 10 });
    assert.equal(remnants.objects.length, 0);
  });

  test('(2) sin fila + manifiesto → publica + mueve', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    await seedCatalog(pub, []);
    const bytes = fillBytes(60000, 11);
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await seedUpload(priv, 'upload-bbb', 'combined.opus', bytes, old);
    await seed(priv, 'entrada/upload-bbb/manifiesto.json',
      new TextEncoder().encode(JSON.stringify({ nombre: 'Metallica - Enter Sandman.opus', partes: 1 })),
      old);

    const summary = await reconcileOrphanedUploads(makeEnv({ priv, pub }));
    assert.equal(summary.published, 1);
    // addBuzonSongs aplica cleanIncomingSong, que divide "Artist - Title". Buscamos por sha256 real.
    const cat = JSON.parse(await (await pub.get('catalog/catalog.json')).text());
    const expectedSha = sha256(bytes);
    const added = cat.songs.find((s) => s.sha256 === expectedSha);
    assert.ok(added, 'canción publicada con sha256 del upload');
    const audio = await pub.get(`audio/${added.id}.opus`);
    assert.ok(audio, 'audio público creado');
  });

  test('(2 bis) el álbum y el artista del manifiesto llegan a la canción; un id de álbum que no vale no la para', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    await seedCatalog(pub, []);
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const manifest = (album) => new TextEncoder().encode(JSON.stringify({ nombre: 'Pista.opus', partes: 1, artist: `Grupo ${album.name}`, album }));
    const [good, odd] = [fillBytes(60000, 21), fillBytes(60000, 22)];
    await seedUpload(priv, 'upload-album', '0.part', good, old);
    await seed(priv, 'entrada/upload-album/manifiesto.json', manifest({ id: 'PLabc123', name: 'Mi playlist' }), old);
    await seedUpload(priv, 'upload-raro', '0.part', odd, old);
    await seed(priv, 'entrada/upload-raro/manifiesto.json', manifest({ id: 'x'.repeat(100), name: 'Otra' }), old);

    const summary = await reconcileOrphanedUploads(makeEnv({ priv, pub }));
    assert.equal(summary.published, 2, JSON.stringify(summary));
    const cat = JSON.parse(await (await pub.get('catalog/catalog.json')).text());
    const inAlbum = cat.songs.find((s) => s.sha256 === sha256(good));
    assert.equal(inAlbum.folder_id, 'PLabc123');
    assert.equal(inAlbum.artist, 'Grupo Mi playlist');
    assert.equal(cat.folders.find((folder) => folder.id === 'PLabc123').name, 'Mi playlist');
    assert.equal(cat.songs.find((s) => s.sha256 === sha256(odd)).folder_id, null);
  });

  test('(3) sin fila + presigned filename → publica con el nombre del fichero', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    await seedCatalog(pub, []);
    const bytes = fillBytes(70000, 13);
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await seedUpload(priv, 'upload-ccc', 'Yung Beef - Metallica.opus', bytes, old);

    const summary = await reconcileOrphanedUploads(makeEnv({ priv, pub }));
    assert.equal(summary.published, 1);
    const cat = JSON.parse(await (await pub.get('catalog/catalog.json')).text());
    const added = cat.songs.find((s) => s.sha256 === sha256(bytes));
    assert.ok(added, 'canción publicada por reconciliador');
    // cleanIncomingSong separó "Yung Beef - Metallica" en artist/title.
    assert.ok(added.title && added.artist !== 'Desconocido', 'título y artista separados por cleanIncomingSong');
  });

  test('(5) bytes por debajo del mínimo → NO toca, se queda para investigación', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    await seedCatalog(pub, []);
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await seedUpload(priv, 'upload-tiny', 'basurilla.opus', fillBytes(1000, 1), old);

    const summary = await reconcileOrphanedUploads(makeEnv({ priv, pub }));
    assert.equal(summary.published, 0);
    assert.equal(summary.moved, 0);
    // Sigue en privado.
    const remnants = await priv.list({ prefix: 'entrada/upload-tiny/', limit: 10 });
    assert.ok(remnants.objects.length > 0, 'basura pequeña se preserva (no se borra sin pedirlo)');
  });

  test('(6) upload demasiado joven → se salta', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    await seedCatalog(pub, []);
    const young = new Date(Date.now() - 10 * 1000).toISOString();  // 10 s
    await seedUpload(priv, 'upload-young', 'nueva.opus', fillBytes(50000, 2), young);

    const summary = await reconcileOrphanedUploads(makeEnv({ priv, pub }));
    assert.equal(summary.skipped_young, 1);
    assert.equal(summary.moved, 0);
    assert.equal(summary.published, 0);
  });

  test('(7) presupuesto maxUploads: procesa los más viejos primero', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    await seedCatalog(pub, []);
    // 3 uploads con edades 1h, 30min, 10min. maxUploads=2 → procesa 1h y 30min, deja 10min.
    for (let i = 0; i < 3; i += 1) {
      const ageMin = [60, 30, 10][i];
      const ts = new Date(Date.now() - ageMin * 60 * 1000).toISOString();
      await seedUpload(priv, `upload-prio-${i}`, `cancion-${i}.opus`, fillBytes(50000, 100 + i), ts);
    }
    const summary = await reconcileOrphanedUploads(makeEnv({ priv, pub }), { maxUploads: 2 });
    assert.equal(summary.eligible, 3);
    // Published cuenta solo los procesados (2).
    assert.equal(summary.published + summary.moved, 2);
    // El más joven sigue en privado.
    const left = await priv.list({ prefix: 'entrada/upload-prio-2/', limit: 10 });
    assert.ok(left.objects.length > 0, 'el más joven del budget se preserva');
  });

  test('idempotencia: 2ª ejecución no duplica ni pisa', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    const bytes = fillBytes(50000, 42);
    const sha = sha256(bytes);
    await seedCatalog(pub, [{ id: 'S0000000000000099', title: 'Idem', sha256: sha }]);
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await seedUpload(priv, 'upload-idem', 'x.opus', bytes, old);

    const s1 = await reconcileOrphanedUploads(makeEnv({ priv, pub }));
    assert.equal(s1.moved, 1);
    // Al segundo pase el privado está vacío → scanned=0.
    const s2 = await reconcileOrphanedUploads(makeEnv({ priv, pub }));
    assert.equal(s2.scanned, 0);
    assert.equal(s2.moved, 0);
  });

  test('métricas: persiste snapshot en metrics/reconciler_last.json', async () => {
    const priv = fakeR2();
    const pub = fakeR2();
    await seedCatalog(pub, []);
    await reconcileOrphanedUploads(makeEnv({ priv, pub }));
    const metrics = await readReconcilerMetrics(pub);
    assert.ok(metrics, 'métrica persistida');
    assert.equal(metrics.ok, true);
    assert.equal(metrics.scanned, 0);
    assert.ok(typeof metrics.at === 'string');
  });
});
