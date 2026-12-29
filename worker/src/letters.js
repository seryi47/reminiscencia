// Cartas (ADR-0062): un mensaje dentro de la app, para una sola persona o, si se pide, para todos los que la tienen.
//
// El repositorio y el catálogo son públicos, así que aquí no hay nada de ninguna carta: todo está en el bucket privado.
//   sobres/indice.json   [{ id, to, from, models, everyoneUntil, link, openedAt, openings }]
//   sobres/<id>.json     { text, photo, list: { name, description, songs } }
//
//   GET    /api/sobre         ¿Hay una carta para este teléfono? Por su modelo (X-Modelo). Devuelve solo el sobre: { id, to, from }.
//                             Con X-Auth, el índice: así se sabe si ya la ha abierto.
//   POST   /api/sobre/abrir   Lo de dentro. { enlace }: la del enlace secreto que se ha mandado (la web). { id } y X-Modelo: la app.
//   PUT    /api/sobre         Guarda una carta (X-Auth). DELETE /api/sobre?id=… la quita (X-Auth).
//
// El enlace no lo puede adivinar nadie, pero el modelo lo puede decir cualquiera: por el modelo, la carta se abre una vez. Queda una
// hora más (REOPEN_MS) por si se corta la conexión a mitad; después, ese teléfono ya tiene la suya guardada.
//
// Con everyoneUntil (una fecha, a un mes como mucho), hasta ese día es para todos los teléfonos con la app: cada uno abre la suya, sin
// gastarla para los demás.
//
// openings es para que quien la escribe sepa si se ha leído: [{ at, by }], la hora y si fue en el teléfono de esa persona ('recipient'),
// en otro ('other') o con el enlace ('link'). El modelo no se guarda. Las primeras, del 2026-12-29, son solo la hora.

import { isAuthorized } from './auth.js';

const INDEX_KEY = 'sobres/indice.json';
const contentKey = (id) => `sobres/${id}.json`;
const LETTER_ID = /^[a-z0-9-]{1,40}$/;
const SONG_ID = /^[SL][0-9a-f]{16}$/;
const PHOTO = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;
const MAX_BYTES = 1_500_000;
const REOPEN_MS = 60 * 60 * 1000;
const EVERYONE_MAX_MS = 31 * 24 * 60 * 60 * 1000;
const OPENINGS_KEPT = 100;

const json = (status, data) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});
const isText = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max;

export const isLetterRoute = (path) => path === '/api/sobre' || path === '/api/sobre/abrir';

const readJson = async (bucket, key, fallback) => (await bucket.get(key))?.json() ?? fallback;
const writeJson = (bucket, key, data) => bucket.put(key, JSON.stringify(data), { httpMetadata: { contentType: 'application/json' } });

/** ¿Es el de esa persona? El modelo vale por el principio: una letra final distinta es el mismo teléfono de otro país. */
const isRecipient = (letter, model) => letter.models.some((prefix) => model.startsWith(prefix));
/** ¿Le toca la carta a ese teléfono? */
const isForPhone = (letter, model, now) => model !== '' && (Date.parse(letter.everyoneUntil) > now
  || (isRecipient(letter, model) && (!letter.openedAt || now - Date.parse(letter.openedAt) < REOPEN_MS)));

function problemWith(letter, now) {
  if (!LETTER_ID.test(letter?.id ?? '')) return 'id';
  if (!isText(letter.to, 80) || !isText(letter.from ?? ' .', 80)) return 'to o from';
  if (!isText(letter.text, 8000)) return 'text';
  const models = letter.models ?? [];
  // Con menos de tres letras valdría para casi cualquier teléfono.
  if (!Array.isArray(models) || models.length > 20 || !models.every((model) => isText(model, 40) && model.length >= 3)) return 'models';
  // Con fecha y corta: una carta para todos no se puede quedar puesta por olvido.
  const { everyoneUntil } = letter;
  if (everyoneUntil !== undefined && !(isText(everyoneUntil, 40) && Date.parse(everyoneUntil) - now <= EVERYONE_MAX_MS)) return 'everyoneUntil';
  if (letter.link !== undefined && !/^[\w-]{16,64}$/.test(letter.link)) return 'link';
  if (letter.photo != null && !PHOTO.test(letter.photo)) return 'photo';
  const songs = letter.list?.songs;
  if (letter.list != null && !(isText(letter.list.name, 60) && Array.isArray(songs) && songs.length > 0 && songs.length <= 100 && songs.every((id) => SONG_ID.test(id)))) return 'list';
  return null;
}

