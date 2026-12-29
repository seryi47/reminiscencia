import 'dart:async';

import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../layout.dart';
import '../letters.dart';
import '../pending_edits.dart';
import '../services.dart';
import '../theme.dart';
import '../update_check.dart';
import '../upload_tracker.dart';
import 'youtube_results.dart';
import 'collection_page.dart';
import 'common.dart';
import 'home_page.dart';
import 'letter_page.dart';
import 'library_page.dart';
import 'pending_edits_panel.dart';
import 'player.dart';
import 'search_page.dart';
import 'update_flow.dart';

/// Pestañas de la app. No hay perfiles, cuentas ni modos: la app abre siempre en Inicio.
enum AppTab { home, search, library }

/// Estructura con la de Spotify: cada pestaña tiene su propia pila de páginas, el minirreproductor
/// va encima de la barra inferior y las páginas de álbum o lista se abren sin taparlos.
/// A partir de 720 dp la barra inferior pasa a ser una navegación lateral.
class HomeShell extends StatefulWidget {
  const HomeShell({super.key, required this.services});

  final AppServices services;

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  AppTab _tab = AppTab.home;
  final Map<AppTab, GlobalKey<NavigatorState>> _navigators = {
    for (final tab in AppTab.values) tab: GlobalKey<NavigatorState>(),
  };
  late final AppLifecycleListener _lifecycle;
  StreamSubscription<UploadNotice>? _notices;
  StreamSubscription<PendingEditNotice>? _editNotices;


  static const _dismissedUpdateKey = 'dismissed_update_version';
  static const _lastUpdateCheckKey = 'last_update_check_ms';

  /// Intervalo mínimo entre chequeos automáticos (arranque + reanudación en primer plano). Por debajo de esto,
  /// `onResume` no vuelve a pedir a GitHub. El botón manual de Ajustes lo ignora.
  static const _resumeCheckInterval = Duration(minutes: 15);
  bool _greeting = false;

  /// La carta que ya ha salido sola: no vuelve a salir hasta abrir la app otra vez. En el buzón de Inicio sigue estando.
  String? _letterShown;

