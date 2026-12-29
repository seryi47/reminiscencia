// Título y artista de una canción que entra en la biblioteca (frontend/web/server/clean-incoming-song.js, ADR-0056).
// Los casos con artista son de canciones reales que entraron sucias (110 corregidas el 2026-12-29).
// Ejecución: node --test tests/web-unit/clean-incoming-song.test.mjs
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { cleanIncomingSong, knownArtists } from '../../frontend/web/server/clean-incoming-song.js';

const cases = (table, options) => {
  for (const [title, artist, cleanTitle, cleanArtist] of table) {
    test(`«${title}» de «${artist}»`, () => {
      const cleaned = cleanIncomingSong({ title, artist }, options);
      assert.deepEqual(cleaned, { title: cleanTitle, artist: cleanArtist });
      assert.deepEqual(cleanIncomingSong(cleaned, options), cleaned, 'limpiar lo limpio no cambia nada');
    });
  }
};

describe('sin artista', () => {
  cases([
    ['Los Del Espacio - LIT killah, Duki, Emilia', 'Desconocido', 'Los Del Espacio', 'LIT killah, Duki, Emilia'],
    ['Bad Bunny - MONACO (Official Video)', '', 'MONACO', 'Bad Bunny'],
    ['Bohemian Rhapsody [HD]', '', 'Bohemian Rhapsody', ''],
  ]);

  test('el canal decide qué lado es el artista, y lo rellena si no hay guion', () => {
    assert.deepEqual(cleanIncomingSong({ title: 'Mi Gente - J Balvin', artist: '', channel: 'J Balvin' }), { title: 'Mi Gente', artist: 'J Balvin' });
    assert.deepEqual(cleanIncomingSong({ title: 'Mi Gente', artist: '', channel: 'J Balvin' }), { title: 'Mi Gente', artist: 'J Balvin' });
  });
});

describe('con artista, el título deja de repetirlo', () => {
  cases([
    ['KAROL G, Judeline, rusowsky - BbY WOW', 'KAROL G', 'BbY WOW', 'KAROL G, Judeline, rusowsky'],
    ['Ariana Grande - break up with your girlfriend (Official Video)', 'Ariana Grande', 'break up with your girlfriend', 'Ariana Grande'],
    ['Doja Cat - Kiss Me More (Official Video) ft. SZA', 'Doja Cat', 'Kiss Me More', 'Doja Cat, SZA'],
    ['Normani - Waves (feat. 6LACK) (Official Music Video)', 'Normani', 'Waves', 'Normani, 6LACK'],
    ['Kidd Keo - Celine feat Ghost Killer Track -   (Official Video)', 'Kidd Keo', 'Celine', 'Kidd Keo, Ghost Killer Track'],
    ['Ruth Lorenzo & @Tanxugueiras - Reina (Lyric Video)', 'Ruth Lorenzo', 'Reina', 'Ruth Lorenzo, Tanxugueiras'],
    ['La Raíz - El Tren Huracán | Videoclip Oficial', 'La Raíz Oficial', 'El Tren Huracán', 'La Raíz'],
    ['Eminem - Lucky You (Official Music Video) ft. Joyner Lucas', 'EminemMusic', 'Lucky You', 'Eminem, Joyner Lucas'],
    ['SFDK & Kaze - Mambo', 'Sfdk Oficial', 'Mambo', 'SFDK, Kaze'],
    ['Agua Pasá ft. Kaze', 'Sfdk, Kaze', 'Agua Pasá', 'Sfdk, Kaze'],
    ['Guerras Púnicas - RIOT PROPAGANDA (VIDEO OFICIAL)', 'Riot Propaganda', 'Guerras Púnicas', 'Riot Propaganda'],
    ['BandoBoyz - Besos Ft. Swaggglock, Kidd Keo, Neelo', 'Kidd Keo', 'Besos', 'BandoBoyz, Swaggglock, Kidd Keo, Neelo'],
  ]);
});

describe('un nombre con «&» o «x» no se parte', () => {
  cases([
    ['Sons of Aguirre & Scila - Fueron Pocos (Audio Oficial)', 'Sons Of Aguirre & Scila', 'Fueron Pocos', 'Sons Of Aguirre & Scila'],
    ['Chloe x Halle - Do It (Official Video)', 'Chloe x Halle', 'Do It', 'Chloe x Halle'],
  ]);
});

describe('lo que no nombra al artista es del título', () => {
  cases([
    ['Tangos - Alegrías', 'Camarón', 'Tangos - Alegrías', 'Camarón'],
    ['Nada - Parte 2', 'Desakato', 'Nada - Parte 2', 'Desakato'],
    ['Lo Que Te Conté Mientras Te Hacías la Dormida', 'La Oreja de Van Gogh', 'Lo Que Te Conté Mientras Te Hacías la Dormida', 'La Oreja de Van Gogh'],
    ['Lift Me Up', 'Rihanna', 'Lift Me Up', 'Rihanna'],
    ['Deathbyromy feat. blackbear - "Dangerous" OFFICIAL VERSION', 'StrictlyHits', 'Deathbyromy feat. blackbear - "Dangerous" OFFICIAL VERSION', 'StrictlyHits'],
  ]);
});

describe('si el que venía es el canal de quien la subió', () => {
  const library = [{ title: 'Uno', artist: 'Narco' }, { title: 'Dos', artist: 'Desakato' }, { title: 'Tres', artist: 'Oculto', public: false }];
  const knownAs = knownArtists(library);

  cases([
    ['Narco - Tu dios de madera', 'Psychobitter', 'Tu dios de madera', 'Narco'],
    ['Oculto - Canción', 'Psychobitter', 'Oculto - Canción', 'Psychobitter'],
    ['Narco - Versión', 'Desakato', 'Narco - Versión', 'Desakato'],
    ['NARCO - Tu dios de madera ft. DESAKATO', 'Psychobitter', 'Tu dios de madera', 'Narco, Desakato'],
  ], { knownAs });

  test('sin conocer la biblioteca, no adivina', () => {
    assert.deepEqual(cleanIncomingSong({ title: 'Narco - Tu dios de madera', artist: 'Psychobitter' }), { title: 'Narco - Tu dios de madera', artist: 'Psychobitter' });
  });
});

test('una tilde suelta no crea otro artista', () => {
  const cleaned = cleanIncomingSong({ title: 'La Raíz - Jilgueros'.normalize('NFD'), artist: 'La Raíz Oficial' });
  assert.deepEqual(cleaned, { title: 'Jilgueros', artist: 'La Raíz'.normalize('NFC') });
});

test('nunca deja el título vacío', () => {
  assert.deepEqual(cleanIncomingSong({ title: '(Official Video)', artist: 'Kaze' }), { title: '(Official Video)', artist: 'Kaze' });
  assert.deepEqual(cleanIncomingSong({ title: 'ft. Kaze', artist: 'SFDK' }), { title: 'ft. Kaze', artist: 'SFDK' });
  assert.deepEqual(cleanIncomingSong({ title: '  ', artist: ' A ' }), { title: '', artist: 'A' });
});
