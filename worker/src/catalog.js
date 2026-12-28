// Catálogo + versión del catálogo en R2 (ADR-0052). El Worker es el único escritor.
//
//   catalog/catalog.json  → { version:int, folders:[], songs:[], updated_at:iso }  (fuente de verdad)
//   catalog/VERSION.txt   → texto ASCII con la versión (cache rápido, se escribe tras catalog.json)
//
// Lecturas públicas (GET /api/catalogo/latest) sirven este JSON con Cache-Control: no-store y ETag W/"v<version>".

export const CATALOG_KEY = 'catalog/catalog.json';
export const VERSION_KEY = 'catalog/VERSION.txt';

/** Lee el catálogo actual de R2. Devuelve null si no existe (estado "aún no migrado"). */
export async function readCatalog(bucket) {
  if (!bucket) return null;
  const object = await bucket.get(CATALOG_KEY);
  if (!object) return null;
  const text = await object.text();
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.version !== 'number') return null;
    if (!Array.isArray(parsed.folders)) parsed.folders = [];
    if (!Array.isArray(parsed.songs)) parsed.songs = [];
    return parsed;
  } catch {
    return null;
  }
}

/** Una canción es pública mientras no se oculte a propósito; sin el campo (las antiguas), también lo es. */
export const isPublic = (song) => song?.public !== false;

/** Lo que ven la web y la app: el catálogo sin las canciones ocultas (ADR-0061). Los clientes no miran `public`. Entero solo
 *  sale en las copias de seguridad (`/api/catalogo/snapshot/…`). */
export const visibleCatalog = (catalog) => ({ ...catalog, songs: catalog.songs.filter(isPublic) });

/** La canción a la vista de la que [id] es copia oculta; null si no lo es (ADR-0061). */
export async function keptSong(bucket, id) {
  const songs = (await readCatalog(bucket))?.songs ?? [];
  const copy = songs.find((song) => song.id === id && !isPublic(song));
  return (copy?.duplicate_of && songs.find((song) => song.id === copy.duplicate_of && isPublic(song))) || null;
}

/** Escribe el catálogo (versión incluida ya en el objeto). Actualiza también VERSION.txt. */
export async function writeCatalog(bucket, catalog) {
  const body = JSON.stringify(catalog);
  await bucket.put(CATALOG_KEY, body, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
  await bucket.put(VERSION_KEY, String(catalog.version), { httpMetadata: { contentType: 'text/plain; charset=utf-8' } });
}

/** Inicializa un catálogo vacío (solo útil en pruebas y en la migración). */
export function emptyCatalog() {
  return { version: 0, folders: [], songs: [], updated_at: new Date(0).toISOString() };
}

/** Lectura barata de la versión actual: GET a catalog/VERSION.txt (6 bytes). Devuelve null si no existe,
 * un entero si parsea bien. Lo usa el long-poll de /api/catalogo/wait para no leer todo el catálogo cada
 * segundo (ADR-0052, tiempo real sin coste). */
export async function readVersion(bucket) {
  if (!bucket) return null;
  const object = await bucket.get(VERSION_KEY);
  if (!object) return null;
  const text = (await object.text()).trim();
  const n = Number.parseInt(text, 10);
  return Number.isFinite(n) ? n : null;
}
