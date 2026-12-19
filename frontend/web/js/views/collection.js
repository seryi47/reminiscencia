// Página de un álbum, una lista propia, «Me gusta», todas las canciones o las subidas a este navegador, como en
// Spotify: cabecera con degradado del color dominante de la portada, portada de 232 px, tipo («Álbum», «Lista»),
// título enorme (hasta 96 px) y metadatos («Artista • 1928 • 8 canciones, 23 min 10 s»); barra de acciones
// (reproducir de 56 px, aleatorio, «Me gusta», descargar y «···») y tabla con cabecera fija.
// En un álbum, además: modo «Seleccionar» (casillas, contador, todo o ninguna, «Quitar del álbum» y «Mover a otro
// álbum», una petición por acción) y «Ordenar canciones» en «···» (ADR-0026). Las canciones de un álbum ya llegan en su
// orden (número de pista; catalog.js, songsInFolder).

import { filterSongs, formatTotalDuration, searchCatalog, songCountText, titleSize, totalDuration } from '../catalog.js';
import { paintCoverColor } from '../cover-color.js';
import { isCoverFolderId, REQUEST_LIMITS } from '../cuidador/incidencias.js';
import { el, iconButton, openMenu } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { collectionCard, contextCover, DOT, playButton, shelf, songCoverNode, trackTable, viaDialog } from './components.js';

const ADD_RESULTS = 8;
// Con pocas canciones el filtro sobra.
const FILTER_MIN_SONGS = 6;

/** Campo «Buscar en esta colección» y la tabla, que se vuelve a pintar con las canciones que coinciden. */
function filterableTable(ctx, songs, options) {
  const holder = el('div', { class: 'collection-table', 'data-testid': 'collection-table' });
  const status = el('p', { class: 'sr-only', role: 'status', 'data-testid': 'collection-filter-status' });
  const input = el('input', {
    type: 'search',
    class: 'collection-filter-input',
    id: `filtro-${options.contextId}`,
    placeholder: 'Buscar en esta colección',
    autocomplete: 'off',
    enterkeyhint: 'search',
    'data-testid': 'collection-filter',
  });
  const paint = () => {
    const found = filterSongs(songs, input.value, (song) => (song.folderId ? ctx.folderName(song.folderId) : ''));
    status.textContent = input.value.trim() === '' ? '' : `${found.length} ${found.length === 1 ? 'canción' : 'canciones'}.`;
    holder.replaceChildren(found.length > 0
      ? trackTable(ctx, found, options)
      : el('p', { class: 'empty-text', 'data-testid': 'collection-filter-empty' }, `Ninguna canción coincide con «${input.value.trim()}».`));
  };
  input.addEventListener('input', paint);
  paint();
  return el('div', { class: 'collection-filter' },
    el('form', { class: 'collection-filter-form', role: 'search', on: { submit: (event) => event.preventDefault() } },
      el('label', { for: input.id, class: 'sr-only' }, 'Buscar en esta colección'),
      el('span', { class: 'search-icon', 'aria-hidden': 'true' }, icon('search', { size: 18 })),
      input),
    status, holder);
}

/** Botón «Atrás» del teléfono (en escritorio no se ve: la barra superior lleva a Inicio). */
export function backButton(ctx) {
  return iconButton('arrow-left', 'Atrás', { class: 'page-back', 'data-testid': 'page-back', on: { click: () => ctx.goBack() } }, 24);
}

function metaLine(context, songs) {
  const parts = [];
  if (context.owner) parts.push(el('span', { class: 'meta-owner' }, context.owner));
  if (context.year) parts.push(String(context.year));
  const count = songCountText(songs.length);
  parts.push(el('span', { class: 'meta-nowrap' }, songs.length > 0 ? `${count}, ${formatTotalDuration(totalDuration(songs))}` : count));
  const out = [];
  parts.forEach((part, index) => {
    if (index > 0) out.push(DOT);
    out.push(part);
  });
  return out;
}

