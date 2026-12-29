import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart' show listEquals;
import 'package:flutter/material.dart';

import '../app_error.dart';
import '../letters.dart';
import '../services.dart';
import '../song.dart';
import '../theme.dart';
import 'collection_page.dart';
import 'collection_ref.dart';
import 'common.dart';

const Color _cream = Color(0xFFFFFBE9);
const Color _paper = Color(0xFFFFFDF2);
const Color _ink = Color(0xFF6B4F3A);
const Color _green = Color(0xFF2C8F73);
const TextStyle _text = TextStyle(
  fontFamily: 'Nunito',
  fontWeight: FontWeight.w700,
  fontSize: 19,
  height: 1.55,
  letterSpacing: 0,
  color: _ink,
);

/// Abre una carta (ADR-0062) a pantalla completa, como en Animal Crossing: hay correo en el buzón, se toca, el sobre sale volando y se
/// abre. Con [letter] sale directamente en su papel. Igual que la web: js/views/letter.js, y las medidas y los tiempos, en css/app.css
/// («Cartas»). Si se ha abierto su regalo, devuelve lo que hay que enseñar: el álbum o la lista.
Future<CollectionRef?> openLetterPage(
  BuildContext context,
  AppServices services, {
  SealedLetter? sealed,
  Letter? letter,
}) => Navigator.of(context, rootNavigator: true).push<CollectionRef>(
  MaterialPageRoute(
    fullscreenDialog: true,
    builder: (_) =>
        LetterPage(services: services, sealed: sealed, letter: letter),
  ),
);

/// Lo mismo y, si se abre su regalo, el álbum o la lista.
Future<void> _openLetter(
  BuildContext context,
  AppServices services, {
  SealedLetter? sealed,
  Letter? letter,
}) async {
  final gift = await openLetterPage(
    context,
    services,
    sealed: sealed,
    letter: letter,
  );
  if (gift != null && context.mounted) {
    await openCollection(context, services, gift);
  }
}

/// Cuánto lleva algo que empieza en [from] y acaba en [to] (ms), de 0 a 1, cuando van [now].
double _span(double now, num from, num to, [Curve curve = Curves.ease]) =>
    curve.transform(((now - from) / (to - from)).clamp(0.0, 1.0));

Matrix4 _placed({double dy = 0, double degrees = 0, double x = 1, double? y}) =>
    Matrix4.translationValues(0, dy, 0)
      ..rotateZ(degrees * math.pi / 180)
      ..multiply(Matrix4.diagonal3Values(x, y ?? x, 1));

/// Una postura del buzón o del regalo. [hop] es el salto que dan de vez en cuando; [squash], lo que hace el buzón al tocarlo.
@immutable
class _Pose {
  const _Pose({this.x = 1, this.y = 1, this.lift = 0, this.turn = 0});

  final double x;
  final double y;

  /// Cuánto sube, en partes de su alto.
  final double lift;

  /// En grados.
  final double turn;

  /// Donde el buzón toca el suelo: se dobla y salta desde ahí.
  static const feet = Alignment(0, 0.88);

  static const hop = [
    (0.0, _Pose()),
    (0.04, _Pose(x: 1.05, y: 0.93)),
    (0.09, _Pose(x: 0.98, y: 1.03, lift: -0.07, turn: -5)),
    (0.14, _Pose(turn: 4)),
    (0.18, _Pose(x: 1.03, y: 0.97)),
    (0.24, _Pose()),
    (1.0, _Pose()),
  ];
  static const squash = [
    (0.0, _Pose()),
    (0.3, _Pose(x: 1.1, y: 0.86)),
    (0.6, _Pose(x: 0.95, y: 1.06)),
    (1.0, _Pose()),
  ];

  static Matrix4 at(List<(double, _Pose)> frames, double t, double height) {
    var i = 0;
    while (i < frames.length - 2 && t > frames[i + 1].$1) {
      i += 1;
    }
    final ((from, a), (to, b)) = (frames[i], frames[i + 1]);
    final k = _span(t, from, to);
    double mix(double a, double b) => a + (b - a) * k;
    return _placed(
      dy: mix(a.lift, b.lift) * height,
      degrees: mix(a.turn, b.turn),
      x: mix(a.x, b.x),
      y: mix(a.y, b.y),
    );
  }
}

class LetterPage extends StatefulWidget {
  const LetterPage({
    super.key,
    required this.services,
    this.sealed,
    this.letter,
  }) : assert(sealed != null || letter != null);

  final AppServices services;
  final SealedLetter? sealed;
  final Letter? letter;

  /// Si hay una carta en pantalla.
  static bool get onScreen => _LetterPageState._alive > 0;

