import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:just_audio/just_audio.dart';
import 'package:path_provider/path_provider.dart';

import 'api_config.dart';
import 'app_error.dart';
import 'local_audio.dart' show kLocalDirName;

/// Una carta sin abrir (ADR-0062): lo que se lee en el sobre. Lo de dentro solo lo da el servidor al abrirla.
@immutable
class SealedLetter {
  const SealedLetter({required this.id, required this.to, this.from = ''});

  final String id;
  final String to;
  final String from;
}

/// El regalo de la carta: una lista de canciones.
@immutable
class LetterSongs {
  const LetterSongs({
    required this.name,
    required this.songIds,
    this.description = '',
  });

  final String name;
  final String description;
  final List<String> songIds;
}

/// Una carta abierta.
@immutable
class Letter {
  const Letter({
    required this.id,
    required this.to,
    required this.text,
    this.from = '',
    this.photo,
    this.songs,
    this.earlierGifts = const [],
  });

  final String id;
  final String to;
  final String from;
  final String text;

  /// Foto como `data:image/…;base64,…`, igual que la manda el servidor.
  final String? photo;
  final LetterSongs? songs;

  /// Lo que traía el regalo las veces que se mandó antes esta misma carta.
  final List<List<String>> earlierGifts;

  /// Metida otra vez en su sobre, para volver a abrirla.
  SealedLetter get sealed => SealedLetter(id: id, to: to, from: from);

  /// Lanza FormatException si falta lo imprescindible.
  factory Letter.fromJson(Map<String, dynamic> json) {
    String text(String key) => json[key] is String ? json[key] as String : '';
    if (text('id').isEmpty || text('text').isEmpty) {
      throw const FormatException('Carta incompleta.');
    }
    final list = json['list'];
    final ids = list is Map<String, dynamic> ? list['songs'] : null;
    final earlier = json['regalosAnteriores'];
    return Letter(
      id: text('id'),
      to: text('to'),
      from: text('from'),
      text: text('text'),
      photo: json['photo'] as String?,
      songs: list is Map<String, dynamic> && ids is List
          ? LetterSongs(
              name: '${list['name']}',
              description: list['description'] is String
                  ? list['description'] as String
                  : '',
              songIds: [for (final id in ids) '$id'],
            )
          : null,
      earlierGifts: [
        if (earlier is List)
          for (final gift in earlier)
            if (gift is List) [for (final id in gift) '$id'],
      ],
    );
  }

  Map<String, dynamic> toJson() => {
    'id': id,
    'to': to,
    'from': from,
    'text': text,
    'photo': photo,
    if (songs case final songs?)
      'list': {
        'name': songs.name,
        'description': songs.description,
        'songs': songs.songIds,
      },
    if (earlierGifts.isNotEmpty) 'regalosAnteriores': earlierGifts,
  };

  /// Esta carta, en el sitio de [copy], que es la misma mandada antes.
  Letter _insteadOf(Letter copy) => Letter(
    id: id,
    to: to,
    from: from,
    text: text,
    photo: photo,
    songs: songs,
    earlierGifts: [
      ...earlierGifts,
      ...copy.earlierGifts,
      ?copy.songs?.songIds,
    ],
  );

  /// Párrafos: una línea en blanco los separa. Igual en la web (`paragraphsOf`).
  List<String> get paragraphs => [
    for (final part in text.split(RegExp(r'\n\s*\n')))
      if (part.trim().isNotEmpty) part.trim(),
  ];

  Uint8List? get photoBytes {
    final data = photo?.split(',');
    if (data == null || data.length != 2) return null;
    try {
      return base64Decode(data.last);
    } on FormatException {
      return null;
    }
  }
}

/// Lo que pide la notificación de una carta (`POST /api/push/aviso`).
enum LetterCall {
  /// Ha llegado con la app delante, y entonces Android no la enseña: sale la carta, si queda alguna por leer.
  arrived,

  /// La han tocado: sale la carta, aunque ya se haya leído.
  tapped,
}

/// El buzón de este teléfono: la carta que espera sin abrir y las ya abiertas, que se quedan guardadas aquí. El servidor sabe para
/// quién es cada una por el modelo del teléfono; aquí no hay cuentas.
class LetterBox extends ChangeNotifier {
  LetterBox({
    required this.client,
    this.base = kWorkerApiBase,
    Future<String?> Function()? model,
    Future<File> Function()? file,
  }) : _model = model ?? _deviceModel,
       _file = file ?? _documentsFile;

  final http.Client client;
  final String base;
  final Future<String?> Function() _model;
  final Future<File> Function() _file;

  static const _timeout = Duration(seconds: 15);

  static Future<String?> _deviceModel() => const MethodChannel(
    'reminiscencia/installer',
  ).invokeMethod<String>('deviceModel');

  static Future<File> _documentsFile() async {
    final docs = await getApplicationDocumentsDirectory();
    return File('${docs.path}/$kLocalDirName/cartas.json');
  }

  /// La notificación que falta por atender. La atiende HomeShell, que la deja otra vez en null.
  final call = ValueNotifier<LetterCall?>(null);

  SealedLetter? _waiting;
  List<Letter> _opened = const [];
  final Set<String> _finished = {};
  bool _loaded = false;

  /// La carta que hay sin abrir, o null.
  SealedLetter? get waiting => _waiting;

  /// Las cartas ya abiertas, la última primero.
  List<Letter> get opened => _opened;

  /// Cuántas quedan por leer: la que está sin abrir y las que se cerraron sin llegar al final.
  int get unread => _pending.length;

  /// La que toca al abrir el buzón: la primera por leer y, si no queda ninguna, la última. Null si no hay cartas.
  SealedLetter? get next => _pending.firstOrNull ?? _opened.firstOrNull?.sealed;

