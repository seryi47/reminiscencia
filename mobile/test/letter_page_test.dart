import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image/image.dart' as img;
import 'package:reminiscencia/app_error.dart';
import 'package:reminiscencia/app_settings.dart';
import 'package:reminiscencia/letters.dart';
import 'package:reminiscencia/services.dart';
import 'package:reminiscencia/song.dart';
import 'package:reminiscencia/update_check.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/fakes.dart';

/// Una carta en la app (ADR-0062): sale sola al abrirla, se toca el buzón y deja la carta y su regalo en «Tu biblioteca».
class FakeLetterBox extends ChangeNotifier implements LetterBox {
  FakeLetterBox(this.letter);

  final Letter letter;
  bool _sealed = true;
  bool _finished = false;
  int checks = 0;
  int sounds = 0;

  @override
  final call = ValueNotifier<LetterCall?>(null);

  /// Si no es null, no se puede abrir.
  AppException? problem;

  @override
  SealedLetter? get waiting => _sealed
      ? SealedLetter(id: letter.id, to: letter.to, from: letter.from)
      : null;

  @override
  List<Letter> get opened => _sealed ? const [] : [letter];

  @override
  Letter? saved(String id) => _sealed ? null : letter;

  @override
  int get unread => _finished ? 0 : 1;

  @override
  SealedLetter? get next => letter.sealed;

  @override
  Future<void> markRead(String id) async {
    _finished = true;
    notifyListeners();
  }

  @override
  Future<SealedLetter?> check() async {
    checks += 1;
    return waiting;
  }

  @override
  Future<Letter> open(SealedLetter sealed) async {
    if (problem case final problem?) throw problem;
    _sealed = false;
    notifyListeners();
    return letter;
  }