  @override
  State<LetterPage> createState() => _LetterPageState();
}

class _LetterPageState extends State<LetterPage> with TickerProviderStateMixin {
  static const _openingMs = 2100;
  static int _alive = 0;

  /// A diez palabras por segundo no lee nadie: si la cierra antes, la ha pasado deprisa.
  static const _msPerWord = 100;

  /// Lo que hay debajo del regalo, o de la firma: la cenefa y el margen.
  static const _belowText = 160.0;

  /// Lo que no para: el salto del buzón y del regalo, y la flecha del bocadillo.
  late final AnimationController _idle;
  late final AnimationController _typing;
  late final AnimationController _opening;
  late final AnimationController _reading;
  late final AnimationController _unwrapping;

  /// Mientras está en marcha no ha dado tiempo a leerla.
  Timer? _skimming;
  final _scroll = ScrollController();
  bool _reachedEnd = false;

  late Letter? _letter = widget.letter;

  /// La foto, descodificada una sola vez: con otros bytes en cada repintado, parpadearía.
  late ImageProvider? _photo = _photoOf(widget.letter);
  String _words = '';
  bool _calm = false;
  bool _started = false;
  bool _busy = false;

  static ImageProvider? _photoOf(Letter? letter) {
    final bytes = letter?.photoBytes;
    return bytes == null ? null : MemoryImage(bytes);
  }

  AnimationController _clock(int ms) => AnimationController(
    vsync: this,
    duration: Duration(milliseconds: ms),
  );

  /// Los milisegundos que lleva un reloj.
  double _ms(AnimationController clock) =>
      clock.value * clock.duration!.inMilliseconds;

  @override
  void initState() {
    super.initState();
    _alive += 1;
    _idle = _clock(2400);
    _typing = _clock(0);
    _opening = _clock(_openingMs);
    _reading = _clock(0);
    _unwrapping = _clock(450);
    _scroll.addListener(_noteEnd);
    if (_letter case final letter?) {
      _reading.value = 1; // al releerla no hay que esperar
      _startReading(letter);
    }
  }

  void _startReading(Letter letter) {
    final words = letter.text.trim().split(RegExp(r'\s+')).length;
    _skimming = Timer(Duration(milliseconds: words * _msPerWord), () {});
  }

  void _noteEnd() {
    if (_scroll.hasClients && _scroll.position.extentAfter < _belowText) {
      _reachedEnd = true;
    }
  }

  /// Al cerrarla: solo deja de estar pendiente en el buzón de Inicio si ha llegado al final y le ha dado tiempo a leerla.
  void _leave() {
    final letter = _letter;
    if (letter == null || _skimming!.isActive) return;
    _noteEnd(); // si cabe entera, no se mueve
    if (_reachedEnd) unawaited(widget.services.letters?.markRead(letter.id));
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _calm = MediaQuery.disableAnimationsOf(context);
    if (_started) return;
    _started = true;
    if (!_calm) unawaited(_idle.repeat());
    if (widget.sealed case final sealed? when _letter == null) {
      _say(
        widget.services.letters!.saved(sealed.id) == null
            ? '¡Tienes una carta! Toca el buzón para abrirla.'
            : 'Tu carta está aquí guardada. Toca el buzón para leerla otra vez.',
      );
    }
  }

  @override
  void dispose() {
    _alive -= 1;
    for (final clock in [_idle, _typing, _opening, _reading, _unwrapping]) {
      clock.dispose();
    }
    _skimming?.cancel();
    _scroll.dispose();
    super.dispose();
  }

  /// Lo dice el bocadillo, letra a letra.
  void _say(String words) {
    _words = words;
    _typing.duration = Duration(milliseconds: 500 + 32 * words.length);
    if (_calm) {
      _typing.value = 1;
    } else {
      unawaited(_typing.forward(from: 0));
    }
  }

  /// El sobre sale volando mientras llega la carta. Si no llega, vuelve al buzón y se puede probar otra vez.
  Future<void> _openMailbox() async {
    if (_busy) return;
    _busy = true;
    final letters = widget.services.letters!;
    unawaited(letters.playSound());
    final flight = _calm ? null : _opening.forward();
    try {
      final letter = await letters.open(widget.sealed!);
      if (!mounted) return;
      _photo = _photoOf(letter);
      if (_photo case final photo?) {
        // Lista para cuando salga la carta.
        unawaited(precacheImage(photo, context, onError: (_, _) {}));
      }
      await flight;
      if (!mounted) return;
      setState(() => _letter = letter);
      _startReading(letter);
      _reading.duration = Duration(
        milliseconds: 1050 + 400 * (letter.paragraphs.length + 3),
      );
      if (_calm) {
        _reading.value = 1;
      } else {
        unawaited(_reading.forward());
      }
    } catch (error) {
      if (!mounted) return;
      if (!_calm) {
        await _opening.animateBack(
          0,
          duration: const Duration(milliseconds: 300),
        );
      }
      if (mounted) setState(() => _say(describeError(error)));
    } finally {
      _busy = false;
    }
  }