export function renderCollection(main, ctx, contextId) {
  const context = ctx.getContext(contextId);
  if (!context) {
    main.replaceChildren(el('div', { class: 'page page-missing', 'data-testid': 'view-missing' },
      el('h1', { class: 'page-title', tabindex: '-1' }, 'No se encuentra esta página'),
      el('p', { class: 'empty-text' }, 'Puede que la lista se haya borrado o que el álbum ya no exista.'),
      el('a', { class: 'button button-light', href: '#/' }, 'Ir a Inicio')));
    return;
  }
  const { songs } = context;
  const editable = context.kind === 'album' ? songs.filter((song) => ctx.isEditableSong(song)) : [];
  const selecting = context.kind === 'album' && editable.length > 0 && ctx.state.albumSelection?.folderId === context.folder.id;
  if (!selecting) ctx.state.albumSelection = null;
  const editDetails = context.kind === 'album'
    ? () => ctx.editAlbum(context.folder)
    : context.kind === 'playlist' ? () => ctx.editPlaylist(context.playlist.id) : null;

  // Portada: en un álbum o una lista, un botón «Editar detalles» con un lápiz al pasar el ratón, como en Spotify.
  const coverNode = contextCover(context, 'collection-cover');
  const coverSlot = editDetails
    ? el('button', {
      type: 'button',
      class: 'collection-cover-button',
      'aria-label': `Editar detalles de ${context.title}`,
      'data-testid': 'collection-edit',
      'data-key': 'collection-edit',
      on: { click: editDetails },
    }, coverNode, el('span', { class: 'cover-edit-hint', 'aria-hidden': 'true' }, icon('pencil', { size: 48 }), el('span', {}, 'Editar detalles')))
    : coverNode;

  const header = el('header', { class: 'collection-header', 'data-testid': 'collection-header' },
    backButton(ctx),
    el('div', { class: 'collection-cover-wrap' }, coverSlot),
    el('div', { class: 'collection-info' },
      el('p', { class: 'collection-type' }, context.typeLabel),
      el('h1', { class: 'collection-title', 'data-size': titleSize(context.title), tabindex: '-1', 'data-testid': 'collection-title' }, context.title),
      // Álbum con un cambio enviado que aún no ha llegado al catálogo (ADR-0027).
      context.folder?.pendingEdit
        ? el('p', { class: 'collection-pending', 'data-testid': 'collection-edit-pending' },
          el('span', { class: 'badge badge-edit' }, 'Pendiente'), 'Hay cambios de este álbum que aún se están guardando.')
        : null,
      context.description ? el('p', { class: 'collection-description', 'data-testid': 'collection-description' }, context.description) : null,
      el('p', { class: 'collection-meta', 'data-testid': 'collection-meta' }, metaLine(context, songs))));

  const actions = el('div', { class: 'action-bar', 'data-testid': 'action-bar' });
  if (songs.length > 0) {
    actions.append(playButton(ctx, contextId, context.title, { size: 'big', testid: 'collection-play' }));
    actions.append(shuffleToggle(ctx, contextId));
    if (context.kind !== 'liked') actions.append(likeAllButton(ctx, context));
    const downloadable = songs.filter((song) => !song.local);
    if (downloadable.length > 0) actions.append(...downloadButton(ctx, contextId, downloadable));
  }
  if (editable.length > 0 && !selecting) {
    actions.append(el('button', {
      type: 'button',
      class: 'button button-outline button-small album-select-button',
      'aria-label': `Seleccionar canciones de ${context.title}`,
      'data-testid': 'album-select',
      'data-key': 'album-select',
      on: { click: () => ctx.startAlbumSelection(context.folder.id) },
    }, icon('check', { size: 16 }), el('span', { class: 'album-select-label' }, 'Seleccionar')));
  }
  // 2026-12-14: botón "Vaciar historial" en el contexto "Tus subidas". Antes la única forma de limpiar el tracker
  // fantasma era un script de 20 líneas en consola (localStorage + IndexedDB). Ahora un click abre confirm, borra
  // el tracker + la IndexedDB de audios locales + recarga la vista.
  if (context.kind === 'uploads' && typeof ctx.clearUploadTracker === 'function') {
    actions.append(el('button', {
      type: 'button',
      class: 'button button-outline button-small',
      'aria-label': 'Vaciar historial de subidas en este navegador',
      'data-testid': 'uploads-clear-all',
      'data-key': 'uploads-clear-all',
      on: {
        click: async () => {
          const ok = typeof confirm === 'function'
            ? confirm('¿Vaciar el historial de subidas en este navegador?\n\nLas canciones ya publicadas siguen en tu biblioteca.')
            : true;
          if (!ok) return;
          await ctx.clearUploadTracker();
        },
      },
    }, icon('trash', { size: 16 }), el('span', null, 'Vaciar historial')));
  }
  const menuItems = collectionMenuItems(ctx, context, editDetails);
  if (menuItems.length > 0) {
    const more = iconButton('more', `Más opciones para ${context.title}`, {
      class: 'action-icon action-more',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      'data-testid': 'collection-more',
      'data-key': 'collection-more',
    }, 32);
    more.addEventListener('click', () => openMenu(more, collectionMenuItems(ctx, context, editDetails), { label: `Opciones de ${context.title}` }));
    actions.append(more);
  }

  const body = [];
  if (context.subfolders?.length > 0) {
    body.push(shelf({ title: 'Álbumes', testid: 'subfolders', items: context.subfolders.map((item) => collectionCard(ctx, item)) }));
  }
  if (selecting) {
    body.push(selectionPanel(ctx, context, editable));
  } else if (songs.length > 0) {
    const tableOptions = {
      contextId,
      playlistId: context.kind === 'playlist' ? context.playlist.id : null,
      albumId: context.kind === 'album' ? context.folder.id : null,
      showAlbum: context.kind !== 'album',
      showCover: context.kind !== 'album',
      caption: `Canciones de ${context.title}`,
    };
    if (songs.length >= FILTER_MIN_SONGS) {
      body.push(filterableTable(ctx, songs, tableOptions));
    } else {
      body.push(trackTable(ctx, songs, tableOptions));
    }
  } else if (!context.subfolders?.length) {
    body.push(el('div', { class: 'collection-empty', 'data-testid': 'collection-empty' },
      el('p', { class: 'empty-title' }, emptyText(context.kind))));
  }
  if (context.kind === 'playlist') body.push(addSongsSection(ctx, context));
  // En un álbum, «Añadir canciones» abre el buscador con casillas (también está en «···»).
  if (context.kind === 'album' && !selecting) {
    body.push(el('div', { class: 'album-add' },
      el('button', {
        type: 'button',
        class: 'button button-outline',
        'aria-label': `Añadir canciones a ${context.title}`,
        'data-testid': 'album-add-songs',
        'data-key': 'album-add-songs',
        on: { click: () => ctx.addSongsToAlbum(context.folder) },
      }, icon('plus', { size: 16 }), 'Añadir canciones')));
  }

  const bodyNode = el('div', { class: 'collection-body' }, actions, body);
  paintCoverColor([header, bodyNode], context.cover ?? context.mosaic?.[0] ?? null, context.color);
  main.replaceChildren(el('div', { class: 'page page-collection', 'data-testid': 'view-collection', 'data-context': contextId }, header, bodyNode));
}

