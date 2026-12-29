// Un sobre con una carta para una sola persona (ADR-0062). Se llega por el enlace que se le manda, #/sobre/<enlace>, se abre con
// una respuesta que solo sabe ella y termina en una lista de canciones hecha para ella, que se guarda solo en su navegador.
// Nada de la carta está aquí: el servidor la da cuando la respuesta es buena (worker/src/letters.js).

import { api } from '../api-config.js';
import { el, iconButton, toast, uid } from '../ui/dom.js';
import { icon } from '../ui/icons.js';

const OPENING_MS = 1500; // lo que tarda el sobre en abrirse (css/app.css)

/** Párrafos de la carta: una línea en blanco los separa. */
export const paragraphsOf = (text) => String(text ?? '').split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);

async function ask(path, init) {
  const response = await api.fetch(path, init);
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

function envelope() {
  return el('div', { class: 'envelope', 'aria-hidden': 'true' },
    el('div', { class: 'envelope-back' }), el('div', { class: 'envelope-sheet' }), el('div', { class: 'envelope-front' }), el('div', { class: 'envelope-flap' }),
    el('div', { class: 'envelope-seal' }, icon('heart-filled', { size: 24 })));
}

/** Abre el sobre del enlace. Resuelve al cerrarlo (o enseguida, si ese sobre ya no está). */
export async function openLetter(ctx, link) {
  const { data } = await ask(`/api/sobre?enlace=${encodeURIComponent(link)}`).catch(() => ({ data: null }));
  const sealed = data?.sobre;
  if (!sealed) {
    toast(data ? 'Este sobre ya no está.' : 'No se ha podido abrir el sobre. Comprueba la conexión y vuelve a entrar en el enlace.');
    return;
  }

  const titleId = uid('sobre');
  const inputId = uid('respuesta');
  const errorId = uid('error');
  const title = el('h2', { id: titleId, class: 'letter-to' }, sealed.to);
  const input = el('input', { id: inputId, class: 'letter-input', type: 'text', maxlength: 100, autocomplete: 'off', autocapitalize: 'none', enterkeyhint: 'go', 'data-testid': 'letter-answer' });
  const error = el('p', { id: errorId, class: 'letter-error', role: 'alert', 'data-testid': 'letter-error' });
  const submit = el('button', { type: 'submit', class: 'button button-primary', 'data-testid': 'letter-open' }, 'Abrir');
  const form = el('form', { class: 'letter-ask', novalidate: true }, el('label', { class: 'letter-prompt', for: inputId }, sealed.prompt), input, error, submit);
  const stage = el('div', { class: 'letter-stage' }, envelope(), title, sealed.from ? el('p', { class: 'letter-from' }, sealed.from) : null, form);
  const dialog = el('dialog', { class: 'dialog dialog-letter', 'aria-labelledby': titleId, 'data-testid': 'letter' },
    iconButton('close', 'Cerrar', { class: 'letter-close', 'data-testid': 'letter-close', on: { click: () => dialog.close() } }), stage);

  const closed = new Promise((resolve) => {
    dialog.addEventListener('close', () => { dialog.remove(); resolve(); });
  });

  let busy = false;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    // En el toque: Safari no deja empezar la música después de esperar al servidor.
    const unprime = ctx.primeAudio();
    const { status, data: answer } = await ask('/api/sobre/abrir', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sealed.id, enlace: link, respuesta: input.value }),
    }).catch(() => ({ status: 0, data: null }));
    busy = false;
    if (status !== 200) {
      unprime();
      error.textContent = status === 0 ? 'No hay conexión. Prueba otra vez.' : answer?.error ?? 'Ahora no se puede abrir. Prueba en un momento.';
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', errorId);
      stage.classList.remove('letter-wrong');
      void stage.offsetWidth; // para que vuelva a temblar
      stage.classList.add('letter-wrong');
      input.select();
      return;
    }
    if (!(await ctx.playSong(answer.carta.song))) unprime();
    form.remove();
    stage.classList.add('letter-opening');
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    setTimeout(() => showLetter(answer.carta), calm ? 0 : OPENING_MS);
  });

  const showLetter = (letter) => {
    if (!dialog.isConnected) return;
    const heading = el('h2', { id: titleId, class: 'letter-heading', tabindex: '-1' }, letter.to);
    const listen = letter.list && el('button', {
      type: 'button', class: 'button button-primary letter-list', 'data-testid': 'letter-list',
      on: { click: async () => { if (await ctx.openGiftList({ ...letter.list, cover: letter.photo })) dialog.close(); } },
    }, icon('play', { size: 20 }), 'Escuchar tu disco');
    const parts = [
      letter.photo ? el('figure', { class: 'letter-photo' }, el('img', { src: letter.photo, alt: '' })) : null,
      heading,
      ...paragraphsOf(letter.text).map((text) => el('p', {}, text)),
      listen,
    ].filter(Boolean);
    parts.forEach((part, i) => part.style.setProperty('--i', String(i)));
    stage.replaceWith(el('article', { class: 'letter-paper', 'data-testid': 'letter-paper' }, parts));
    dialog.scrollTop = 0;
    heading.focus({ preventScroll: true });
  };

  document.body.append(dialog);
  dialog.showModal();
  input.focus();
  await closed;
}