  @override
  Future<void> playSound() async => sounds += 1;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

final _photo =
    'data:image/png;base64,${base64Encode(img.encodePng(img.Image(width: 40, height: 40)))}';

Letter _letter({
  String more = '',
  List<List<String>> earlierGifts = const [],
}) => Letter(
  earlierGifts: earlierGifts,
  id: 'uno',
  to: 'Para alguien',
  from: 'De otra persona',
  text: 'Hola.\n\nUna carta de prueba.\n\nAdiós$more',
  photo: _photo,
  songs: const LetterSongs(
    name: 'Tu lista',
    description: 'En orden',
    songIds: ['S4', 'S1', 'S9', 'S2'],
  ),
);

const _greeting = '¡Tienes una carta! Toca el buzón para abrirla.';
const _again = 'Tu carta está aquí guardada. Toca el buzón para leerla otra vez.';
const _hint = 'Tu carta se queda en el buzón de Inicio. Ábrela cuando quieras.';
final _mini = find.byKey(const Key('mini-mailbox'));
final _count = find.byKey(const Key('mini-mailbox-count'));
final _mailbox = find.byKey(const Key('letter-open'));
final _paper = find.byKey(const Key('letter-paper'));
final _gift = find.byKey(const Key('letter-gift'));

void main() {
  final songs = [for (var i = 1; i <= 5; i += 1) fakeSong('S$i')];
  // Sin animaciones: con ellas, el buzón no para de dar saltos y pumpAndSettle no acabaría.
  const calm = AppSettings(reduceMotion: true);

  testWidgets(
    'sale al abrir la app; se toca el buzón, y el regalo crea la lista y la abre',
    (tester) async {
      final letters = FakeLetterBox(_letter());
      final env = buildTestServices(songs: songs, settings: calm);
      await pumpApp(tester, _with(env.services, letters));
      await tester.pumpAndSettle();
      expect(find.text(_greeting), findsOneWidget);
      expect(find.text('De otra persona'), findsOneWidget);
      expect(_paper, findsNothing);
      await expectLater(tester, meetsGuideline(labeledTapTargetGuideline));
      await expectLater(tester, meetsGuideline(androidTapTargetGuideline));

      await tester.tap(_mailbox);
      await tester.pumpAndSettle();
      expect(letters.sounds, 1);
      expect(find.text('Una carta de prueba.'), findsOneWidget);
      expect(
        env.playback.log,
        isEmpty,
        reason: 'la música, cuando abra el regalo',
      );

      await env.services.playback.setShuffle(true);
      await tester.ensureVisible(_gift);
      await tester.pumpAndSettle();
      await expectLater(tester, meetsGuideline(labeledTapTargetGuideline));
      await tester.tap(_gift);
      await tester.pumpAndSettle();
      expect(_paper, findsNothing);
      // En su orden, sin la que ya no está en la biblioteca, y sin aleatorio.
      expect(env.playback.queueOrder, ['S4', 'S1', 'S2']);
      expect(env.playback.nowPlaying.value.songId, 'S4');
      expect(env.playback.nowPlaying.value.shuffle, isFalse);
      final list = env.services.collections.data.playlists.single;
      expect(
        [list.name, list.description, list.songIds],
        [
          'Tu lista',
          'En orden',
          ['S4', 'S1', 'S2'],
        ],
      );
      expect(list.coverFile, isNotNull);
      expect(find.text('Tu lista'), findsWidgets);
      expect(letters.checks, 1);
    },
  );

  testWidgets(
    'cerrada sin abrir no insiste, y se abre desde «Tu biblioteca»; ya leída se puede releer',
    (tester) async {
      final letters = FakeLetterBox(_letter());
      final env = buildTestServices(songs: songs, settings: calm);
      await pumpApp(tester, _with(env.services, letters));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Cerrar'));
      await tester.pumpAndSettle();
      expect(_mailbox, findsNothing);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(letters.checks, 2);
      expect(_mailbox, findsNothing);

      await tester.tap(find.text('Tu biblioteca'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Una carta sin abrir'));
      await tester.pumpAndSettle();
      await tester.tap(_mailbox);
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Cerrar'));
      await tester.pumpAndSettle();
      expect(find.text('Una carta sin abrir'), findsNothing);

      // El regalo, dos veces: una sola lista.
      for (var i = 0; i < 2; i += 1) {
        await tester.tap(find.text('Carta · De otra persona'));
        await tester.pumpAndSettle();
        expect(
          _mailbox,
          findsNothing,
          reason: 'para releerla no hay que abrirla otra vez',
        );
        expect(find.text('Una carta de prueba.'), findsOneWidget);
        await tester.ensureVisible(_gift);
        await tester.pumpAndSettle();
        await tester.tap(_gift);
        await tester.pumpAndSettle();
        await tester.binding.handlePopRoute();
        await tester.pumpAndSettle();
      }
      expect(env.services.collections.data.playlists, hasLength(1));
      expect(letters.sounds, 1);
    },
  );

  testWidgets(
    'en Inicio hay un buzón pequeño que dice cuántas quedan por leer: si la cierra deprisa, la lee desde ahí las veces que quiera',
    (tester) async {
      // Larga, para que no quepa en la pantalla: unas 50 palabras, 5 segundos.
      final letters = FakeLetterBox(
        _letter(more: '\n\nOtro párrafo.' * 22),
      );
      final env = buildTestServices(songs: songs, settings: calm);
      await pumpApp(tester, _with(env.services, letters));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('Cerrar'));
      await tester.pumpAndSettle();
      expect(find.text(_hint), findsOneWidget);
      void one({required bool unread}) {
        expect(
          find.byTooltip(
            unread ? 'Tu buzón: tienes una carta por leer' : 'Tu buzón',
          ),
          findsOneWidget,
        );
        expect(
          find.descendant(of: _count, matching: find.text('1')),
          unread ? findsOneWidget : findsNothing,
        );
      }

      one(unread: true);
      await expectLater(tester, meetsGuideline(labeledTapTargetGuideline));
      await expectLater(tester, meetsGuideline(androidTapTargetGuideline));

      // Sin abrir: es la primera vez, también desde aquí.
      await tester.tap(_mini);
      await tester.pumpAndSettle();
      expect(find.text(_greeting), findsOneWidget);
      await tester.tap(_mailbox);
      await tester.pumpAndSettle();
      expect(find.text('Una carta de prueba.'), findsOneWidget);
      await tester.tap(find.byTooltip('Cerrar'));
      await tester.pumpAndSettle();
      one(unread: true);

      // Se abre igual cada vez, con su sobre y su sonido. Sigue pendiente si la cierra a la mitad, aunque la haya tenido un rato delante,
      // y si baja hasta el final de un tirón; leída entera, ya no.
      Future<void> read({required bool toEnd, required bool slowly}) async {
        await tester.tap(_mini);
        await tester.pumpAndSettle();
        expect(find.text(_again), findsOneWidget);
        expect(_paper, findsNothing);
        final sounds = letters.sounds;
        await tester.tap(_mailbox);
        await tester.pumpAndSettle();
        expect(letters.sounds, sounds + 1);
        expect(find.text('Una carta de prueba.'), findsOneWidget);
        if (toEnd) {
          await tester.ensureVisible(_gift);
          await tester.pump();
        }
        if (slowly) await tester.pump(const Duration(seconds: 6));
        await tester.binding.handlePopRoute();
        await tester.pumpAndSettle();
        expect(_paper, findsNothing);
      }

      await read(toEnd: false, slowly: true);
      one(unread: true);
      await read(toEnd: true, slowly: false);
      one(unread: true);
      await read(toEnd: true, slowly: true);
      one(unread: false);

      // Ya leída, el buzón se queda y el regalo sigue dentro.
      await tester.tap(_mini);
      await tester.pumpAndSettle();
      await tester.tap(_mailbox);
      await tester.pumpAndSettle();
      await tester.ensureVisible(_gift);
      await tester.pumpAndSettle();
      await tester.tap(_gift);
      await tester.pumpAndSettle();
      expect(env.playback.nowPlaying.value.songId, 'S4');
      expect(find.text('Tu lista'), findsWidgets);
    },
  );

  testWidgets(
    'si hay un álbum con el nombre del regalo, el regalo es el álbum, también para quien lo abrió antes',
    (tester) async {
      const album = Folder(id: 'F1', name: 'Tu lista', parentId: null);
      final env = buildTestServices(
        songs: [...songs, fakeSong('S6', folderId: 'F1')],
        folders: const [album],
        settings: calm,
      );
      final lists = env.services.collections;
      Future<void> make(List<String> ids) async {
        final list = await lists.createPlaylist('Tu lista');
        for (final id in ids) {
          await lists.addSong(list.id, id);
        }
      }

      // Lo que dejó el regalo las otras veces, y una lista a la que se le ha añadido una canción: esa no se toca.
      await lists.load();
      await make(['S4', 'S1', 'S2']);
      await make(['S3', 'S5']);
      await make(['S4', 'S1', 'S2', 'S3']);
      final letters = FakeLetterBox(
        _letter(
          earlierGifts: const [
            ['S3', 'S5'],
          ],
        ),
      );
      await pumpApp(tester, _with(env.services, letters));
      await tester.pumpAndSettle();
      await tester.tap(_mailbox);
      await tester.pumpAndSettle();
      await tester.ensureVisible(_gift);
      await tester.pumpAndSettle();
      await tester.tap(_gift);
      await tester.pumpAndSettle();
      expect(_paper, findsNothing);
      expect(env.playback.queueOrder, ['S6']);
      expect(find.textContaining('Álbum · 1 canción'), findsOneWidget);
      expect(lists.data.playlists.single.songIds, ['S4', 'S1', 'S2', 'S3']);
    },
  );

  testWidgets('sin cartas no hay buzón en Inicio, ni aviso', (tester) async {
    final env = buildTestServices(songs: songs, settings: calm);
    await pumpApp(tester, _with(env.services, _NoLetters()));
    await tester.pumpAndSettle();
    expect(_mini, findsNothing);
    expect(find.text(_hint), findsNothing);
    expect(find.byTooltip('Ajustes'), findsOneWidget);
  });

  group('con una versión nueva publicada', () {
    const offer = 'Hay una actualización';
    var asked = 0;
    setUp(() {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      asked = 0;
      updateCheckEnabled = true;
      startupUpdateCheck = () async {
        asked += 1;
        return const UpdateInfo(version: '99.0.0', url: 'https://x/y.apk');
      };
    });
    tearDown(() {
      updateCheckEnabled = false;
      startupUpdateCheck = checkForUpdate;
    });

    testWidgets(
      'sale la carta en vez del aviso, que se ofrece al volver a la app',
      (tester) async {
        final env = buildTestServices(songs: songs, settings: calm);
        await pumpApp(tester, _with(env.services, FakeLetterBox(_letter())));
        await tester.pumpAndSettle();
        expect(find.text(_greeting), findsOneWidget);
        expect(find.text(offer), findsNothing);
        await tester.tap(find.byTooltip('Cerrar'));
        await tester.pumpAndSettle();
        expect(find.text(offer), findsNothing);
        expect(asked, 0);

        tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.inactive,
        );
        tester.binding.handleAppLifecycleStateChanged(
          AppLifecycleState.resumed,
        );
        await tester.pumpAndSettle();
        expect(find.text(offer), findsOneWidget);
        expect(_mailbox, findsNothing);
        await tester.tap(find.text('Ahora no'));
        await tester.pumpAndSettle();
        expect(_count, findsOneWidget);
      },
    );

    testWidgets(
      'si tocan la notificación de la carta con el aviso en pantalla, sale después',
      (tester) async {
        final letters = FakeLetterBox(_letter());
        final env = buildTestServices(songs: songs, settings: calm);
        await letters.open(letters.waiting!);
        await pumpApp(tester, _with(env.services, letters));
        await tester.pumpAndSettle();
        expect(find.text(offer), findsOneWidget);
        letters.call.value = LetterCall.tapped;
        await tester.pumpAndSettle();
        await tester.tap(find.text('Ahora no'));
        await tester.pumpAndSettle();
        expect(find.text(_again), findsOneWidget);
        await tester.tap(find.byTooltip('Cerrar'));
        await tester.pumpAndSettle();
        expect(find.text(offer), findsNothing);
        expect(asked, 1);
      },
    );

    testWidgets('sin carta, el aviso sale al abrir', (tester) async {
      final env = buildTestServices(songs: songs, settings: calm);
      await pumpApp(tester, _with(env.services, _NoLetters()));
      await tester.pumpAndSettle();
      expect(find.text(offer), findsOneWidget);
      expect(asked, 1);
    });
  });

  testWidgets(
    'al tocar su notificación sale siempre: también si ya había salido, si está leída o con la app delante',
    (tester) async {
      final letters = FakeLetterBox(_letter());
      final env = buildTestServices(songs: songs, settings: calm);
      // Con la app cerrada: el toque llega mientras arranca, y otra vez con la carta ya delante.
      letters.call.value = LetterCall.tapped;
      await pumpApp(tester, _with(env.services, letters));
      await tester.pumpAndSettle();
      letters.call.value = null;
      letters.call.value = LetterCall.tapped;
      await tester.pumpAndSettle();
      expect(find.text(_greeting), findsOneWidget);
      Future<void> close() async {
        await tester.tap(find.byTooltip('Cerrar'));
        await tester.pumpAndSettle();
        expect(_mailbox, findsNothing);
        expect(letters.call.value, isNull);
      }

      await close();

      // En segundo plano, ya vista y sin abrir. Volver a la app sin más no la saca; tocarla, sí.
      void comeBack() {
        for (final state in const [
          AppLifecycleState.inactive,
          AppLifecycleState.resumed,
        ]) {
          tester.binding.handleAppLifecycleStateChanged(state);
        }
      }

      comeBack();
      await tester.pumpAndSettle();
      expect(_mailbox, findsNothing);
      letters.call.value = LetterCall.tapped;
      comeBack();
      await tester.pumpAndSettle();
      expect(find.text(_greeting), findsOneWidget);
      await tester.tap(_mailbox);
      await tester.pumpAndSettle();
      await close();

      // Llega con la app delante: sale, porque queda por leer.
      letters.call.value = LetterCall.arrived;
      await tester.pumpAndSettle();
      expect(find.text(_again), findsOneWidget);
      await close();
      await letters.markRead('uno');
      letters.call.value = LetterCall.arrived;
      await tester.pumpAndSettle();
      expect(_mailbox, findsNothing, reason: 'ya leída, no interrumpe');
      letters.call.value = LetterCall.tapped;
      await tester.pumpAndSettle();
      expect(find.text(_again), findsOneWidget);
      await close();

      // La tiene abierta desde el buzón: no sale otra encima.
      await tester.tap(_mini);
      await tester.pumpAndSettle();
      letters.call.value = LetterCall.tapped;
      await tester.pumpAndSettle();
      await close();
    },
  );

  testWidgets(
    'si no llega, el sobre vuelve al buzón, dice qué pasa y se puede probar otra vez',
    (tester) async {
      final letters = FakeLetterBox(_letter())
        ..problem = const AppException('No hay conexión. Prueba otra vez.');
      final env = buildTestServices(songs: songs);
      await pumpApp(tester, _with(env.services, letters));
      await tester.pump(const Duration(seconds: 1));
      await tester.tap(_mailbox);
      for (var i = 0; i < 8; i += 1) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(find.text('No hay conexión. Prueba otra vez.'), findsOneWidget);
      expect(_paper, findsNothing);

      letters.problem = null;
      await tester.tap(_mailbox);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 2000));
      expect(_paper, findsNothing, reason: 'todavía se está abriendo');
      await tester.pump(const Duration(milliseconds: 200));
      await tester.pump(const Duration(seconds: 1));
      expect(find.text('Una carta de prueba.'), findsOneWidget);
    },
  );

  testWidgets('cabe con letra grande en un teléfono pequeño, y tumbado', (
    tester,
  ) async {
    addTearDown(tester.view.reset);
    for (final size in const [Size(320, 568), Size(740, 340)]) {
      tester.view
        ..physicalSize = size
        ..devicePixelRatio = 1;
      final env = buildTestServices(
        songs: songs,
        settings: const AppSettings(textScale: 1.3, reduceMotion: true),
      );
      await pumpApp(tester, _with(env.services, FakeLetterBox(_letter())));
      await tester.pumpAndSettle();
      final bubble = tester.getRect(find.text(_greeting));
      expect(
        bubble.top >= 0 && bubble.bottom <= size.height,
        isTrue,
        reason: '$size $bubble',
      );
      // El bocadillo tapa casi todo el buzón, pero también vale tocarlo a él.
      await tester.tap(find.text(_greeting));
      await tester.pumpAndSettle();
      expect(_paper, findsOneWidget, reason: '$size');
      await tester.ensureVisible(_gift);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
    }
  });
}

class _NoLetters extends FakeLetterBox {
  _NoLetters() : super(_letter());

  @override
  SealedLetter? get waiting => null;

  @override
  List<Letter> get opened => const [];

  @override
  int get unread => 0;

  @override
  SealedLetter? get next => null;
}

AppServices _with(AppServices services, LetterBox letters) => AppServices(
  library: services.library,
  playback: services.playback,
  collections: services.collections,
  settings: services.settings,
  covers: services.covers,
  letters: letters,
);