function collectionMenuItems(ctx, context, editDetails) {
  const items = [];
  if (context.songs.length > 0) {
    items.push({ label: 'Añadir a la cola', icon: 'queue', testid: 'menu-queue-all', action: () => ctx.addManyToQueue(context.songs) });
  }
  if (context.kind === 'album') {
    items.push({ label: 'Añadir canciones', icon: 'plus', testid: 'menu-album-add-songs', action: viaDialog(() => ctx.addSongsToAlbum(context.folder)) });
    const editable = context.songs.filter((song) => ctx.isEditableSong(song));
    if (editable.length > 0) {
      items.push({ label: 'Seleccionar canciones', icon: 'check', testid: 'menu-album-select', action: () => ctx.startAlbumSelection(context.folder.id) });
    }
    // Ordenar solo tiene sentido con dos canciones o más.
    if (editable.length >= 2) {
      items.push({ label: 'Ordenar canciones', icon: 'sort', testid: 'menu-album-order', action: viaDialog(() => ctx.orderAlbum(context.folder)) });
    }
  }
  if (editDetails) items.push({ label: 'Editar detalles', icon: 'pencil', testid: 'menu-edit-details', action: viaDialog(editDetails) });
  // Solo los álbumes de la forma nueva (F + 16 hexadecimales) admiten portada.
  if (context.kind === 'album' && isCoverFolderId(context.folder.id)) {
    items.push({ label: 'Cambiar portada', icon: 'image', testid: 'menu-album-cover', action: viaDialog(() => ctx.changeCover({ kind: 'album', id: context.folder.id, name: context.title })) });
  }
  // Eliminar el álbum (delete_folder): solo los editables. Sus canciones NO se borran, quedan sueltas (ADR-0027).
  if (context.kind === 'album' && editDetails) {
    items.push({ label: 'Eliminar álbum', icon: 'trash', testid: 'menu-delete-album', action: viaDialog(() => ctx.deleteAlbum(context.folder)) });
  }
  if (context.kind === 'playlist') {
    items.push({ label: 'Borrar la lista', icon: 'trash', testid: 'menu-delete-playlist', action: viaDialog(() => ctx.deletePlaylist(context.playlist.id)) });
  }
  return items;
}