  /// Pone el regalo desde el principio, en su orden. Si en la biblioteca hay un álbum con su nombre, el regalo es ese álbum: lo que se
  /// cambie en él le llega también a quien ya abrió la carta. Si no, crea la lista en este teléfono (o usa la que ya se creó).
  Future<void> _openGift(Letter letter) async {
    if (_busy) return;
    _busy = true;
    if (!_calm) await _unwrapping.forward();
    if (!mounted) return;
    CollectionRef? gift;
    await runWithNotice(context, () async {
      final AppServices(:library, :collections, :playback) = widget.services;
      final wanted = letter.songs!;
      await library.ensureLoaded();
      List<Song> available(List<String> ids) => [
        for (final id in ids) ?library.songOrNull(id),
      ];
      var songs = available(wanted.songIds);
      final album = library.folders
          .where((folder) => folder.name == wanted.name)
          .firstOrNull;
      final inAlbum = album == null
          ? const <Song>[]
          : library.songsInFolder(album.id);
      final lists = [
        for (final list in collections.data.playlists)
          if (list.name == wanted.name) list,
      ];
      final made = lists.where(
        (list) => songs.every((song) => list.songIds.contains(song.id)),
      );
      if (inAlbum.isNotEmpty) {
        // Las listas que dejó al abrirlo antes sobran, si nadie las ha tocado.
        for (final ids in [wanted.songIds, ...letter.earlierGifts]) {
          final left = [for (final song in available(ids)) song.id];
          for (final list in lists) {
            if (listEquals(list.songIds, left)) {
              await collections.deletePlaylist(list.id);
            }
          }
        }
        songs = inAlbum;
        gift = FolderRef(album!.id);
      } else if (songs.isEmpty) {
        throw const AppException('La biblioteca no se ha podido cargar.');
      } else if (made.isEmpty) {
        final created = await collections.createPlaylist(wanted.name);
        await collections.editPlaylist(
          created.id,
          name: wanted.name,
          description: wanted.description,
        );
        for (final song in songs) {
          await collections.addSong(created.id, song.id);
        }
        final photo = letter.photoBytes;
        if (photo != null && collections.covers != null) {
          await collections.setPlaylistCover(created.id, photo);
        }
        gift = PlaylistRef(created.id);
      } else {
        gift = PlaylistRef(made.first.id);
      }
      await playback.setShuffle(false);
      if (!mounted) return;
      // El álbum o la lista salen ya; la canción, en cuanto llegue.
      unawaited(
        runWithNotice(
          context,
          () => playback.playAt(songs, 0),
          failurePrefix: 'No se pudo reproducir',
        ),
      );
    }, failurePrefix: 'No se ha podido abrir tu regalo');
    _busy = false;
    if (!mounted) return;
    if (gift != null) {
      Navigator.of(context).pop(gift);
    } else {
      _unwrapping.reset();
    }
  }

  @override
  Widget build(BuildContext context) {
    final letter = _letter;
    return PopScope<CollectionRef>(
      onPopInvokedWithResult: (closed, _) {
        if (closed) _leave();
      },
      child: Scaffold(
        backgroundColor: const Color(0xFF6FC661),
        body: Stack(
          fit: StackFit.expand,
          children: [
            const _Island(),
            // Detrás de la carta, la isla se oscurece.
            AnimatedOpacity(
              opacity: letter == null ? 0 : 1,
              duration: Duration(milliseconds: _calm ? 0 : 300),
              child: const ColoredBox(color: Color(0x8C124A52)),
            ),
            if (letter == null)
              LayoutBuilder(builder: (_, box) => _scene(widget.sealed!, box))
            else
              _sheet(letter),
          ],
        ),
      ),
    );
  }