export async function handleLetterRoute(path, request, env, now = Date.now()) {
  const bucket = env.PRIVATE_BUCKET;
  if (!bucket) return json(500, { ok: false, error: 'Falta el bucket privado.' });
  const url = new URL(request.url);
  const model = request.headers.get('x-modelo') ?? '';

  if (path === '/api/sobre/abrir') {
    if (request.method !== 'POST') return json(405, { ok: false, error: 'Solo se admite POST.' });
    const asked = await request.json().catch(() => null) ?? {};
    const index = await readJson(bucket, INDEX_KEY, []);
    const byLink = typeof asked.enlace === 'string' && asked.enlace !== '';
    const letter = index.find((item) => (byLink ? item.link === asked.enlace : item.id === asked.id && isForPhone(item, model, now)));
    const content = letter && await readJson(bucket, contentKey(letter.id), null);
    if (!content) return json(404, { ok: false, error: 'Esta carta ya no está.' });
    const at = new Date(now).toISOString();
    if (!byLink) letter.openedAt ??= at;
    const by = byLink ? 'link' : isRecipient(letter, model) ? 'recipient' : 'other';
    letter.openings = [...letter.openings ?? [], { at, by }].slice(-OPENINGS_KEPT);
    await writeJson(bucket, INDEX_KEY, index);
    return json(200, { ok: true, carta: { id: letter.id, to: letter.to, from: letter.from, ...content } });
  }

  if (request.method === 'GET') {
    const index = await readJson(bucket, INDEX_KEY, []);
    if (request.headers.has('x-auth')) return isAuthorized(request, env) ? json(200, { ok: true, sobres: index }) : json(401, { ok: false, error: 'No coincide X-Auth.' });
    const letter = index.find((item) => isForPhone(item, model, now));
    return json(200, { ok: true, sobre: letter ? { id: letter.id, to: letter.to, from: letter.from } : null });
  }

  if (request.method !== 'PUT' && request.method !== 'DELETE') return json(405, { ok: false, error: 'Método no admitido.' });
  if (!isAuthorized(request, env)) return json(401, { ok: false, error: 'Falta o no coincide X-Auth.' });
  const index = await readJson(bucket, INDEX_KEY, []);
  if (request.method === 'DELETE') {
    const id = url.searchParams.get('id') ?? '';
    if (!index.some((item) => item.id === id)) return json(404, { ok: false, error: 'Esa carta no existe.' });
    await writeJson(bucket, INDEX_KEY, index.filter((item) => item.id !== id));
    await bucket.delete(contentKey(id));
    return json(200, { ok: true });
  }
  const raw = await request.text();
  let letter = null;
  try { letter = raw.length <= MAX_BYTES ? JSON.parse(raw) : null; } catch { /* no es JSON */ }
  const problem = letter ? problemWith(letter, now) : 'el JSON (1,5 MB como mucho)';
  if (problem) return json(400, { ok: false, error: `Falta o no vale: ${problem}.` });
  const { id, to, from = '', models = [], everyoneUntil, link, text, photo = null, list = null } = letter;
  // El contenido, antes que el índice: nunca se anuncia un sobre vacío.
  await writeJson(bucket, contentKey(id), { text, photo, list });
  await writeJson(bucket, INDEX_KEY, [{ id, to, from, models, everyoneUntil, link }, ...index.filter((item) => item.id !== id)]);
  return json(200, { ok: true, id });
}