const chosenText = (count) => {
  if (count === 0) return 'Ninguna canción elegida.';
  const text = count === 1 ? '1 canción elegida' : `${count} canciones elegidas`;
  return count > REQUEST_LIMITS.moveSongs ? `${text}: como mucho ${REQUEST_LIMITS.moveSongs} de una vez.` : `${text}.`;
};

/**
 * Modo «Seleccionar» de un álbum: una casilla por canción de la biblioteca común, contador, «Seleccionar todo» y
 * «Ninguna», y las acciones «Quitar del álbum» y «Mover a otro álbum» (una sola petición move_songs cada una, con las
 * canciones en el orden del álbum). Marcar una casilla no vuelve a pintar la página: el foco se queda donde está.
 */
function selectionPanel(ctx, context, editable) {
  const folder = context.folder;
  const selection = ctx.state.albumSelection;
  const valid = new Set(editable.map((song) => song.id));
  for (const id of [...selection.ids]) if (!valid.has(id)) selection.ids.delete(id);
  const chosen = () => editable.filter((song) => selection.ids.has(song.id)).map((song) => song.id);

  const count = el('p', { class: 'pick-count select-count', role: 'status', 'data-testid': 'album-select-count' });
  const button = (testid, label, iconName, action) => el('button', {
    type: 'button',
    class: 'button button-outline button-small',
    'data-testid': testid,
    'data-key': testid,
    on: { click: (event) => { if (event.currentTarget.getAttribute('aria-disabled') !== 'true') action(); } },
  }, iconName ? icon(iconName, { size: 16 }) : null, label);
  const all = button('album-select-all', 'Seleccionar todo', null, () => setAll(true));
  const none = button('album-select-none', 'Ninguna', null, () => setAll(false));
  const remove = button('album-select-remove', 'Quitar del álbum', 'trash', () => ctx.removeSongsFromAlbum(folder, chosen()));
  const move = button('album-select-move', 'Mover a otro álbum', 'album', () => ctx.moveSongsToAlbum(folder, chosen()));
  const cancel = button('album-select-cancel', 'Cancelar', 'close', () => ctx.endAlbumSelection());
  const boxes = [];

  const update = () => {
    const total = selection.ids.size;
    count.textContent = chosenText(total);
    const blocked = total === 0 || total > REQUEST_LIMITS.moveSongs;
    remove.setAttribute('aria-disabled', blocked ? 'true' : 'false');
    move.setAttribute('aria-disabled', blocked ? 'true' : 'false');
    all.setAttribute('aria-disabled', total === editable.length ? 'true' : 'false');
    none.setAttribute('aria-disabled', total === 0 ? 'true' : 'false');
    for (const box of boxes) box.checked = selection.ids.has(box.dataset.songId);
  };
  function setAll(on) {
    if (on) editable.forEach((song) => selection.ids.add(song.id));
    else selection.ids.clear();
    update();
  }

  const list = el('ul', { class: 'select-list', 'aria-label': `Canciones de ${context.title}`, 'data-testid': 'album-select-list' },
    editable.map((song) => {
      const boxId = `elegir-${song.id}`;
      const box = el('input', { type: 'checkbox', id: boxId, 'data-testid': 'album-select-check', 'data-song-id': song.id, 'data-key': `select:${song.id}` });
      box.addEventListener('change', () => {
        if (box.checked) selection.ids.add(song.id);
        else selection.ids.delete(song.id);
        update();
      });
      boxes.push(box);
      return el('li', {},
        el('label', { class: 'add-row pick-row', for: boxId, 'data-testid': 'album-select-option', 'data-song-id': song.id },
          box,
          songCoverNode(ctx, song, 'track-cover', { small: true }),
          el('span', { class: 'track-text' },
            el('span', { class: 'add-title' }, song.title),
            el('span', { class: 'track-artist' }, ctx.artistOf(song)))));
    }));
  update();
  return el('section', { class: 'album-select', 'aria-label': `Seleccionar canciones de ${context.title}`, 'data-testid': 'album-select-panel' },
    el('div', { class: 'select-bar' }, count, el('div', { class: 'select-actions' }, all, none, remove, move, cancel)),
    list);
}