  Widget _scene(SealedLetter sealed, BoxConstraints box) {
    final BoxConstraints(maxWidth: width, maxHeight: height) = box;
    final padding = MediaQuery.paddingOf(context);
    final mailbox = math.min(230.0, height * 0.3);
    final flying = math.min(300.0, width * 0.74);
    return Stack(
      children: [
        Positioned(
          left: (width - mailbox) / 2,
          bottom: height * 0.27,
          child: _mailbox(mailbox),
        ),
        Positioned(
          left: (width - flying) / 2,
          top: height * 0.34,
          width: flying,
          height: flying * 2 / 3,
          child: IgnorePointer(child: _flyingEnvelope(height)),
        ),
        Positioned(
          left: 16,
          right: 16,
          bottom: math.max(height * 0.05, padding.bottom + 12),
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 560),
              // También se abre tocando el bocadillo: con letra grande en un teléfono pequeño puede tapar el buzón.
              child: GestureDetector(
                onTap: _openMailbox,
                excludeFromSemantics: true,
                child: _speech(sealed.from),
              ),
            ),
          ),
        ),
        Positioned(top: padding.top + 12, right: 12, child: const _Close()),
      ],
    );
  }

  Widget _mailbox(double width) => Semantics(
    container: true,
    button: true,
    label: 'Abrir la carta',
    child: GestureDetector(
      key: const Key('letter-open'),
      behavior: HitTestBehavior.opaque,
      onTap: _openMailbox,
      child: AnimatedBuilder(
        animation: Listenable.merge([_idle, _opening]),
        builder: (context, _) {
          final now = _ms(_opening);
          final height = width * _Mailbox.aspect;
          return Transform(
            alignment: _Pose.feet,
            transform: now > 0
                ? _Pose.at(_Pose.squash, now / 450, height)
                : _Pose.at(_Pose.hop, _idle.value, height),
            child: _Mailbox(
              width: width,
              leaving: _span(now, 0, 200, Curves.easeIn),
            ),
          );
        },
      ),
    ),
  );

  Widget _flyingEnvelope(double height) => AnimatedBuilder(
    animation: _opening,
    builder: (context, _) {
      final now = _ms(_opening);
      final landed = _span(now, 120, 870, const Cubic(0.3, 1.4, 0.6, 1));
      return Opacity(
        opacity: _span(now, 120, 308),
        child: Transform(
          alignment: Alignment.center,
          transform: _placed(
            dy: height * 0.12 * (1 - landed),
            degrees: -14 * (1 - landed),
            x: 0.2 + 0.8 * landed,
          ),
          child: CustomPaint(
            painter: _EnvelopePainter(
              unseal: _span(now, 950, 1170, Curves.easeOut),
              flap: _span(now, 1050, 1500, Curves.easeIn),
              rise: _span(now, 1450, 2050, const Cubic(0.3, 1.3, 0.6, 1)),
              shadow: true,
            ),
          ),
        ),
      );
    },
  );

  Widget _speech(String from) => AnimatedBuilder(
    animation: Listenable.merge([_idle, _typing, _opening]),
    builder: (context, _) {
      final now = _ms(_typing);
      final pop = _span(now, 0, 500, const Cubic(0.34, 1.56, 0.64, 1));
      final away = _span(_ms(_opening), 0, 250, Curves.easeIn);
      final typed = ((now - 450) / 32).floor().clamp(0, _words.length);
      return FractionalTranslation(
        translation: Offset(0, 0.4 * away),
        child: Opacity(
          opacity: (pop * (1 - away)).clamp(0.0, 1.0),
          child: Transform(
            alignment: Alignment.center,
            transform: _placed(
              dy: 30 * (1 - pop),
              x: (0.7 + 0.3 * pop) * (1 - 0.1 * away),
            ),
            child: Stack(
              clipBehavior: Clip.none,
              children: [
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.fromLTRB(32, 34, 32, 38),
                  decoration: const BoxDecoration(
                    color: _cream,
                    borderRadius: BorderRadius.all(Radius.elliptical(52, 46)),
                  ),
                  child: Semantics(
                    liveRegion: true,
                    child: Text.rich(
                      TextSpan(
                        children: [
                          TextSpan(text: _words.substring(0, typed)),
                          // Lo que falta ya ocupa su sitio: el bocadillo no crece mientras se escribe.
                          TextSpan(
                            text: _words.substring(typed),
                            style: const TextStyle(color: Colors.transparent),
                          ),
                        ],
                      ),
                      semanticsLabel: _words,
                      style: _text.copyWith(fontSize: 21, height: 1.45),
                    ),
                  ),
                ),
                if (from.isNotEmpty)
                  Positioned(top: -18, left: 26, right: 34, child: _tag(from)),
                Positioned(
                  left: 0,
                  right: 0,
                  bottom: 14 - 2.5 * (1 - math.cos(_idle.value * 6 * math.pi)),
                  child: const Center(
                    child: CustomPaint(
                      size: Size(22, 13),
                      painter: _ArrowPainter(),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    },
  );

  /// Quién la manda, en su etiqueta.
  Widget _tag(String from) => Align(
    alignment: Alignment.centerLeft,
    child: Transform.rotate(
      angle: -3 * math.pi / 180,
      child: Container(
        padding: const EdgeInsets.fromLTRB(20, 5, 20, 6),
        decoration: const ShapeDecoration(
          color: Color(0xFFFF9F5A),
          shape: StadiumBorder(),
        ),
        child: Text(
          from,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: _text.copyWith(
            fontSize: 18,
            height: 1.35,
            color: const Color(0xFF5A2F10),
          ),
        ),
      ),
    ),
  );

  Widget _sheet(Letter letter) {
    final padding = MediaQuery.paddingOf(context);
    final parts = <Widget>[
      Semantics(
        header: true,
        child: Text(
          letter.to,
          style: _text.copyWith(fontSize: 25, height: 1.25, color: _green),
        ),
      ),
      if (_photo case final photo?) _Snapshot(photo),
      for (final paragraph in letter.paragraphs) Text(paragraph, style: _text),
      if (letter.from.isNotEmpty)
        Text(
          letter.from,
          textAlign: TextAlign.end,
          style: _text.copyWith(fontSize: 22, color: _green),
        ),
      if (letter.songs != null) Center(child: _gift(letter)),
    ];
    return SingleChildScrollView(
      key: const Key('letter-paper'),
      controller: _scroll,
      padding: EdgeInsets.fromLTRB(
        12,
        padding.top + 12,
        12,
        padding.bottom + 40,
      ),
      child: Column(
        spacing: 12,
        children: [
          // Se va hacia arriba con el papel: no tapa lo que se lee.
          const Align(alignment: Alignment.centerRight, child: _Close()),
          _appear(
            0,
            600,
            const Cubic(0.34, 1.56, 0.64, 1),
            shift: 30,
            scale: 0.7,
            Container(
              constraints: const BoxConstraints(maxWidth: 600),
              clipBehavior: Clip.antiAlias,
              decoration: const BoxDecoration(
                color: _paper,
                borderRadius: BorderRadius.all(Radius.circular(30)),
                boxShadow: [
                  BoxShadow(color: Color(0x403C5A50), offset: Offset(0, 10)),
                  BoxShadow(
                    color: Color(0x590A3232),
                    blurRadius: 50,
                    offset: Offset(0, 24),
                  ),
                ],
              ),
              child: Column(
                children: [
                  const _Border(),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(28, 22, 28, 30),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      spacing: 18,
                      children: [
                        for (final (i, part) in parts.indexed)
                          _appear(
                            350 + 400 * i,
                            700,
                            Curves.easeOut,
                            shift: 10,
                            part,
                          ),
                      ],
                    ),
                  ),
                  Transform.flip(flipY: true, child: const _Border()),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  /// Algo de la carta, que aparece a los [from] ms y tarda [length].
  Widget _appear(
    int from,
    int length,
    Curve curve,
    Widget child, {
    required double shift,
    double scale = 1,
  }) => AnimatedBuilder(
    animation: _reading,
    builder: (context, child) {
      final shown = _reading.isCompleted
          ? 1.0
          : _span(_ms(_reading), from, from + length, curve);
      return Opacity(
        opacity: shown.clamp(0.0, 1.0),
        child: Transform(
          alignment: Alignment.topCenter,
          transform: _placed(
            dy: shift * (1 - shown),
            x: scale + (1 - scale) * shown,
          ),
          child: child,
        ),
      );
    },
    child: child,
  );

  Widget _gift(Letter letter) => Semantics(
    container: true,
    button: true,
    child: GestureDetector(
      key: const Key('letter-gift'),
      behavior: HitTestBehavior.opaque,
      onTap: () => _openGift(letter),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          AnimatedBuilder(
            animation: Listenable.merge([_idle, _unwrapping]),
            builder: (context, image) {
              final t = _unwrapping.value;
              final squash = _span(t, 0, 0.4, Curves.easeIn);
              final burst = _span(t, 0.4, 1, Curves.easeIn);
              return Opacity(
                opacity: 1 - burst,
                child: Transform(
                  alignment: const Alignment(0, 0.8),
                  transform: t > 0
                      ? _placed(
                          dy: -22 * burst,
                          x: 1 + 0.18 * squash + 0.32 * burst,
                          y: 1 - 0.2 * squash + 0.7 * burst,
                        )
                      : _Pose.at(_Pose.hop, _idle.value, 112),
                  child: image,
                ),
              );
            },
            child: Image.asset(
              'assets/carta/regalo.webp',
              width: 112,
              height: 112,
              excludeFromSemantics: true,
            ),
          ),
          Container(
            padding: const EdgeInsets.fromLTRB(26, 9, 26, 11),
            decoration: const ShapeDecoration(
              color: Color(0xFFFFD564),
              shape: StadiumBorder(),
              shadows: [
                BoxShadow(color: Color(0xFFE3AE35), offset: Offset(0, 4)),
              ],
            ),
            child: const Text(
              'Abre tu regalo',
              textAlign: TextAlign.center,
              style: _text,
            ),
          ),
        ],
      ),
    ),
  );
}

/// El buzón. Con [mail], el sobre asoma por la ranura y, de 0 a 1 ([leaving]), sale de ella.
class _Mailbox extends StatelessWidget {
  const _Mailbox({required this.width, this.mail = true, this.leaving = 0});

  /// Su alto, en partes de su ancho.
  static const double aspect = 380 / 320;

  final double width;
  final bool mail;
  final double leaving;

  @override
  Widget build(BuildContext context) {
    final height = width * aspect;
    final slot = Size(width * 0.4, height * 0.285);
    final envelope = slot.width * 0.84;
    return SizedBox(
      width: width,
      height: height,
      child: Stack(
        children: [
          Image.asset(
            'assets/carta/buzon.webp',
            width: width,
            height: height,
            filterQuality: FilterQuality.medium,
            excludeFromSemantics: true,
          ),
          if (mail)
            // Justo encima de la ranura: el sobre asoma y lo de abajo no se ve.
            Positioned(
              left: width * 0.3,
              top: height * 0.06,
              width: slot.width,
              height: slot.height,
              child: ClipRect(
                child: Stack(
                  children: [
                    Positioned(
                      left: slot.width * 0.08,
                      bottom:
                          slot.height * -0.26 + leaving * envelope * 2 / 3 * 0.7,
                      child: Transform.rotate(
                        angle: -5 * math.pi / 180,
                        child: Opacity(
                          opacity: 1 - leaving,
                          child: CustomPaint(
                            size: Size(envelope, envelope * 2 / 3),
                            painter: const _EnvelopePainter(),
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// La isla del fondo: ocupa todo el alto y se repite a lo ancho. Mientras se carga el dibujo se ven sus colores.
class _Island extends StatelessWidget {
  const _Island();

  static const _imageHeight = 1600;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (_, box) => DecoratedBox(
      decoration: BoxDecoration(
        gradient: const LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [
            Color(0xFF79D0EE),
            Color(0xFFD8F5F0),
            Color(0xFF4FBFD3),
            Color(0xFF7FDBDD),
            Color(0xFF8BD873),
            Color(0xFF6FC661),
          ],
          stops: [0, 0.52, 0.52, 0.61, 0.61, 1],
        ),
        image: DecorationImage(
          image: ExactAssetImage(
            'assets/carta/escena.webp',
            scale: _imageHeight / box.maxHeight,
          ),
          fit: BoxFit.none,
          repeat: ImageRepeat.repeatX,
          alignment: Alignment.bottomCenter,
        ),
      ),
    ),
  );
}

/// La cenefa del papel.
class _Border extends StatelessWidget {
  const _Border();

  @override
  Widget build(BuildContext context) => const SizedBox(
    width: double.infinity,
    height: 60,
    child: DecoratedBox(
      decoration: BoxDecoration(
        image: DecorationImage(
          image: ExactAssetImage('assets/carta/cenefa.webp', scale: 3),
          fit: BoxFit.none,
          repeat: ImageRepeat.repeatX,
          alignment: Alignment.topCenter,
        ),
      ),
    ),
  );
}

class _Close extends StatelessWidget {
  const _Close();

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: const BoxDecoration(
      color: _cream,
      shape: BoxShape.circle,
      boxShadow: [BoxShadow(color: Color(0x406B4F3A), offset: Offset(0, 3))],
    ),
    child: IconButton(
      tooltip: 'Cerrar',
      color: _ink,
      onPressed: () => Navigator.of(context).pop(),
      icon: const Icon(Icons.close_rounded),
    ),
  );
}

/// La foto, como una instantánea un poco torcida.
class _Snapshot extends StatelessWidget {
  const _Snapshot(this.photo);

  final ImageProvider photo;

  @override
  Widget build(BuildContext context) => Center(
    child: FractionallySizedBox(
      widthFactor: 0.78,
      child: Transform.rotate(
        angle: -2 * math.pi / 180,
        child: Container(
          margin: const EdgeInsets.symmetric(vertical: 6),
          padding: const EdgeInsets.fromLTRB(10, 10, 10, 32),
          decoration: const BoxDecoration(
            color: Colors.white,
            boxShadow: [
              BoxShadow(
                color: Color(0x4D3C5A50),
                blurRadius: 16,
                offset: Offset(0, 6),
              ),
            ],
          ),
          child: Image(
            image: photo,
            fit: BoxFit.fitWidth,
            excludeFromSemantics: true,
            errorBuilder: (_, _, _) => const SizedBox.shrink(),
          ),
        ),
      ),
    ),
  );
}

/// La flecha que invita a seguir.
class _ArrowPainter extends CustomPainter {
  const _ArrowPainter();

  @override
  void paint(Canvas canvas, Size size) => canvas.drawPath(
    Path()..addPolygon([
      Offset.zero,
      Offset(size.width, 0),
      Offset(size.width / 2, size.height),
    ], true),
    Paint()..color = const Color(0xFFF5B73C),
  );

  @override
  bool shouldRepaint(_ArrowPainter old) => false;
}

/// El sobre. De 0 a 1: salta el sello ([unseal]), se levanta la solapa ([flap]) y asoma la carta ([rise]).
class _EnvelopePainter extends CustomPainter {
  const _EnvelopePainter({
    this.unseal = 0,
    this.flap = 0,
    this.rise = 0,
    this.shadow = false,
  });

  final double unseal;
  final double flap;
  final double rise;
  final bool shadow;

  @override
  void paint(Canvas canvas, Size size) {
    final Size(width: w, height: h) = size;
    final whole = RRect.fromRectAndRadius(
      Offset.zero & size,
      Radius.circular(w * 0.04),
    );
    Path shape(List<Offset> corners) => Path()..addPolygon(corners, true);
    Paint shaded(Color top, Color bottom, double y) => Paint()
      ..shader = LinearGradient(
        begin: Alignment.topCenter,
        end: Alignment.bottomCenter,
        colors: [top, bottom],
      ).createShader(Rect.fromLTRB(0, math.min(0, y), w, math.max(1, y)));

    if (shadow) {
      canvas.drawRRect(
        whole.shift(const Offset(0, 14)),
        Paint()
          ..color = const Color(0x591E503C)
          ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 9),
      );
    }
    canvas.drawRRect(whole, Paint()..color = const Color(0xFFEFD9B0));

    void drawFlap() {
      final tip = h * 0.64 * math.cos(math.pi * flap);
      canvas.save();
      if (flap == 0) canvas.clipRRect(whole); // cerrada, con sus esquinas
      canvas
        ..drawPath(
          shape([Offset.zero, Offset(w, 0), Offset(w / 2, tip)]),
          shaded(const Color(0xFFF7DFB4), const Color(0xFFF3D49F), tip),
        )
        ..restore();
    }

    // Levantada queda detrás de la carta; cerrada, delante de todo.
    if (flap > 0.5) drawFlap();
    final sheet = Rect.fromLTRB(
      w * 0.06,
      h * 0.07,
      w * 0.94,
      h * 0.95,
    ).translate(0, -0.56 * 0.88 * h * rise);
    canvas
      ..save()
      ..clipRRect(RRect.fromRectAndRadius(sheet, Radius.circular(w * 0.03)))
      ..drawRect(sheet, Paint()..color = _paper)
      ..drawRect(
        sheet.topLeft & Size(sheet.width, sheet.height * 0.26),
        Paint()..color = const Color(0xFFA5DFC4),
      )
      ..restore()
      ..save()
      ..clipRRect(whole)
      ..drawPath(
        shape([
          Offset.zero,
          Offset(w / 2, h * 0.58),
          Offset(w, 0),
          Offset(w, h),
          Offset(0, h),
        ]),
        shaded(const Color(0xFFFBE9C6), const Color(0xFFFFF6DF), h),
      )
      ..restore();
    if (flap <= 0.5) drawFlap();

    if (unseal >= 1) return;
    final center = Offset(w / 2, h * 0.6);
    final radius = w * 0.095 * (1 + 0.7 * unseal);
    canvas
      ..drawCircle(
        center,
        radius,
        Paint()..color = const Color(0xFFFF7F8E).withValues(alpha: 1 - unseal),
      )
      ..drawPath(
        _heart(radius).shift(center),
        Paint()..color = Colors.white.withValues(alpha: 1 - unseal),
      );
  }

  static Path _heart(double r) => Path()
    ..moveTo(0, r * 0.5)
    ..cubicTo(-r * 1.1, -r * 0.15, -r * 0.48, -r * 0.86, 0, -r * 0.27)
    ..cubicTo(r * 0.48, -r * 0.86, r * 1.1, -r * 0.15, 0, r * 0.5);

  @override
  bool shouldRepaint(_EnvelopePainter old) =>
      old.unseal != unseal ||
      old.flap != flap ||
      old.rise != rise ||
      old.shadow != shadow;
}

/// Las cartas en «Tu biblioteca»: la que hay sin abrir y las ya leídas, que salen directamente en su papel.
class LettersPanel extends StatelessWidget {
  const LettersPanel({super.key, required this.services});

  final AppServices services;

  @override
  Widget build(BuildContext context) {
    final letters = services.letters;
    if (letters == null) return const SizedBox.shrink();
    return ListenableBuilder(
      listenable: letters,
      builder: (context, _) {
        final waiting = letters.waiting;
        return Column(
          children: [
            if (waiting != null)
              _row(
                context,
                Icons.mail_rounded,
                waiting.to,
                'Una carta sin abrir',
                () => _openLetter(context, services, sealed: waiting),
              ),
            for (final letter in letters.opened)
              _row(
                context,
                Icons.drafts_rounded,
                letter.to,
                letter.from.isEmpty ? 'Carta' : 'Carta · ${letter.from}',
                () => _openLetter(context, services, letter: letter),
              ),
          ],
        );
      },
    );
  }

  Widget _row(
    BuildContext context,
    IconData icon,
    String title,
    String subtitle,
    VoidCallback open,
  ) => ListTile(
    leading: Icon(icon, color: const Color(0xFFF7DFB4), size: 32),
    title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis),
    subtitle: Text(subtitle, maxLines: 1, overflow: TextOverflow.ellipsis),
    onTap: open,
  );
}

/// El buzón de Inicio, pequeño: está ahí mientras el teléfono tenga alguna carta. Con alguna por leer, dice cuántas en un globo rojo, el
/// sobre asoma y da saltos; cuenta también la que se cerró sin acabar de leerla. Al tocarlo se abre como la primera vez, para leerla con
/// calma y las veces que haga falta. Leídas todas, abre la última: las demás están en «Tu biblioteca».
class MiniMailbox extends StatelessWidget {
  const MiniMailbox({super.key, required this.services});

  final AppServices services;

  @override
  Widget build(BuildContext context) {
    final letters = services.letters;
    if (letters == null) return const SizedBox.shrink();
    return ListenableBuilder(
      listenable: letters,
      builder: (context, _) {
        final sealed = letters.next;
        if (sealed == null) return const SizedBox.shrink();
        final unread = letters.unread;
        final mailbox = _Mailbox(width: _width, mail: unread > 0);
        return IconButton(
          key: const Key('mini-mailbox'),
          tooltip: switch (unread) {
            0 => 'Tu buzón',
            1 => 'Tu buzón: tienes una carta por leer',
            _ => 'Tu buzón: tienes $unread cartas por leer',
          },
          padding: EdgeInsets.zero,
          onPressed: () => _openLetter(context, services, sealed: sealed),
          icon: Stack(
            clipBehavior: Clip.none,
            children: [
              if (unread == 0 || MediaQuery.disableAnimationsOf(context))
                mailbox
              else
                _Hopping(height: _width * _Mailbox.aspect, child: mailbox),
              if (unread > 0)
                Positioned(top: -7, right: -9, child: _Count(unread)),
            ],
          ),
        );
      },
    );
  }

  static const _width = 38.0;
}

/// Cuántas quedan por leer, como en los iconos del teléfono. No crece con la letra: el buzón ya dice lo mismo en su etiqueta.
class _Count extends StatelessWidget {
  const _Count(this.count);

  final int count;

  @override
  Widget build(BuildContext context) => ExcludeSemantics(
    child: Container(
      key: const Key('mini-mailbox-count'),
      height: 24,
      constraints: const BoxConstraints(minWidth: 24),
      padding: const EdgeInsets.symmetric(horizontal: 5),
      alignment: Alignment.center,
      decoration: ShapeDecoration(
        color: const Color(0xFFD32F2F),
        shape: StadiumBorder(
          side: BorderSide(color: paletteOf(context).background, width: 2),
        ),
      ),
      child: Text(
        '$count',
        textScaler: TextScaler.noScaling,
        style: const TextStyle(
          color: Colors.white,
          fontSize: 14,
          height: 1,
          fontWeight: FontWeight.w800,
        ),
      ),
    ),
  );
}

/// Da un salto de vez en cuando.
class _Hopping extends StatefulWidget {
  const _Hopping({required this.height, required this.child});

  final double height;
  final Widget child;

  @override
  State<_Hopping> createState() => _HoppingState();
}

class _HoppingState extends State<_Hopping>
    with SingleTickerProviderStateMixin {
  late final AnimationController _clock = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 2400),
  )..repeat();

  @override
  void dispose() {
    _clock.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: _clock,
    builder: (_, child) => Transform(
      alignment: _Pose.feet,
      transform: _Pose.at(_Pose.hop, _clock.value, widget.height),
      child: child,
    ),
    child: widget.child,
  );
}
