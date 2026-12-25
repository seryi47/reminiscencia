// Distribución de APKs de Android por R2 (25-dic-2026). Objetivo: la APK consulta "¿hay nueva versión
// para mi arch?" contra un endpoint del Worker (instantáneo, sin rate-limit de GitHub API) y descarga
// el APK directamente desde el bucket público (CDN de Cloudflare, ~3× más rápido que GitHub Releases).
//
// Layout en el bucket PUBLIC_BUCKET:
//   releases/android/<version>/<target>.apk       — binario firmado inmutable (universal/arm64-v8a/…)
//   releases/android/latest-<target>.json         — manifest arch-específico (lo actualiza android.yml)
//
// Cada matrix-job del workflow sube su APK + su latest-<target>.json inmediatamente al terminar: la APK
// del usuario con arm64-v8a ve la actualización en cuanto ese job completa, sin esperar al resto de
// arquitecturas. Progressive publish por arch, sin race conditions (cada arch escribe su propio fichero).

// 2026-12-25: aceptamos tanto `/releases/android/...` como `/api/releases/android/...`. El primero intenta la
// ruta "limpia" pero Cloudflare Workers Assets `run_worker_first=["/releases/*"]` NO captura rutas multinivel
// como `/releases/android/<v>/<target>.apk`, así que el asset handler las intercepta antes del Worker. Fallback:
// publicar bajo `/api/releases/...` que SÍ cuadra con el patrón `/api/*` ya existente. Dejamos ambos regex por
// retrocompatibilidad; el manifest nuevo publica la ruta /api/... para que la 1.4.81 pueda descargarla.
const APK_PATH = /^\/(?:api\/)?releases\/android\/(\d+\.\d+\.\d+)\/(universal|arm64-v8a|armeabi-v7a|x86_64)\.apk$/;
const MANIFEST_PATH = /^\/api\/releases\/android\/latest-(universal|arm64-v8a|armeabi-v7a|x86_64)$/;
const CONSOLIDATED_PATH = '/api/releases/android/latest';

const APK_TARGETS = ['universal', 'arm64-v8a', 'armeabi-v7a', 'x86_64'];

/** Un APK concreto es inmutable (nunca re-firmamos sobre el mismo nombre): caché agresiva. */
const APK_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/** El manifest puede moverse a una versión nueva en cualquier momento: no cacheamos. */
const MANIFEST_CACHE_CONTROL = 'no-store';

const APK_CONTENT_TYPE = 'application/vnd.android.package-archive';

/** Clave del bucket si la ruta es una APK válida, o null. */
export function apkKeyOf(pathname) {
  const match = APK_PATH.exec(pathname);
  return match ? `releases/android/${match[1]}/${match[2]}.apk` : null;
}

/** Target (arch/universal) si la ruta es un manifest arch-específico, o null. */
export function manifestTargetOf(pathname) {
  const match = MANIFEST_PATH.exec(pathname);
  return match ? match[1] : null;
}

/** ¿Es la ruta del endpoint consolidado (todas las arquitecturas)? */
export function isConsolidatedManifest(pathname) {
  return pathname === CONSOLIDATED_PATH;
}

const notFound = (text) => new Response(text, {
  status: 404,
  headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
});

/** HEAD/GET /releases/android/<version>/<target>.apk → stream del bucket público. */
export async function handleApkDownload(request, env, pathname) {
  const key = apkKeyOf(pathname);
  if (!key) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Método no permitido.', { status: 405, headers: { 'Allow': 'GET, HEAD' } });
  }
  const bucket = env?.PUBLIC_BUCKET;
  if (!bucket) return notFound('Bucket no disponible.');
  const object = request.method === 'HEAD'
    ? await bucket.head(key)
    : await bucket.get(key);
  if (!object) return notFound('APK no encontrada.');
  const headers = {
    'Content-Type': APK_CONTENT_TYPE,
    'Cache-Control': APK_CACHE_CONTROL,
    'ETag': object.httpEtag,
    'Content-Length': String(object.size),
  };
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  return new Response(object.body, { status: 200, headers });
}

/** GET /api/releases/android/latest-<target> → `{version, url, sha256, published_at}`. */
export async function handleManifestByTarget(request, env, pathname) {
  const target = manifestTargetOf(pathname);
  if (!target) return null;
  if (request.method !== 'GET') {
    return new Response('Método no permitido.', { status: 405, headers: { 'Allow': 'GET' } });
  }
  const body = await readManifest(env, target);
  if (!body) return notFound(`Sin manifest para ${target}.`);
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': MANIFEST_CACHE_CONTROL,
    },
  });
}

/** GET /api/releases/android/latest → consolida los 4 manifests arch en uno solo. */
export async function handleConsolidatedManifest(request, env) {
  if (request.method !== 'GET') {
    return new Response('Método no permitido.', { status: 405, headers: { 'Allow': 'GET' } });
  }
  const assets = [];
  let latestVersion = '';
  let latestPublishedAt = '';
  for (const target of APK_TARGETS) {
    const raw = await readManifest(env, target);
    if (!raw) continue;
    let parsed;
    try { parsed = JSON.parse(raw); } catch (_) { continue; }
    const { version, url, sha256, published_at } = parsed || {};
    if (typeof version !== 'string' || typeof url !== 'string') continue;
    assets.push({ arch: target, version, url, sha256: sha256 ?? '', published_at: published_at ?? '' });
    // La versión "global" del endpoint es la MÁS NUEVA que tengamos publicada en cualquier arch (progressive publish).
    if (compareVersions(version, latestVersion) > 0) latestVersion = version;
    if ((published_at ?? '') > latestPublishedAt) latestPublishedAt = published_at ?? '';
  }
  if (assets.length === 0) return notFound('Sin releases.');
  const body = JSON.stringify({ version: latestVersion, published_at: latestPublishedAt, assets });
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': MANIFEST_CACHE_CONTROL,
    },
  });
}

async function readManifest(env, target) {
  const bucket = env?.PUBLIC_BUCKET;
  if (!bucket) return null;
  const key = `releases/android/latest-${target}.json`;
  const object = await bucket.get(key);
  if (!object) return null;
  return object.text();
}

/** Compara dos strings "X.Y.Z"; devuelve >0 si a es mayor, <0 si b, 0 si iguales. */
function compareVersions(a, b) {
  if (!a) return b ? -1 : 0;
  if (!b) return 1;
  const partsA = a.split('.').map((n) => parseInt(n, 10) || 0);
  const partsB = b.split('.').map((n) => parseInt(n, 10) || 0);
  const max = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < max; i += 1) {
    const diff = (partsA[i] ?? 0) - (partsB[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// Exports para tests unitarios.
export const _testing = { compareVersions, APK_TARGETS };
