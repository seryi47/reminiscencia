// La carta de un sobre (ADR-0062). El resto se prueba en Chrome: tests/web-e2e/funcional.e2e.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { paragraphsOf } from '../../frontend/web/js/views/letter.js';

test('la carta se parte por las líneas en blanco; un salto suelto sigue en el mismo párrafo', () => {
  assert.deepEqual(paragraphsOf('Hola.\n\nPrimera línea\nsegunda línea.\n \n\n\nFirma\n'), ['Hola.', 'Primera línea\nsegunda línea.', 'Firma']);
  assert.deepEqual(paragraphsOf(''), []);
  assert.deepEqual(paragraphsOf(undefined), []);
});
