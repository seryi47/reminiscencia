// Una carta para una sola persona (ADR-0062), como las de Animal Crossing: hay correo en el buzón, se toca, el sobre sale volando, se
// abre y la carta aparece en su papel. Puede traer un regalo, una lista de canciones que se guarda solo en su navegador. Se llega por el
// enlace que se le manda, #/sobre/<enlace>. De la carta no hay nada aquí: la da el servidor (worker/src/letters.js). Los dibujos y el
// sonido, propios, están en carta/ y los usa también la app.

import { api } from '../api-config.js';
import { el, iconButton, toast, uid } from '../ui/dom.js';
import { icon } from '../ui/icons.js';

const OPENING_MS = 2100; // de tocar el buzón a la carta abierta (css/app.css, .letter-opening)
const UNWRAPPING_MS = 450; // lo que tarda en abrirse el regalo (.letter-gift-open)

/** Párrafos de la carta: una línea en blanco los separa. */
export const paragraphsOf = (text) => String(text ?? '').split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Texto que se escribe letra a letra. Un lector de pantalla lo lee entero. */
function typed(text) {
  const letters = [...text].map((char, i) => {
    const span = el('span', {}, char);
    span.style.setProperty('--i', String(i));
    return span;
  });
  return [el('span', { class: 'sr-only' }, text), el('span', { class: 'letter-typed', 'aria-hidden': 'true' }, letters)];
}

const envelope = (extra) => el('div', { class: `envelope ${extra}`, 'aria-hidden': 'true' },
  el('div', { class: 'envelope-back' }), el('div', { class: 'envelope-sheet' }), el('div', { class: 'envelope-front' }), el('div', { class: 'envelope-flap' }),
  el('div', { class: 'envelope-seal' }, icon('heart-filled', { size: 24 })));

/** Abre la carta del enlace. Resuelve al cerrarla (o enseguida, si esa carta ya no está). */
export async function openLetter(ctx, link) {
  const letter = await api.fetch('/api/sobre/abrir', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enlace: link }),
  }).then((response) => response.json()).then((data) => (data?.ok ? data.carta : null), () => undefined);
  if (!letter) {
    toast(letter === null ? 'Esta carta ya no está.' : 'No se ha podido traer la carta. Comprueba la conexión y vuelve a entrar en el enlace.');
    return;
  }

  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const sound = new Audio('carta/carta.mp3');
  const titleId = uid('carta');
  const mailbox = el('button', { type: 'button', class: 'letter-mailbox', 'aria-label': 'Abrir la carta', 'data-testid': 'letter-open' },
    el('img', { src: 'carta/buzon.svg', alt: '' }), el('span', { class: 'letter-peek' }, envelope('')));
  const stage = el('div', { class: 'letter-stage', tabindex: '-1' }, mailbox, envelope('letter-flying'),
    el('div', { class: 'letter-bubble', 'data-testid': 'letter-bubble', on: { click: () => open() } },
      letter.from ? el('p', { class: 'letter-name' }, letter.from) : null,
      el('h2', { id: titleId, class: 'letter-says' }, typed('¡Tienes una carta! Toca el buzón para abrirla.'))));
  const dialog = el('dialog', { class: 'dialog dialog-letter', 'aria-labelledby': titleId, 'data-testid': 'letter' },
    iconButton('close', 'Cerrar', { class: 'letter-close', 'data-testid': 'letter-close', on: { click: () => dialog.close() } }), stage);
  const closed = new Promise((resolve) => {
    dialog.addEventListener('close', () => { dialog.remove(); resolve(); });
  });

  // Se toca el buzón, o el bocadillo: con letra grande en un teléfono pequeño puede taparlo.
  const open = async () => {
    if (stage.classList.contains('letter-opening')) return;
    stage.classList.add('letter-opening');
    sound.play().catch(() => {}); // sin sonido se abre igual
    await wait(calm ? 0 : OPENING_MS);
    if (dialog.isConnected) read();
  };
  mailbox.addEventListener('click', open);

  const openGift = async (event) => {
    const gift = event.currentTarget;
    if (gift.classList.contains('letter-gift-open')) return;
    gift.classList.add('letter-gift-open');
    const unprime = ctx.primeAudio();
    await wait(calm ? 0 : UNWRAPPING_MS);
    if (await ctx.openGiftList({ ...letter.list, cover: letter.photo })) dialog.close();
    else {
      unprime();
      gift.classList.remove('letter-gift-open');
    }
  };

  const read = () => {
    const heading = el('h2', { id: titleId, class: 'letter-heading', tabindex: '-1' }, letter.to);
    const parts = [
      heading,
      letter.photo ? el('figure', { class: 'letter-photo' }, el('img', { src: letter.photo, alt: '' })) : null,
      ...paragraphsOf(letter.text).map((text) => el('p', {}, text)),
      letter.from ? el('p', { class: 'letter-sign' }, letter.from) : null,
      letter.list ? el('button', { type: 'button', class: 'letter-gift', 'data-testid': 'letter-gift', on: { click: openGift } },
        el('img', { src: 'carta/regalo.svg', alt: '', width: 112, height: 112 }), el('span', {}, 'Abre tu regalo')) : null,
    ].filter(Boolean);
    parts.forEach((part, i) => part.style.setProperty('--i', String(i)));
    stage.replaceWith(el('article', { class: 'letter-paper', 'data-testid': 'letter-paper' }, el('div', { class: 'letter-text' }, parts)));
    dialog.classList.add('letter-reading');
    dialog.scrollTop = 0;
    heading.focus({ preventScroll: true });
  };

  document.body.append(dialog);
  dialog.showModal();
  stage.focus(); // y no el botón de cerrar
  await closed;
}