function emptyText(kind) {
  switch (kind) {
    case 'liked': return 'Las canciones que marques con el corazón aparecen aquí.';
    case 'playlist': return 'Esta lista está vacía. Busca canciones abajo para añadirlas.';
    case 'local': return 'No has subido canciones a este navegador.';
    case 'uploads': return 'No hay subidas publicándose.';
    default: return 'Este álbum está vacío.';
  }
}

/** Botón «Aleatorio» del álbum: al pulsarlo reproduce EN ALEATORIO solo las canciones de ESTE álbum (la cola pasa a ser
 *  este contexto), para que nunca se cuelen canciones de otros álbumes. El indicador refleja el aleatorio del reproductor. */
function shuffleToggle(ctx, contextId) {
  const on = ctx.player.getState().shuffle;
  return el('button', {
    type: 'button',
    class: `action-icon shuffle-toggle${on ? ' is-active' : ''}`,
    'aria-label': 'Aleatorio',
    'aria-pressed': on ? 'true' : 'false',
    'data-shuffle-toggle': '',
    'data-testid': 'collection-shuffle',
    'data-key': 'collection-shuffle',
    on: { click: () => ctx.shufflePlayContext(contextId) },
  }, icon('shuffle', { size: 32 }));
}

/** «Me gusta» de la colección: marca (o quita, si ya están todas) todas sus canciones en «Me gusta». */
function likeAllButton(ctx, context) {
  const all = context.songs.every((song) => ctx.isLiked(song.id));
  return el('button', {
    type: 'button',
    class: `action-icon like-all${all ? ' is-active' : ''}`,
    'aria-label': all ? `Quitar de Me gusta: ${context.title}` : `Guardar en Me gusta: ${context.title}`,
    'aria-pressed': all ? 'true' : 'false',
    'data-testid': 'collection-like',
    'data-key': 'collection-like',
    on: { click: () => ctx.setLikedMany(context.songs.map((song) => song.id), !all) },
  }, icon(all ? 'heart-filled' : 'heart', { size: 32 }));
}

/**
 * Estado del botón de descarga de una colección (ADR-0033): descargándose (con «3 de 8» y cancelable), descargada o
 * por descargar. Lo usan el pintado de la página y la actualización en su sitio mientras se descarga.
 */
export function downloadState(ctx, contextId, songs) {
  const progress = ctx.downloadProgress(contextId);
  if (progress) {
    return {
      busy: true,
      done: false,
      ratio: progress.total > 0 ? progress.done / progress.total : 0,
      label: `Cancelar la descarga (${progress.done} de ${progress.total})`,
      status: ctx.downloadStatusText(progress),
    };
  }
  const done = songs.every((song) => ctx.state.cached.has(song.audio));
  return { busy: false, done, ratio: done ? 1 : 0, label: done ? 'Quitar la descarga' : 'Descargar para escuchar sin conexión', status: '' };
}

