// Detecta las pistas de una playlist YouTube que ya están en la biblioteca y las aparta antes de convertir
// (ADR-0019 ampliado). Reusa la regla tolerante `isSameLibraryTrack` (ADR-0046, library-match.js): ignora
// diferencias cosméticas (feat., remaster…) sin confundir una versión en directo o un remix con la de estudio.
// Espejo exacto de mobile/lib/youtube_dedup.dart.
//
// El proxy /api/youtube/playlist del Worker no devuelve duración por pista; `isSameLibraryTrack` decide por
// título + artista en ese caso, que es exactamente para lo que se diseñó.

import { isSameLibraryTrack } from './library-match.js';

/**
 * Extrae el id de la playlist YT del parámetro `list=` de una URL (memoria entre importaciones, 2026-12-23).
 * Cadena vacía si no se puede. Espejo de `youtubePlaylistIdFromUrl` en mobile/lib/youtube_dedup.dart.
 */
export function youtubePlaylistIdFromUrl(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    const uri = new URL(url);
    const list = uri.searchParams.get('list');
    if (!list) return '';
    // Mismo rango que acepta el Worker: `[A-Za-z0-9_-]{1,64}`.
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(list)) return '';
    return list;
  } catch (_) {
    return '';
  }
}

/**
 * Extrae el id del vídeo YT de una URL (`?v=…` o `youtu.be/…`), para dedup «duro» por videoId (ADR-0026 ampliado,
 * 2026-12-23). Cadena vacía si no se puede. Espejo de `youtubeVideoIdFromUrl` en mobile/lib/youtube_dedup.dart.
 */
// Hosts legítimos que sirven el formato `youtu.be/<id>`. Igualdad estricta: `endsWith('youtu.be')` aceptaría
// `evil-youtu.be/aaa` y permitiría colisionar con un videoId del catálogo, haciendo que el dedup «duro»
// marque como «ya la tienes» una pista ajena (fix auditoría 2026-12-23).
const YOUTU_BE_HOSTS = new Set(['youtu.be', 'www.youtu.be', 'm.youtu.be']);

export function youtubeVideoIdFromUrl(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    const uri = new URL(url);
    const v = uri.searchParams.get('v');
    if (v) return v;
    if (YOUTU_BE_HOSTS.has(uri.hostname.toLowerCase())) {
      const first = uri.pathname.split('/').filter(Boolean)[0];
      if (first) return first;
    }
  } catch (_) {
    // URL malformada: cae a cadena vacía.
  }
  return '';
}

/**
 * Parte la lista de items devuelta por listarPlaylist en «ya la tienes» vs «es nueva».
 * @param {Array<{title:string,artist?:string,url:string,durationS?:number,videoId?:string}>} items — items del proxy.
 * @param {Array<{title:string,artist?:string,durationS?:number,youtubeVideoId?:string}>} librarySongs — catálogo.
 * @returns {{all:Array,toDownload:Array,skipped:Array,total:number,alreadyCount:number,newCount:number}}
 */
export function filterYoutubePlaylist(items, librarySongs) {
  const all = Array.isArray(items) ? items.slice() : [];
  const library = (Array.isArray(librarySongs) ? librarySongs : []).map((song) => ({
    title: song?.title ?? '',
    artist: song?.artist ?? '',
    durationS: typeof song?.durationS === 'number' ? song.durationS : undefined,
    youtubeVideoId: song?.youtubeVideoId ?? song?.youtube_video_id ?? '',
  }));
  const toDownload = [];
  const skipped = [];
  for (const item of all) {
    const probe = {
      title: item?.title ?? '',
      artist: item?.artist ?? '',
      // Las playlists de YouTube no llevan duración desde el proxy; durationS queda undefined y library-match
      // (ADR-0046) decide por título+artista cuando falta una de las dos duraciones.
      durationS: typeof item?.durationS === 'number' ? item.durationS : undefined,
      // El proxy /api/youtube/playlist devuelve `url` con `?v=…`; se extrae aquí para el dedup «duro» por videoId.
      youtubeVideoId: item?.videoId || item?.youtubeVideoId || youtubeVideoIdFromUrl(item?.url ?? ''),
    };
    const already = library.some((song) => isSameLibraryTrack(probe, song));
    if (already) skipped.push(item);
    else toDownload.push(item);
  }
  return {
    all,
    toDownload,
    skipped,
    total: all.length,
    alreadyCount: skipped.length,
    newCount: toDownload.length,
  };
}