  List<SealedLetter> get _pending => [
    ?_waiting,
    for (final letter in _opened)
      if (!_finished.contains(letter.id)) letter.sealed,
  ];

  /// La carta [id], si ya se ha abierto y está guardada aquí.
  Letter? saved(String id) =>
      opened.where((letter) => letter.id == id).firstOrNull;

  /// Lee las cartas guardadas y pregunta si hay una nueva. Sin red o con el servidor caído no pasa nada: ya se verá la próxima vez.
  Future<SealedLetter?> check() async {
    try {
      await _readOpened();
      final model = await _model();
      if (model == null || model.isEmpty) return _waiting;
      final response = await client
          .get(Uri.parse('$base/api/sobre'), headers: {'X-Modelo': model})
          .timeout(_timeout);
      if (response.statusCode != 200) return _waiting;
      final body = jsonDecode(utf8.decode(response.bodyBytes));
      final sealed = body is Map<String, dynamic> ? body['sobre'] : null;
      _waiting =
          sealed is Map<String, dynamic> &&
              !_opened.any((letter) => letter.id == sealed['id'])
          ? SealedLetter(
              id: '${sealed['id']}',
              to: '${sealed['to']}',
              from: '${sealed['from'] ?? ''}',
            )
          : null;
      notifyListeners();
    } catch (error) {
      debugPrint('cartas: no se ha podido mirar: $error');
    }
    return _waiting;
  }

  /// Abre la carta y la guarda en el teléfono: el servidor solo la da una vez. Si ya se había abierto, es la guardada. Lanza
  /// AppException si no se ha podido.
  Future<Letter> open(SealedLetter sealed) async {
    if (saved(sealed.id) case final letter?) return letter;
    final http.Response response;
    final Object? body;
    try {
      response = await client
          .post(
            Uri.parse('$base/api/sobre/abrir'),
            headers: {
              'Content-Type': 'application/json',
              'X-Modelo': await _model() ?? '',
            },
            body: jsonEncode({'id': sealed.id}),
          )
          .timeout(_timeout);
      body = jsonDecode(utf8.decode(response.bodyBytes));
    } catch (error) {
      debugPrint('cartas: no se ha podido abrir: $error');
      throw const AppException('No hay conexión. Prueba otra vez.');
    }
    if (response.statusCode == 404) {
      _waiting = null;
      notifyListeners();
      throw const AppException('Esta carta ya no está.');
    }
    final content = body is Map<String, dynamic> ? body['carta'] : null;
    if (response.statusCode != 200 || content is! Map<String, dynamic>) {
      throw const AppException(
        'Ahora no se puede abrir. Prueba en un momento.',
      );
    }
    final opened = Letter.fromJson(content);
    _opened = _withoutCopies([
      opened,
      for (final other in _opened)
        if (other.id != opened.id) other,
    ]);
    final letter = _opened.first;
    _waiting = null;
    notifyListeners();
    // Si no se puede guardar, se lee igual.
    try {
      await _writeOpened();
    } catch (error) {
      debugPrint('cartas: no se ha podido guardar: $error');
    }
    return letter;
  }

  /// La misma carta mandada otra vez, con otro id para que vuelva a salir, cuenta como una sola: la última, que va primero.
  static List<Letter> _withoutCopies(List<Letter> letters) {
    final kept = <Letter>[];
    for (final letter in letters) {
      final i = kept.indexWhere((other) => other.text == letter.text);
      if (i < 0) {
        kept.add(letter);
      } else {
        kept[i] = kept[i]._insteadOf(letter);
      }
    }
    return kept;
  }

  /// El sonido de abrirla (scripts/web/generar_carta.mjs). Con un reproductor aparte, que no toca ni la música ni su notificación.
  Future<void> playSound() async {
    AudioPlayer? player;
    try {
      player = AudioPlayer(
        handleInterruptions: false,
        androidApplyAudioAttributes: false,
        handleAudioSessionActivation: false,
      );
      await player.setAsset('assets/carta/carta.mp3').timeout(_timeout);
      await player.play().timeout(_timeout); // acaba cuando deja de sonar
    } catch (error) {
      debugPrint('cartas: no ha sonado: $error');
    } finally {
      await player?.dispose();
    }
  }

  /// La carta [id] se ha leído hasta el final: deja de contar en el buzón.
  Future<void> markRead(String id) async {
    if (saved(id) == null || !_finished.add(id)) return;
    notifyListeners();
    try {
      await _writeOpened();
    } catch (error) {
      debugPrint('cartas: no se ha podido apuntar como leída: $error');
    }
  }

  /// Si lo guardado no se puede leer, cuenta como que no hay cartas: no impide ver una nueva.
  Future<void> _readOpened() async {
    if (_loaded) return;
    _loaded = true;
    try {
      final file = await _file();
      if (!await file.exists()) return;
      final saved = jsonDecode(await file.readAsString());
      if (saved is! Map<String, dynamic>) return;
      if (saved['leidas'] case final List<dynamic> ids) {
        _finished.addAll(ids.whereType<String>());
      }
      final list = saved['cartas'];
      _opened = _withoutCopies([
        if (list is List)
          for (final item in list)
            if (item is Map<String, dynamic>) Letter.fromJson(item),
      ]);
      notifyListeners();
    } catch (error) {
      debugPrint('cartas: no se han podido leer las guardadas: $error');
    }
  }

  Future<void> _writeOpened() async {
    final file = await _file();
    await file.parent.create(recursive: true);
    final temp = File('${file.path}.tmp');
    await temp.writeAsString(
      jsonEncode({
        'version': 1,
        'cartas': [for (final letter in _opened) letter.toJson()],
        'leidas': _finished.toList(),
      }),
      flush: true,
    );
    await temp.rename(file.path);
  }
}
