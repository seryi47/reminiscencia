// Sobres (ADR-0062): un mensaje para una sola persona dentro de la app, que se abre con una respuesta que solo sabe ella.
//
// El repositorio y el catálogo son públicos, así que aquí no hay nada de ningún mensaje: todo está en el bucket privado, y el
// texto y la foto solo salen con la respuesta correcta.
//   sobres/indice.json   [{ id, to, from, prompt, hint, answers, models, link }]
//   sobres/<id>.json     { text, photo, song, list: { name, description, songs } }
//
//   GET    /api/sobre         ¿Hay un sobre para mí? Por el modelo del teléfono (X-Modelo, la app) o por el enlace que se ha
//                             mandado (?enlace=, la web). Devuelve lo que se lee por fuera: { id, to, from, prompt, hint }.
//                             El modelo lo puede decir cualquiera: con MAX_MISSES respuestas malas, ya solo vale el enlace.
//   POST   /api/sobre/abrir   { id, enlace, respuesta } → el contenido, o 403 si la respuesta no es.
//   PUT    /api/sobre         Guarda un sobre (X-Auth). DELETE /api/sobre?id=… lo quita (X-Auth).

import { isAuthorized } from './auth.js';

const INDEX_KEY = 'sobres/indice.json';
const contentKey = (id) => `sobres/${id}.json`;
const LETTER_ID = /^[a-z0-9-]{1,40}$/;
const SONG_ID = /^[SL][0-9a-f]{16}$/;
const PHOTO = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;
const MAX_BYTES = 1_500_000;
const MAX_MISSES = 30;

const json = (status, data) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});
const isText = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max;
const isTextList = (value, max) => Array.isArray(value) && value.length <= 20 && value.every((item) => isText(item, max));

/** «¡¡Mamáaaa!!» y «mama» son la misma respuesta: sin tildes, mayúsculas, signos ni letras repetidas. */
export function sameAnswer(given, accepted) {
  const plain = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').replace(/(.)\1+/gu, '$1');
  return plain(given) !== '' && accepted.some((answer) => plain(answer) === plain(given));
}

export const isLetterRoute = (path) => path === '/api/sobre' || path === '/api/sobre/abrir';

const readJson = async (bucket, key, fallback) => (await bucket.get(key))?.json() ?? fallback;
const writeJson = (bucket, key, data) => bucket.put(key, JSON.stringify(data), { httpMetadata: { contentType: 'application/json' } });

/** ¿Es para quien pregunta? El modelo vale por el principio: una letra final distinta es el mismo teléfono de otro país. */
const isFor = (letter, { model, link }) => (link !== '' && letter.link === link)
  || (model !== '' && (letter.misses ?? 0) < MAX_MISSES && (letter.models ?? []).some((prefix) => model.startsWith(prefix)));

function problemWith(letter) {
  if (!LETTER_ID.test(letter?.id ?? '')) return 'id';
  if (!isText(letter.to, 80) || !isText(letter.from ?? ' .', 80)) return 'to o from';
  if (!isText(letter.prompt, 200) || !isTextList(letter.answers, 100) || letter.answers.length === 0) return 'prompt o answers';
  if (!isText(letter.text, 8000)) return 'text';
  if (!isTextList(letter.models ?? [], 40) || !(letter.link === undefined || /^[\w-]{16,64}$/.test(letter.link))) return 'models o link';
  if (letter.photo != null && !PHOTO.test(letter.photo)) return 'photo';
  if (letter.song != null && !SONG_ID.test(letter.song)) return 'song';
  const songs = letter.list?.songs;
  if (letter.list != null && !(isText(letter.list.name, 60) && Array.isArray(songs) && songs.length > 0 && songs.length <= 100 && songs.every((id) => SONG_ID.test(id)))) return 'list';
  return null;
}

export async function handleLetterRoute(path, request, env) {
  const bucket = env.PRIVATE_BUCKET;
  if (!bucket) return json(500, { ok: false, error: 'Falta el bucket privado.' });
  const url = new URL(request.url);

  if (path === '/api/sobre/abrir') {
    if (request.method !== 'POST') return json(405, { ok: false, error: 'Solo se admite POST.' });
    const body = await request.json().catch(() => null);
    const who = { model: request.headers.get('x-modelo') ?? '', link: String(body?.enlace ?? '') };
    const index = await readJson(bucket, INDEX_KEY, []);
    const letter = index.find((item) => item.id === body?.id && isFor(item, who));
    if (!letter) return json(404, { ok: false, error: 'Este sobre ya no está.' });
    if (!sameAnswer(body.respuesta, letter.answers)) {
      if (letter.link !== who.link) {
        letter.misses = (letter.misses ?? 0) + 1;
        await writeJson(bucket, INDEX_KEY, index);
      }
      return json(403, { ok: false, error: letter.hint || 'Esa no es. Prueba otra vez.' });
    }
    const content = await readJson(bucket, contentKey(letter.id), null);
    if (!content) return json(404, { ok: false, error: 'Este sobre ya no está.' });
    return json(200, { ok: true, carta: { id: letter.id, to: letter.to, from: letter.from ?? '', ...content } });
  }

  if (request.method === 'GET') {
    const who = { model: request.headers.get('x-modelo') ?? '', link: url.searchParams.get('enlace') ?? '' };
    const letter = (await readJson(bucket, INDEX_KEY, [])).find((item) => isFor(item, who));
    return json(200, { ok: true, sobre: letter ? { id: letter.id, to: letter.to, from: letter.from ?? '', prompt: letter.prompt, hint: letter.hint ?? '' } : null });
  }

  if (request.method !== 'PUT' && request.method !== 'DELETE') return json(405, { ok: false, error: 'Método no admitido.' });
  if (!isAuthorized(request, env)) return json(401, { ok: false, error: 'Falta o no coincide X-Auth.' });
  const index = await readJson(bucket, INDEX_KEY, []);
  if (request.method === 'DELETE') {
    const id = url.searchParams.get('id') ?? '';
    if (!index.some((item) => item.id === id)) return json(404, { ok: false, error: 'Ese sobre no existe.' });
    await writeJson(bucket, INDEX_KEY, index.filter((item) => item.id !== id));
    await bucket.delete(contentKey(id));
    return json(200, { ok: true });
  }
  const raw = await request.text();
  let letter = null;
  try { letter = raw.length <= MAX_BYTES ? JSON.parse(raw) : null; } catch { /* no es JSON */ }
  const problem = letter ? problemWith(letter) : 'el JSON (1,5 MB como mucho)';
  if (problem) return json(400, { ok: false, error: `Falta o no vale: ${problem}.` });
  const { id, to, from = '', prompt, hint = '', answers, models = [], link, text, photo = null, song = null, list = null } = letter;
  // El contenido, antes que el índice: nunca se anuncia un sobre vacío.
  await writeJson(bucket, contentKey(id), { text, photo, song, list });
  await writeJson(bucket, INDEX_KEY, [{ id, to, from, prompt, hint, answers, models, link }, ...index.filter((item) => item.id !== id)]);
  return json(200, { ok: true, id });
}