/** Pone al día un botón de descarga y su línea de estado sin volver a pintar la página (el foco no se mueve). */
export function paintDownloadButton(button, status, info) {
  button.classList.toggle('is-active', info.done);
  button.classList.toggle('is-busy', info.busy);
  button.setAttribute('aria-label', info.label);
  button.setAttribute('aria-pressed', info.done ? 'true' : 'false');
  button.title = info.busy ? info.status : info.label;
  button.style.setProperty('--download-ratio', String(info.ratio));
  const iconName = info.busy ? 'close' : info.done ? 'downloaded' : 'download';
  if (button.dataset.icon !== iconName) {
    button.dataset.icon = iconName;
    button.replaceChildren(icon(iconName, { size: info.busy ? 16 : 32 }));
  }
  if (status) {
    status.textContent = info.status;
    status.hidden = info.status === '';
  }
}

function downloadButton(ctx, contextId, songs) {
  const button = el('button', {
    type: 'button',
    class: 'action-icon download-toggle',
    'data-testid': 'collection-download',
    'data-key': 'collection-download',
    'data-download-context': contextId,
    on: { click: () => ctx.toggleDownload(contextId, songs, downloadState(ctx, contextId, songs).done) },
  });
  // Línea «Descargando 3 de 8 · 2,4 MB» en el hueco inferior de la barra de acciones: no empuja nada al aparecer.
  const status = el('p', { class: 'download-status', 'data-testid': 'collection-download-status', 'aria-hidden': 'true', hidden: true });
  paintDownloadButton(button, status, downloadState(ctx, contextId, songs));
  return [button, status];
}

// «Busquemos algo para tu lista»: búsqueda en el catálogo con botón «Añadir» por canción.
function addSongsSection(ctx, context) {
  const listId = context.playlist.id;
  const inputId = `anadir-${listId}`;
  const input = el('input', {
    id: inputId,
    class: 'search-input search-input-small',
    type: 'search',
    placeholder: 'Busca canciones o álbumes',
    autocomplete: 'off',
    'data-testid': 'playlist-add-search',
    'data-key': 'playlist-add-search',
  });
  input.value = ctx.state.addQuery;
  const results = el('ul', { class: 'add-results', 'data-testid': 'playlist-add-results' });
  const paint = () => {
    ctx.state.addQuery = input.value;
    const inList = new Set(context.playlist.songIds);
    const found = input.value.trim() === ''
      ? ctx.state.catalog.songs.filter((song) => !inList.has(song.id))
      : searchCatalog(ctx.state.catalog, input.value).songs.filter((song) => !inList.has(song.id));
    results.replaceChildren(...found.slice(0, ADD_RESULTS).map((song) => el('li', { class: 'add-row' },
      songCoverNode(ctx, song, 'track-cover'),
      el('span', { class: 'track-text' },
        el('span', { class: 'add-title' }, song.title),
        el('span', { class: 'track-artist' }, ctx.artistOf(song))),
      el('span', { class: 'add-album' }, song.folderId ? ctx.folderName(song.folderId) ?? '' : ''),
      el('button', {
        type: 'button',
        class: 'button button-outline',
        'aria-label': `Añadir ${song.title} a ${context.title}`,
        'data-testid': 'playlist-add-button',
        'data-key': `add:${song.id}`,
        on: { click: () => ctx.addToPlaylist(listId, [song.id]) },
      }, 'Añadir'))));
    if (found.length === 0) results.append(el('li', { class: 'empty-text' }, 'No hay más canciones que añadir.'));
  };
  input.addEventListener('input', paint);
  paint();
  return el('section', { class: 'add-songs', 'aria-labelledby': `titulo-${inputId}` },
    el('h2', { class: 'shelf-title', id: `titulo-${inputId}` }, 'Busquemos algo para tu lista'),
    el('div', { class: 'search-form search-form-small' },
      el('label', { for: inputId, class: 'sr-only' }, 'Buscar canciones para añadir'),
      el('span', { class: 'search-icon', 'aria-hidden': 'true' }, icon('search', { size: 20 })),
      input),
    results);
}
