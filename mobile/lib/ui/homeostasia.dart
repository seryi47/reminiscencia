import 'package:flutter/material.dart';

import '../app_error.dart';
import '../local_audio.dart';
import '../services.dart';
import '../shared_upload.dart';
import '../theme.dart';
import '../worker_catalog_client.dart' show PlaylistInfo;
import '../youtube_dedup.dart';
import '../youtube_importer.dart';
import 'common.dart';

class HomeostasiaButton extends StatelessWidget {
  const HomeostasiaButton({super.key, required this.services});

  final AppServices services;

  @override
  Widget build(BuildContext context) {
    final palette = paletteOf(context);
    final theme = Theme.of(context);
    return Material(
      color: Colors.transparent,
      borderRadius: BorderRadius.circular(24),
      child: DecoratedBox(
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(24),
          boxShadow: [
            BoxShadow(
              color: palette.accent.withValues(alpha: 0.08),
              blurRadius: 22,
              offset: const Offset(0, 8),
            ),
          ],
        ),
        child: InkWell(
          key: const Key('homeostasia'),
          borderRadius: BorderRadius.circular(24),
          onTap: () => openHomeostasiaSheet(context, services),
          child: Ink(
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(24),
              gradient: LinearGradient(
                colors: [palette.accent.withValues(alpha: 0.2), palette.card],
                begin: Alignment.topLeft,
                end: Alignment.bottomRight,
              ),
              border: Border.all(color: palette.accent.withValues(alpha: 0.24)),
            ),
            padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 17),
            child: Row(
              children: [
                Container(
                  width: 52,
                  height: 52,
                  decoration: BoxDecoration(
                    color: palette.accent,
                    borderRadius: BorderRadius.circular(18),
                  ),
                  child: Icon(
                    Icons.music_video_rounded,
                    color: palette.onAccent,
                    size: 27,
                  ),
                ),
                const SizedBox(width: 16),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'Homeostasia',
                        style: theme.textTheme.titleMedium?.copyWith(
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        'Importa música desde YouTube',
                        style: theme.textTheme.bodySmall,
                      ),
                    ],
                  ),
                ),
                Container(
                  width: 36,
                  height: 36,
                  decoration: BoxDecoration(
                    color: palette.cardPressed.withValues(alpha: 0.8),
                    shape: BoxShape.circle,
                  ),
                  child: Icon(
                    Icons.arrow_forward_rounded,
                    color: palette.ink,
                    size: 19,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Abre la hoja «Homeostasia».
Future<void> openHomeostasiaSheet(BuildContext context, AppServices services) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    useRootNavigator: true,
    builder: (_) => _HomeostasiaSheet(services: services),
  );
}

class _HomeostasiaSheet extends StatefulWidget {
  const _HomeostasiaSheet({required this.services});

  final AppServices services;

  @override
  State<_HomeostasiaSheet> createState() => _HomeostasiaSheetState();
}

class _HomeostasiaSheetState extends State<_HomeostasiaSheet> {
  String? _status;
  bool _working = false;
  YoutubeImportCancellation? _youtubeCancellation;
  late final TextEditingController _playlistController;

  @override
  void initState() {
    super.initState();
    _playlistController = TextEditingController();
    widget.services.library.uploads.addListener(_onUploads);
  }

  @override
  void dispose() {
    _youtubeCancellation?.cancel();
    widget.services.library.uploads.removeListener(_onUploads);
    _playlistController.dispose();
    super.dispose();
  }

  // Resumen de la cola de subidas («1 de 2 publicadas»), el mismo que muestra «Tu biblioteca».
  void _onUploads() {
    final uploads = widget.services.library.uploads;
    // Lo publicado se quita solo de la lista: aquí se queda dicho cómo acabó.
    if (!mounted || _status == null || uploads.entries.isEmpty) return;
    setState(() => _status = uploads.summary);
  }

  Future<void> _importYoutube() async {
    if (_working) return;
    final importer = widget.services.youtube;
    if (importer == null) {
      _show('La importación de YouTube no está disponible en esta versión.');
      return;
    }
    if (!await widget.services.library.canUpload()) {
      _show(kOfflineMessage);
      return;
    }
    final youtubeUrl = _playlistController.text.trim();
    if (youtubeUrl.isEmpty) {
      _show('Pega una URL de YouTube.');
      return;
    }
    final cancellation = YoutubeImportCancellation();
    setState(() {
      _working = true;
      _youtubeCancellation = cancellation;
      _status = 'Leyendo YouTube…';
    });
    List<YoutubeImportedAudio>? imported;
    try {
      // Memoria entre importaciones (#2, 2026-12-23): si el URL trae `list=<playlistId>` preguntamos al Worker
      // qué sabe de esa playlist antes de listar: fechas y vídeos ya en la biblioteca. Si falla (red, 404,
      // Worker apagado), la importación sigue sin mostrar la pancarta — no bloquea nada.
      final playlistId = youtubePlaylistIdFromUrl(youtubeUrl);
      PlaylistInfo? playlistInfo;
      final workerCatalog = widget.services.workerCatalog;
      if (playlistId.isNotEmpty && workerCatalog != null) {
        try {
          playlistInfo = await workerCatalog.playlistInfo(playlistId);
        } catch (_) {
          playlistInfo = null;
        }
      }
      // Dedup con la biblioteca ANTES de convertir: al proxy de playlist le pedimos la lista, cruzamos con lo que ya
      // tienes por `library_match` (ADR-0046) y, si hay solape, preguntamos qué quieres descargar. Ahorra tiempo,
      // tráfico y cupo diario del conversor (ADR-0045).
      final listed = await importer.listPlaylist(youtubeUrl, cancellation: cancellation);
      cancellation.throwIfCancelled();
      if (!mounted) return;
      final dedup = await filterYoutubePlaylistAsync(listed, widget.services.library.catalogSongs);
      List<YoutubeTrack> selected = dedup.toDownload;
      // Preview granular (#1, 2026-12-23): si hay solape O más de una pista, el usuario ve la lista con checkbox
      // por fila y decide qué se descarga de verdad — así una sola IA tolerante que marca de más o de menos no
      // le encierra en «todas» o «ninguna». Un vídeo suelto (total == 1) sin solape no abre la pantalla.
      if (dedup.alreadyCount > 0 || dedup.total > 1) {
        final selection = await _showPlaylistReviewSheet(dedup, playlistInfo: playlistInfo);
        if (selection == null) {
          _show('Importación cancelada.');
          return;
        }
        selected = selection;
      }
      if (selected.isEmpty) {
        _show('No hay nada seleccionado para descargar.');
        return;
      }
      setState(() => _status = 'Convirtiendo ${selected.length} canciones…');
      imported = await importer.importTracks(
        selected,
        cancellation: cancellation,
        onProgress: (progress) {
          if (mounted && !cancellation.isCancelled) _show(progress.message);
        },
      );
      if (!mounted) return;
      final audios = imported;
      setState(() {
        _youtubeCancellation = null;
        _status = 'Añadiendo ${audios.length} canciones…';
      });
      final result = await widget.services.library.uploadShared([
        for (final audio in audios)
          PickedAudioFile(
            name: audio.name,
            path: audio.path,
            artist: audio.track.artist,
            youtubePlaylistId: audio.track.playlistId,
            youtubePlaylistName: audio.track.playlistTitle,
          ),
      ]);
      if (mounted) _show(describeUploadResult(result));
    } catch (error) {
      if (cancellation.isCancelled) {
        _show(
          'Seguimiento detenido. La conversión externa puede continuar; '
          'al volver a importarla se retomará el mismo trabajo.',
        );
      } else {
        _show(
          error is AppException
              ? error.message
              : 'No se pudo importar desde YouTube: ${describeError(error)}',
        );
      }
    } finally {
      if (imported != null) await importer.cleanup(imported);
      if (mounted) {
        setState(() {
          _youtubeCancellation = null;
          _working = false;
        });
      }
    }
  }

  void _show(String message) {
    if (!mounted) return;
    setState(() => _status = message);
  }

  /// Texto humano de la pancarta "memoria entre importaciones" (#2, 2026-12-23). Ej:
  /// «Ya importaste esta playlist el 15 nov 2026. Canciones en tu biblioteca: 42. Vídeos nuevos
  /// desde entonces: 3.»
  static String _memoryBannerText(PlaylistInfo info, YoutubeDedupResult dedup) {
    final last = info.lastImportedAt;
    final knownIds = info.knownVideoIds.toSet();
    // "Vídeos nuevos desde entonces": pistas de la playlist actual cuyo videoId NO está en known.
    var newSinceThen = 0;
    for (final track in dedup.all) {
      final vid = youtubeVideoIdFromUrl(track.url);
      if (vid.isEmpty || !knownIds.contains(vid)) newSinceThen += 1;
    }
    final dateText = last != null ? _formatDateEs(last.toLocal()) : null;
    final buf = StringBuffer();
    if (dateText != null) {
      buf.write('Ya importaste esta playlist el $dateText. ');
    } else {
      buf.write('Ya importaste esta playlist antes. ');
    }
    buf.write('Canciones tuyas vinculadas: ${info.songsCount}. ');
    buf.write('Vídeos nuevos desde entonces: $newSinceThen.');
    return buf.toString();
  }

  static const _monthsEs = [
    'ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic',
  ];

  static String _formatDateEs(DateTime date) {
    final day = date.day.toString().padLeft(2, '0');
    final month = _monthsEs[date.month - 1];
    return '$day $month ${date.year}';
  }

  /// Preview granular antes de importar (#1, 2026-12-23): muestra la playlist completa con checkbox por pista,
  /// pre-seleccionando solo las que NO están ya en la biblioteca. Permite marcar/desmarcar cualquiera, por si
  /// la regla tolerante falla (quiere una «otra versión» que detectó como duplicada, o quiere saltar alguna nueva).
  /// Si [playlistInfo] viene no nulo y el usuario ya importó esta playlist, pinta en la cabecera cuándo lo hizo
  /// y cuántos vídeos nuevos hay desde entonces (#2, 2026-12-23). Devuelve la lista final o null si se cancela.
  Future<List<YoutubeTrack>?> _showPlaylistReviewSheet(
    YoutubeDedupResult dedup, {
    PlaylistInfo? playlistInfo,
  }) async {
    final alreadyIds = Set<YoutubeTrack>.identity()..addAll(dedup.skipped);
    final selected = Set<YoutubeTrack>.identity()..addAll(dedup.toDownload);
    return showModalBottomSheet<List<YoutubeTrack>>(
      context: context,
      isScrollControlled: true,
      isDismissible: false,
      enableDrag: false,
      backgroundColor: paletteOf(context).card,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (sheetContext) {
        final palette = paletteOf(sheetContext);
        return DraggableScrollableSheet(
          initialChildSize: 0.85,
          minChildSize: 0.5,
          maxChildSize: 0.95,
          expand: false,
          builder: (_, scrollController) => StatefulBuilder(
            builder: (builderContext, setSheetState) {
              final count = selected.length;
              return SafeArea(
                top: false,
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(20, 14, 20, 6),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            'Elige qué descargar',
                            style: Theme.of(builderContext).textTheme.titleLarge,
                          ),
                          const SizedBox(height: 4),
                          Text(
                            '${dedup.total} en la playlist · ${dedup.alreadyCount} ya las tienes · '
                            '${dedup.newCount} nuevas',
                            style: Theme.of(builderContext)
                                .textTheme
                                .bodyMedium
                                ?.copyWith(color: palette.outline),
                          ),
                          if (playlistInfo != null && playlistInfo.previouslyImported) ...[
                            const SizedBox(height: 8),
                            Container(
                              key: const Key('playlist-review-memory'),
                              padding: const EdgeInsets.all(10),
                              decoration: BoxDecoration(
                                color: palette.elevated,
                                borderRadius: BorderRadius.circular(10),
                              ),
                              child: Text(
                                _memoryBannerText(playlistInfo, dedup),
                                style: Theme.of(builderContext).textTheme.bodySmall,
                              ),
                            ),
                          ],
                          const SizedBox(height: 10),
                          Wrap(
                            spacing: 8,
                            children: [
                              OutlinedButton(
                                key: const Key('playlist-review-select-new'),
                                onPressed: () => setSheetState(() {
                                  selected
                                    ..clear()
                                    ..addAll(dedup.toDownload);
                                }),
                                child: Text('Solo nuevas (${dedup.newCount})'),
                              ),
                              OutlinedButton(
                                key: const Key('playlist-review-select-all'),
                                onPressed: () => setSheetState(() {
                                  selected
                                    ..clear()
                                    ..addAll(dedup.all);
                                }),
                                child: Text('Todas (${dedup.total})'),
                              ),
                              OutlinedButton(
                                key: const Key('playlist-review-select-none'),
                                onPressed: () => setSheetState(selected.clear),
                                child: const Text('Ninguna'),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                    const Divider(height: 1),
                    Expanded(
                      child: ListView.builder(
                        controller: scrollController,
                        itemCount: dedup.all.length,
                        itemBuilder: (_, index) {
                          final track = dedup.all[index];
                          final isSelected = selected.contains(track);
                          final alreadyInLibrary = alreadyIds.contains(track);
                          return CheckboxListTile(
                            key: Key('playlist-review-item-$index'),
                            value: isSelected,
                            onChanged: (checked) {
                              setSheetState(() {
                                if (checked ?? false) {
                                  selected.add(track);
                                } else {
                                  selected.remove(track);
                                }
                              });
                            },
                            controlAffinity: ListTileControlAffinity.leading,
                            dense: true,
                            title: Text(
                              track.title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                            subtitle: Row(
                              children: [
                                if (track.artist.isNotEmpty)
                                  Flexible(
                                    child: Text(
                                      track.artist,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: Theme.of(builderContext).textTheme.bodySmall,
                                    ),
                                  ),
                                if (alreadyInLibrary) ...[
                                  if (track.artist.isNotEmpty) const SizedBox(width: 8),
                                  Container(
                                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                                    decoration: BoxDecoration(
                                      color: palette.elevated,
                                      borderRadius: BorderRadius.circular(4),
                                    ),
                                    child: Text(
                                      'Ya la tienes',
                                      style: Theme.of(builderContext).textTheme.labelSmall?.copyWith(
                                            color: palette.outline,
                                          ),
                                    ),
                                  ),
                                ],
                              ],
                            ),
                          );
                        },
                      ),
                    ),
                    const Divider(height: 1),
                    Padding(
                      padding: const EdgeInsets.fromLTRB(20, 10, 20, 10),
                      child: Row(
                        children: [
                          TextButton(
                            key: const Key('playlist-review-cancel'),
                            onPressed: () => Navigator.of(sheetContext).pop(),
                            child: const Text('Cancelar'),
                          ),
                          const Spacer(),
                          FilledButton(
                            key: const Key('playlist-review-confirm'),
                            onPressed: count == 0
                                ? null
                                : () => Navigator.of(sheetContext).pop(
                                      [for (final track in dedup.all) if (selected.contains(track)) track],
                                    ),
                            style: FilledButton.styleFrom(backgroundColor: palette.accent),
                            child: Text(count == 0 ? 'Descargar' : 'Descargar $count'),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              );
            },
          ),
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    // 2026-12-25: viewInsets.bottom = altura del teclado. Lo añadimos al padding para que el contenido se
    // eleve cuando aparezca el teclado (antes tapaba el input y el botón de "Importar música").
    final keyboardHeight = MediaQuery.of(context).viewInsets.bottom;
    return SafeArea(
      child: SingleChildScrollView(
        padding: EdgeInsets.only(bottom: keyboardHeight),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(24, 0, 24, 24),
          child: Column(
            key: const Key('homeostasia-sheet'),
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Container(
                    width: 44,
                    height: 44,
                    decoration: BoxDecoration(
                      color: paletteOf(context).accent,
                      borderRadius: BorderRadius.circular(15),
                    ),
                    child: Icon(
                      Icons.graphic_eq_rounded,
                      color: paletteOf(context).onAccent,
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          'Homeostasia',
                          style: theme.textTheme.headlineSmall,
                        ),
                        Text(
                          'Importa música desde YouTube',
                          style: theme.textTheme.bodySmall,
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 24),
              Container(
                padding: const EdgeInsets.all(18),
                decoration: BoxDecoration(
                  color: paletteOf(context).card,
                  borderRadius: BorderRadius.circular(22),
                  border: Border.all(
                    color: paletteOf(context).outline.withValues(alpha: 0.65),
                  ),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(
                      'Añade un vídeo o una playlist',
                      style: theme.textTheme.titleMedium?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      'Pega el enlace y prepararemos las canciones para la biblioteca.',
                      style: theme.textTheme.bodySmall,
                    ),
                    const SizedBox(height: 18),
                    TextField(
                      key: const Key('homeostasia-youtube-url'),
                      controller: _playlistController,
                      enabled: !_working,
                      keyboardType: TextInputType.url,
                      textInputAction: TextInputAction.done,
                      decoration: const InputDecoration(
                        labelText: 'Vídeo o playlist de YouTube',
                        hintText: 'https://youtu.be/…',
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.all(Radius.circular(16)),
                        ),
                      ),
                    ),
                    const SizedBox(height: 12),
                    SizedBox(
                      width: double.infinity,
                      child: FilledButton.icon(
                        key: const Key('homeostasia-youtube-import'),
                        onPressed: _working ? null : _importYoutube,
                        icon: const Icon(Icons.music_video_rounded),
                        label: const Text('Importar música'),
                      ),
                    ),
                  ],
                ),
              ),
              if (_youtubeCancellation != null) ...[
                const SizedBox(height: 8),
                Align(
                  alignment: Alignment.center,
                  child: TextButton.icon(
                    onPressed: () {
                      _youtubeCancellation?.cancel();
                      _show(
                        'Deteniendo consultas… La conversión externa puede continuar.',
                      );
                    },
                    icon: const Icon(Icons.pause_circle_outline_rounded),
                    label: const Text('Detener seguimiento'),
                  ),
                ),
              ],
              if (_status != null) ...[
                const SizedBox(height: 12),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: paletteOf(context).elevated,
                    borderRadius: BorderRadius.circular(16),
                  ),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(
                        _working
                            ? Icons.sync_rounded
                            : Icons.info_outline_rounded,
                        size: 19,
                        color: paletteOf(context).accent,
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          _status!,
                          key: const Key('homeostasia-status'),
                          style: theme.textTheme.bodyMedium,
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

