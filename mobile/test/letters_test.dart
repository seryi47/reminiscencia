import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:reminiscencia/app_error.dart';
import 'package:reminiscencia/letters.dart';

/// El buzón del teléfono (ADR-0062) contra un servidor falso con el contrato de worker/src/letters.js.
const _sealed = {'id': 'uno', 'to': 'Para alguien', 'from': 'De otra persona'};
const _content = {
  'id': 'uno',
  'to': 'Para alguien',
  'from': 'De otra persona',
  'text': 'Hola, señor.\n\nUna línea\ny la siguiente.\n \n\nFirma\n',
  'photo': 'data:image/png;base64,AQID',
  'list': {
    'name': 'Tu lista',
    'description': 'En orden',
    'songs': ['S2', 'S1'],
  },
};

void main() {
  late Directory dir;
  late List<http.Request> requests;
  Map<String, Object?>? waiting;

  setUp(() async {
    dir = await Directory.systemTemp.createTemp('cartas');
    requests = [];
    waiting = _sealed;
  });
  tearDown(() => dir.delete(recursive: true));

  http.Response json(int status, Object body) => http.Response.bytes(
    utf8.encode(jsonEncode(body)),
    status,
    headers: {'content-type': 'application/json; charset=utf-8'},
  );

  LetterBox box({
    String? model = 'Telefono-1',
    Future<http.Response> Function(http.Request)? answer,
  }) => LetterBox(
    base: 'https://servidor.prueba',
    model: () async => model,
    file: () async => File('${dir.path}/dentro/cartas.json'),
    client: MockClient((request) async {
      requests.add(request);
      if (answer != null) return answer(request);
      return request.method == 'GET'
          ? json(200, {'ok': true, 'sobre': waiting})
          : json(200, {'ok': true, 'carta': _content});
    }),
  );

  Matcher says(String message) =>
      throwsA(isA<AppException>().having((e) => e.message, 'mensaje', message));

  test('pregunta con el modelo del teléfono y enseña el sobre', () async {
    final letters = box();
    final sealed = await letters.check();
    expect(requests.single.url.toString(), 'https://servidor.prueba/api/sobre');
    expect(requests.single.headers['X-Modelo'], 'Telefono-1');
    expect(
      [sealed!.id, sealed.to, sealed.from],
      ['uno', 'Para alguien', 'De otra persona'],
    );
    expect(letters.waiting, same(sealed));
    waiting = null;
    expect(
      await letters.check(),
      isNull,
      reason: 'si se retira, deja de estar',
    );
  });

  test('abierta, se queda en el teléfono y no vuelve a esperar', () async {
    final letters = box();
    final letter = await letters.open((await letters.check())!);
    expect(
      requests.last.url.toString(),
      'https://servidor.prueba/api/sobre/abrir',
    );
    expect(requests.last.headers['X-Modelo'], 'Telefono-1');
    expect(jsonDecode(requests.last.body), {'id': 'uno'});
    expect(letter.paragraphs, [
      'Hola, señor.',
      'Una línea\ny la siguiente.',
      'Firma',
    ]);
    expect(letter.photoBytes, [1, 2, 3]);
    expect(letters.waiting, isNull);

    // Otro día: se lee del fichero, aunque el servidor la siga ofreciendo o no haya red.
    final later = box();
    expect(await later.check(), isNull);
    final saved = later.opened.single;
    expect(
      [saved.id, saved.from, saved.text, saved.photo],
      ['uno', 'De otra persona', _content['text'], _content['photo']],
    );
    expect(
      [saved.songs!.name, saved.songs!.description],
      ['Tu lista', 'En orden'],
    );
    expect(saved.songs!.songIds, ['S2', 'S1']);

    final offline = box(
      answer: (_) async => throw const SocketException('sin red'),
    );
    expect(await offline.check(), isNull);
    expect(offline.opened.single.id, 'uno');
  });

  test('la ya abierta se puede volver a abrir desde el buzón, sin pedirla otra vez', () async {
    final letters = box();
    final letter = await letters.open((await letters.check())!);
    requests.clear();
    expect(await letters.open(letter.sealed), same(letter));
    expect(requests, isEmpty, reason: 'el servidor solo la da una vez');
    expect(letters.saved('uno'), same(letter));
    expect(letters.saved('otra'), isNull);
  });

  test('la misma carta mandada otra vez sustituye a la anterior', () async {
    Map<String, Object?> content = _content;
    final letters = box(
      answer: (request) async => request.method == 'GET'
          ? json(200, {'ok': true, 'sobre': content})
          : json(200, {'ok': true, 'carta': content}),
    );
    await letters.open((await letters.check())!);
    content = {
      ..._content,
      'id': 'dos',
      'list': {
        'name': 'Tu lista',
        'songs': ['S3'],
      },
    };
    final again = await letters.open((await letters.check())!);
    expect(letters.opened, [again]);
    expect([again.id, again.songs!.songIds, again.earlierGifts], [
      'dos',
      ['S3'],
      [
        ['S2', 'S1'],
      ],
    ]);
    final later = box();
    await later.check();
    expect(later.saved('dos')!.earlierGifts, again.earlierGifts);
    content = {..._content, 'id': 'tres', 'text': 'Otra cosa.'};
    await letters.open((await letters.check())!);
    expect([for (final letter in letters.opened) letter.id], ['tres', 'dos']);
  });

  test('cuenta las que quedan por leer, también al volver a abrir la app', () async {
    final letters = box();
    expect([letters.unread, letters.next], [0, null]);
    await letters.markRead('uno');
    expect(letters.unread, 0, reason: 'no hay ninguna carta «uno» todavía');

    var changes = 0;
    letters.addListener(() => changes += 1);
    final sealed = (await letters.check())!;
    expect(letters.unread, 1);
    expect(letters.next, same(sealed));
    await letters.markRead('uno');
    expect(letters.unread, 1, reason: 'sin abrirla no se puede haber leído');

    // Abierta y cerrada deprisa: sigue pendiente, hoy y otro día.
    await letters.open(sealed);
    expect([letters.unread, letters.next!.id], [1, 'uno']);
    final later = box();
    await later.check();
    expect([later.unread, later.next!.id], [1, 'uno']);

    // Con otra esperando, la primera es esa.
    waiting = {..._sealed, 'id': 'dos'};
    await later.check();
    expect([later.unread, later.next!.id], [2, 'dos']);
    waiting = _sealed;
    await later.check();

    changes = 0;
    await letters.markRead('uno');
    await letters.markRead('uno');
    expect(changes, 1);
    expect([letters.unread, letters.next!.id], [0, 'uno']);
    final lastly = box();
    await lastly.check();
    expect([lastly.unread, lastly.next!.id], [0, 'uno']);
    expect(lastly.opened.single.text, _content['text']);
  });

  test('las que guardó una versión anterior cuentan como por leer, y las copias, una vez', () async {
    await Directory('${dir.path}/dentro').create();
    await File('${dir.path}/dentro/cartas.json').writeAsString(
      jsonEncode({
        'version': 1,
        'cartas': [
          _content,
          {..._content, 'id': 'cero'},
        ],
      }),
    );
    final letters = box();
    expect(await letters.check(), isNull);
    expect([letters.unread, letters.opened.single.id], [1, 'uno']);
  });

  test('si no se puede abrir, dice por qué y sigue esperando', () async {
    http.Response? next;
    final letters = box(
      answer: (request) async => request.method == 'GET'
          ? json(200, {'ok': true, 'sobre': _sealed})
          : next ?? (throw const SocketException('sin red')),
    );
    final sealed = (await letters.check())!;
    await expectLater(
      letters.open(sealed),
      says('No hay conexión. Prueba otra vez.'),
    );
    next = json(500, {'ok': false, 'error': 'Falta el bucket privado.'});
    await expectLater(
      letters.open(sealed),
      says('Ahora no se puede abrir. Prueba en un momento.'),
    );
    expect(letters.waiting, same(sealed));
    expect(letters.opened, isEmpty);

    next = json(404, {'ok': false, 'error': 'Esta carta ya no está.'});
    await expectLater(letters.open(sealed), says('Esta carta ya no está.'));
    expect(letters.waiting, isNull);
  });

  test('sin red, con el servidor caído o sin modelo no pasa nada', () async {
    final offline = box(
      answer: (_) async => throw const SocketException('sin red'),
    );
    expect(await offline.check(), isNull);
    final down = box(answer: (_) async => http.Response('<html>', 502));
    expect(await down.check(), isNull);
    requests.clear();
    expect(await box(model: null).check(), isNull);
    expect(requests, isEmpty);
  });

  test('un fichero dañado no impide ver una carta nueva', () async {
    await Directory('${dir.path}/dentro').create();
    await File(
      '${dir.path}/dentro/cartas.json',
    ).writeAsString('{"cartas": [{"id": "roto"}]');
    expect((await box().check())?.id, 'uno');
  });
}
