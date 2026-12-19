#!/usr/bin/env node
// Regenera frontend/web/data/{songs,folders,catalog}.json desde `/api/catalogo/latest` del Worker.
//
// Historia: desde ADR-0052 la fuente de verdad del catálogo es el bucket R2 (el Worker lo sirve en
// `/api/catalogo/latest`). Los ficheros estáticos de `frontend/web/data/` son LEGACY del pipeline antiguo
// `biblioteca.yml` (retirado). Pero la APK y la web los siguen usando como FALLBACK si el Worker cae (503,
// red mala, primera carga sin conexión), y el service worker los precachea en el shell. Sin refrescarlos,
// un usuario que arranca la APK con el Worker caído ve un catálogo congelado meses atrás.
//
// Este script baja `/api/catalogo/latest` y regenera los 3 ficheros con el MISMO formato que sirve el Worker,
// preservando los campos extra de `data/folders.json` (p. ej. `artist`) que el R2 no almacena. Idempotente.
//
// Ejecutar:
//   node scripts/sync_data_from_r2.mjs
//
// En CI lo llama `.github/workflows/sync-data.yml` cada 6h y abre PR si hay cambios.
import { readFile, writeFile } from "node:fs/promises";

const WORKER_URL = process.env.WORKER_URL ?? "https://reminiscencia.cometia.es/api/catalogo/latest";
const DATA_DIR = new URL("../frontend/web/data/", import.meta.url);

async function main() {
  const response = await fetch(WORKER_URL, { headers: { "Accept": "application/json" } });
  if (!response.ok) throw new Error(`${WORKER_URL} → HTTP ${response.status}`);
  const r2 = await response.json();
  const allSongs = r2.songs ?? [];
  const folders = r2.folders ?? [];
  if (!Array.isArray(allSongs) || !Array.isArray(folders)) {
    throw new Error("Respuesta inválida: falta 'songs' o 'folders'.");
  }
  // Filtra canciones con `audio` vacío/null: son entradas huérfanas en R2 (metadata sin fichero), que el
  // `normalizeSong` del frontend (catalog.js) descartaría de todos modos — y si las dejamos, el fallback
  // ofrecería al usuario canciones que no suenan. Dejarlas en el R2 (fuente de verdad) por si se rescatan.
  const songs = allSongs.filter((s) => typeof s?.audio === "string" && s.audio !== "");
  const dropped = allSongs.length - songs.length;

  // Preserva campos extra de folders.json (p. ej. 'artist'), que el R2 no almacena pero el frontend muestra.
  let oldFolders = [];
  try {
    oldFolders = JSON.parse(await readFile(new URL("folders.json", DATA_DIR), "utf8"));
  } catch { /* primera ejecución */ }
  const oldFolderById = new Map(oldFolders.map((f) => [f.id, f]));
  const mergedFolders = folders.map((f) => {
    const old = oldFolderById.get(f.id);
    if (old && old.artist && f.artist === undefined) return { ...f, artist: old.artist };
    return f;
  });

  // Formato compactado (sin espacios) para encoger lo que se cachea.
  const compact = (obj) => JSON.stringify(obj);
  await writeFile(new URL("songs.json", DATA_DIR), compact(songs));
  await writeFile(new URL("folders.json", DATA_DIR), compact(mergedFolders));
  await writeFile(new URL("catalog.json", DATA_DIR), compact({ songs, folders: mergedFolders }));

  console.log(
    `sincronizado: ${songs.length} canciones (filtradas ${dropped} sin audio), ` +
    `${mergedFolders.length} folders (v=${r2.version ?? "?"}, ${new Date(r2.updated_at ?? Date.now()).toISOString()})`,
  );
}

main().catch((err) => {
  console.error(err.stack ?? err.message ?? err);
  process.exit(1);
});