  /// Al arrancar: si hay una APK más nueva publicada (ADR-0047), lo ofrece una vez. Silencioso si no hay red o no hay
  /// actualización; no vuelve a preguntar por una versión que el usuario ya decidió saltarse.
  Future<void> _checkForUpdate() async {
    if (!updateCheckEnabled) return;
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setInt(_lastUpdateCheckKey, DateTime.now().millisecondsSinceEpoch);
    } catch (_) {
      // Sin preferencias, el throttle de onResume se saltará; no bloquea el flujo.
    }
    final info = await startupUpdateCheck();
    if (info == null || !mounted) return;
    try {
      final prefs = await SharedPreferences.getInstance();
      if (prefs.getString(_dismissedUpdateKey) == info.version) return;
    } catch (_) {
      // Sin preferencias disponibles: se muestra igual.
    }
    if (!mounted) return;
    final installed = await promptAndInstallUpdate(context, info);
    if (installed) return;
    // «Ahora no» (o fallo del flujo): se recuerda esta versión para no insistir hasta que haya otra más nueva.
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_dismissedUpdateKey, info.version);
    } catch (_) {
      // Sin preferencias, simplemente volverá a preguntar en el siguiente arranque.
    }
  }

  /// Al abrir la app y al volver a ella: si hay una carta esperando, sale ella (ADR-0062), y la versión nueva se ofrece la próxima vez.
  /// Sin carta, se ofrece la versión nueva. Si han tocado su notificación, sale la carta aunque ya haya salido o esté leída.
  Future<void> _greet(Future<void> Function() checkForUpdate) async {
    if (_greeting) return;
    _greeting = true;
    final letters = widget.services.letters;
    try {
      do {
        final sealed = await letters?.check();
        final wanted = switch (letters?.call.value) {
          _ when LetterPage.onScreen => null, // la ha abierto desde el buzón
          LetterCall.tapped => letters!.next,
          LetterCall.arrived when letters!.unread > 0 => letters.next,
          _ => sealed?.id == _letterShown ? null : sealed,
        };
        if (wanted != null) await _showLetter(wanted);
        letters?.call.value = null; // atendida: la tiene delante, la acaba de ver o no hay carta
        if (wanted == null && !LetterPage.onScreen) await checkForUpdate();
        // Si llega mientras se ofrece la versión nueva, la carta sale después.
      } while (letters?.call.value != null);
    } finally {
      _greeting = false;
    }
  }

  void _onLetterCall() {
    if (widget.services.letters!.call.value == null) return;
    unawaited(_greet(_maybeCheckForUpdateOnResume));
  }

  Future<void> _showLetter(SealedLetter sealed) async {
    if (!mounted) return;
    _letterShown = sealed.id;
    final letters = widget.services.letters!;
    final gift = await openLetterPage(context, widget.services, sealed: sealed);
    if (!mounted) return;
    if (gift == null) {
      // Por si la ha cerrado deprisa, sin abrirla o sin acabar de leerla: que sepa dónde está.
      if (letters.waiting?.id == sealed.id || letters.saved(sealed.id) != null) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text(
              'Tu carta se queda en el buzón de Inicio. Ábrela cuando quieras.',
            ),
          ),
        );
      }
      return;
    }
    // El regalo de la carta se abre en «Tu biblioteca», donde se queda.
    setState(() => _tab = AppTab.library);
    final navigator = _navigators[AppTab.library]!.currentState!;
    navigator.popUntil((route) => route.isFirst);
    unawaited(
      openCollection(navigator.context, widget.services, gift),
    );
  }

  @override
  void initState() {
    super.initState();
    final library = widget.services.library;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      // 2026-12-22: ESPERAMOS a que cargue el catálogo antes de reanudar las descargas de YouTube pendientes.
      // `restore` filtra los pending cuya canción ya está en el catálogo o en la cola de subidas (fix del
      // duplicado «Pizza Music» + «Publicándose…»). Si disparáramos restore sin catálogo cargado, el filtro
      // no vería nada y se relanzarían descargas ya publicadas.
      unawaited(() async {
        await library.ensureLoaded();
        if (!mounted) return;
        await youtubeDownloads.restore(widget.services);
      }());
      // Mira si hay una APK más nueva publicada y, si la hay, lo ofrece (ADR-0047). No bloquea ni fuerza nada.
      unawaited(_greet(_checkForUpdate));
    });
    // La biblioteca se sincroniza al volver a primer plano (si pasó un tiempo). Al salir de la app se para la
    // conversión y la comprobación de lo que se está publicando; al volver, se comprueba enseguida.
    final state = WidgetsBinding.instance.lifecycleState;
    final foreground = state == null || state == AppLifecycleState.resumed;
    library.uploads.setForeground(foreground);
    library.edits.setForeground(foreground);
    _lifecycle = AppLifecycleListener(
      onResume: () {
        library.resumeUploads();
        library.syncIfStale();
        // Reanuda las descargas de YouTube que se pausaron al ir a segundo plano (ADR-0046).
        youtubeDownloads.resume(widget.services);
        // Mira si hay versión más nueva también al VOLVER a primer plano (2026-12-22, bug del user «1.4.61
        // tarda en aparecer»). Antes solo se chequeaba en `initState`, así que si el teléfono mantenía la
        // app viva en segundo plano durante días, el aviso de actualización no salía. Throttle de 15 min
        // para no gastar la cuota de 60/h/IP de la API de GitHub.
        unawaited(_greet(_maybeCheckForUpdateOnResume));
      },
      onPause: () {
        library.pauseImport();
        // 2026-12-20: antes llamábamos `youtubeDownloads.suspend()` al pasar a segundo plano para
        // ahorrar batería/datos, pero el user quiere que las descargas CONTINÚEN con la pantalla
        // apagada. Ahora solo pausamos el importador de la biblioteca (`library.pauseImport()`,
        // que es la reindexación sin red); las descargas de YouTube siguen su curso bajo el
        // WakeLock + Foreground Service del AudioService.
      },
    );
    widget.services.letters?.call.addListener(_onLetterCall);
    // Aviso en cualquier pestaña cuando se publica una subida.
    _notices = library.uploads.notices.listen(_showNotice);
    // Aviso cuando un cambio enviado llega a todos o no se ha podido guardar (ADR-0027).
    _editNotices = library.edits.notices.listen((notice) {
      if (mounted) showPendingEditNotice(context, widget.services, notice);
    });
  }

  /// Lanzado desde `onResume`. Respeta `_resumeCheckInterval`; de que no haya dos a la vez se ocupa [_greet].
  Future<void> _maybeCheckForUpdateOnResume() async {
    if (!updateCheckEnabled) return;
    try {
      final prefs = await SharedPreferences.getInstance();
      final lastMs = prefs.getInt(_lastUpdateCheckKey) ?? 0;
      final age = DateTime.now().millisecondsSinceEpoch - lastMs;
      if (age >= 0 && age < _resumeCheckInterval.inMilliseconds) return;
    } catch (_) {
      // Sin preferencias: hacemos el chequeo igual.
    }
    await _checkForUpdate();
  }

  void _showNotice(UploadNotice notice) {
    if (!mounted) return;
    final library = widget.services.library;
    final messenger = ScaffoldMessenger.of(context);
    // Un aviso cada vez: el nuevo sustituye al anterior (sin apilar ni duplicar). Se puede descartar deslizando a un lado.
    messenger.clearSnackBars();
    messenger.showSnackBar(
      SnackBar(
        content: Text(notice.message),
        dismissDirection: DismissDirection.horizontal,
        action: SnackBarAction(
          label: 'Reproducir',
          onPressed: () => runWithNotice(
            context,
            () => library.playUpload(notice.key),
            failurePrefix: 'No se pudo reproducir',
          ),
        ),
      ),
    );
  }

  @override
  void dispose() {
    widget.services.letters?.call.removeListener(_onLetterCall);
    _notices?.cancel();
    _editNotices?.cancel();
    _lifecycle.dispose();
    super.dispose();
  }

  void _select(int index) {
    final tab = AppTab.values[index];
    if (tab == _tab) {
      // Volver a tocar la pestaña activa vuelve a su página principal.
      _navigators[tab]!.currentState?.popUntil((route) => route.isFirst);
      return;
    }
    setState(() => _tab = tab);
  }

  Widget _root(BuildContext context, AppTab tab) {
    final services = widget.services;
    // Fondo opaco: durante las transiciones de página no se ve lo que hay debajo.
    return Material(
      color: paletteOf(context).background,
      child: switch (tab) {
        AppTab.home => HomePage(services: services),
        AppTab.search => SearchPage(services: services),
        AppTab.library => LibraryPage(services: services),
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final palette = paletteOf(context);
    final tabs = IndexedStack(
      index: _tab.index,
      children: [
        for (final tab in AppTab.values)
          TickerMode(
            enabled: tab == _tab,
            child: ExcludeSemantics(
              excluding: tab != _tab,
              child: NavigatorPopHandler(
                enabled: tab == _tab,
                onPopWithResult: (_) =>
                    _navigators[tab]!.currentState?.maybePop(),
                child: Navigator(
                  key: _navigators[tab],
                  onGenerateRoute: (settings) => MaterialPageRoute<void>(
                    settings: settings,
                    builder: (context) => _root(context, tab),
                  ),
                ),
              ),
            ),
          ),
      ],
    );
    final miniPlayer = MiniPlayer(services: widget.services);
    return LayoutBuilder(
      builder: (context, constraints) {
        if (isTabletWidth(constraints.maxWidth)) {
          return Scaffold(
            backgroundColor: palette.black,
            body: SafeArea(
              child: Row(
                children: [
                  NavigationRail(
                    selectedIndex: _tab.index,
                    labelType: NavigationRailLabelType.all,
                    minWidth: kTabletRailWidth,
                    onDestinationSelected: _select,
                    destinations: [
                      for (final tab in AppTab.values)
                        NavigationRailDestination(
                          icon: Icon(_meta(tab).icon),
                          selectedIcon: Icon(_meta(tab).selectedIcon),
                          label: Text(_meta(tab).label),
                        ),
                    ],
                  ),
                  Expanded(
                    child: Column(
                      children: [
                        Expanded(
                          child: ClipRRect(
                            borderRadius: BorderRadius.circular(8),
                            child: ColoredBox(
                              color: palette.background,
                              child: tabs,
                            ),
                          ),
                        ),
                        const SizedBox(height: 8),
                        miniPlayer,
                      ],
                    ),
                  ),
                ],
              ),
            ),
          );
        }
        return Scaffold(
          backgroundColor: palette.background,
          body: tabs,
          // 2026-12-25: retirado el FAB de «Reconocer canción» del shell a petición del usuario.
          // La lógica de reconocimiento (`openRecognizeSheet`, `MusicRecognizer`, mic_capture, D1, Workers AI)
          // sigue intacta en el repo — basta volver a añadir el FloatingActionButton o re-exponerlo desde otro
          // sitio (p. ej. un item de menú en Ajustes) para recuperarlo sin tocar nada del backend.
          bottomNavigationBar: DecoratedBox(
            decoration: BoxDecoration(
              gradient: LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: [palette.background, palette.black],
              ),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                miniPlayer,
                NavigationBar(
                  selectedIndex: _tab.index,
                  onDestinationSelected: _select,
                  backgroundColor: Colors.transparent,
                  surfaceTintColor: Colors.transparent,
                  indicatorColor: Colors.transparent,
                  elevation: 0,
                  height: 64,
                  labelTextStyle: WidgetStateProperty.resolveWith(
                    (states) =>
                        Theme.of(context).textTheme.labelMedium?.copyWith(
                          color: states.contains(WidgetState.selected)
                              ? palette.ink
                              : palette.inkMuted,
                        ),
                  ),
                  destinations: [
                    for (final tab in AppTab.values)
                      NavigationDestination(
                        icon: Icon(_meta(tab).icon, color: palette.inkMuted),
                        selectedIcon: Icon(
                          _meta(tab).selectedIcon,
                          color: palette.ink,
                        ),
                        label: _meta(tab).label,
                      ),
                  ],
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  static ({String label, IconData icon, IconData selectedIcon}) _meta(
    AppTab tab,
  ) => switch (tab) {
    AppTab.home => (
      label: 'Inicio',
      icon: Icons.home_outlined,
      selectedIcon: Icons.home_rounded,
    ),
    AppTab.search => (
      label: 'Buscar',
      icon: Icons.search_rounded,
      selectedIcon: Icons.manage_search_rounded,
    ),
    AppTab.library => (
      label: 'Tu biblioteca',
      icon: Icons.library_music_outlined,
      selectedIcon: Icons.library_music_rounded,
    ),
  };
}
