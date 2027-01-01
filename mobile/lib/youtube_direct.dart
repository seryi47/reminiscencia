import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:http/http.dart' as http;

import 'app_error.dart';
import 'youtube_cancellation.dart';

/// Con qué reproductor se presenta la app ante YouTube.
class YoutubeIdentity {
  const YoutubeIdentity({
    required this.client,
    required this.number,
    this.player = const {},
  });

  /// La que describe [json], o null si no describe ninguna.
  static YoutubeIdentity? parse(Object? json) {
    if (json is! Map<String, Object?>) return null;
    final client = json['client'];
    final number = json['number'];
    final player = json['player'] ?? const <String, Object?>{};
    if (client is! Map<String, Object?> ||
        number is! int ||
        player is! Map<String, Object?>) {
      return null;
    }
    for (final field in const ['clientName', 'clientVersion', 'userAgent']) {
      if (client[field] is! String) return null;
    }
    return YoutubeIdentity(client: client, number: number, player: player);
  }

  /// Los datos del reproductor, con los nombres que les da YouTube.
  final Map<String, Object?> client;

  /// El número de ese reproductor (`X-YouTube-Client-Name`).
  final int number;

  /// Lo que pida de más al preguntar por un vídeo.
  final Map<String, Object?> player;

  String get version => client['clientVersion']! as String;
  String get agent => client['userAgent']! as String;

  bool sameAs(YoutubeIdentity other) =>
      jsonEncode([client, number, player]) ==
      jsonEncode([other.client, other.number, other.player]);
}

/// La que lleva la app: el reproductor de las gafas de Apple. Da el audio sin tener que ejecutar el JavaScript de YouTube y sin
/// token. Si deja de servir, se publica otra en `frontend/web/youtube-app.json` y no hace falta una APK nueva.
const YoutubeIdentity kYoutubeIdentity = YoutubeIdentity(
  client: {
    'clientName': 'VISIONOS',
    'clientVersion': '1.02',
    'deviceMake': 'Apple',
    'deviceModel': 'RealityDevice17,1',
    'osName': 'visionOS',
    'osVersion': '26.5.23O471',
    'userAgent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
  },
  number: 101,
);

/// El audio de un vídeo, tal como lo ofrece YouTube.
class YoutubeAudio {
  const YoutubeAudio({
    required this.uri,
    required this.type,
    required this.bytes,
    required this.duration,
  });

  /// El mejor de los que trae la respuesta [answer], o null si no trae ninguno que se pueda bajar entero. Con [like], el mismo que ese,
  /// para seguir con una descarga a medias.
  static YoutubeAudio? best(Map<String, Object?> answer, {YoutubeAudio? like}) {
    final streaming = answer['streamingData'];
    final formats = streaming is Map ? streaming['adaptiveFormats'] : null;
    if (formats is! List) return null;
    YoutubeAudio? best;
    var bestRank = (0, 0);
    for (final format in formats.whereType<Map<String, Object?>>()) {
      final type = '${format['mimeType']}'.split(';').first;
      final uri = Uri.tryParse('${format['url'] ?? ''}');
      final bytes = int.tryParse('${format['contentLength']}') ?? 0;
      final ms = int.tryParse('${format['approxDurationMs']}') ?? 0;
      if (type != 'audio/webm' && type != 'audio/mp4') continue;
      if (uri == null || !uri.hasAuthority || bytes <= 0 || ms <= 0) continue;
      if (like != null && (type != like.type || bytes != like.bytes)) continue;
      // Un vídeo doblado trae una pista por idioma: antes la original que la que YouTube pone por defecto. Después, la que no tiene
      // el volumen igualado, y Opus, que es en lo que se guarda.
      final track = format['audioTrack'];
      final original =
          track is! Map ||
          '${track['displayName']}'.toLowerCase().contains('original');
      final usual = track is Map && track['audioIsDefault'] == true;
      final rank = (
        (original ? 8 : 0) +
            (usual ? 4 : 0) +
            (format['isDrc'] == true ? 0 : 2) +
            (type == 'audio/webm' ? 1 : 0),
        int.tryParse('${format['bitrate']}') ?? 0,
      );
      if (best != null &&
          (rank.$1 < bestRank.$1 ||
              (rank.$1 == bestRank.$1 && rank.$2 <= bestRank.$2))) {
        continue;
      }
      bestRank = rank;
      best = YoutubeAudio(
        uri: uri,
        type: type,
        bytes: bytes,
        duration: Duration(milliseconds: ms),
      );
    }
    return best;
  }

  final Uri uri;

  /// `audio/webm` (Opus) o, si no lo hay, `audio/mp4` (AAC).
  final String type;
  final int bytes;
  final Duration duration;

  String get extension => type == 'audio/webm' ? 'webm' : 'm4a';
}

/// YouTube no da el audio. Con [lasting] es cosa del vídeo (privado, de otro país, con límite de edad): pedirlo otra vez no lo cambia.
class YoutubeRefused extends AppException {
  const YoutubeRefused(super.message, {this.lasting = false, this.answer = ''});

  const YoutubeRefused.now(String answer)
    : this(
        'YouTube no deja bajar canciones ahora mismo. Prueba dentro de unos minutos.',
        answer: answer,
      );

  final bool lasting;

  /// Lo que ha contestado YouTube, para el registro.
  final String answer;
}

/// Un visitante anónimo, como un navegador sin sesión, y con qué reproductor se ha presentado. Sin él, YouTube toma a la app por un bot.
typedef _Visitor = ({String id, YoutubeIdentity identity});

/// Baja el audio de los vídeos de YouTube desde el propio teléfono, sin servidor ni ordenador de por medio (ADR-0063).
///
/// YouTube no se fía de los servidores: les pide que demuestren que no son un bot y solo les deja 1 de cada 8 vídeos. De una
/// conexión de casa sí. Da el audio a trozos; entero, de una vez, no.
///
/// Tampoco se fía igual de todos los visitantes. A unos 4 de cada 10 recién creados solo les da el primer minuto de cada canción, y eso no
/// cambia ni esperando ni con otra dirección; a los demás se las da enteras. No dice de antemano cuáles son, así que se cambia de
/// visitante hasta dar con uno de los buenos, mientras suena el principio, y ese se conserva para las demás canciones.
class YoutubeDirect {
  YoutubeDirect({
    required this.client,
    required this.published,
    this.identity = kYoutubeIdentity,
    Future<void> Function(Duration)? wait,
    DateTime Function()? clock,
  }) : _wait = wait ?? Future<void>.delayed,
       _clock = clock ?? DateTime.now;

  final http.Client client;

  /// La que se usa mientras sirva.
  final YoutubeIdentity identity;

  /// Donde la web publica otra, para cuando [identity] deje de servir.
  final Uri published;

  final Future<void> Function(Duration) _wait;
  final DateTime Function() _clock;

  static const int chunkBytes = 512 * 1024;
  static const int maxBytes = 256 * 1024 * 1024;
  static const String _host = 'www.youtube.com';
  static const Duration _patience = Duration(seconds: 15);

  /// Lo que se espera tras cada corte de la conexión antes de volver a intentarlo. Si la canción ya estaba llegando se insiste más: puede
  /// estar sonando, y la cobertura suele volver.
  static const List<int> _pausesAtFirst = [1, 2];
  static const List<int> _pausesMidway = [1, 2, 4, 8, 15, 30];

  /// Los visitantes que se prueban seguidos antes de dar el audio por negado, y tras cuántos se mira si la web publica otra identidad.
  static const int maxVisitors = 10;
  static const int _visitorsPerIdentity = 3;

  /// Los que se prueban cuando con la canción anterior no ha servido ninguno: será cosa de la conexión, y queda el servidor.
  static const int _visitorsAfterFailure = 4;
  int _tries = maxVisitors;

  /// Ritmo al que se pregunta por los vídeos: los primeros enseguida y después uno cada 3 segundos, para que importar una lista larga no
  /// parezca cosa de un bot.
  static const int _burst = 6;
  static const Duration _gap = Duration(seconds: 3);
  DateTime _due = DateTime.fromMillisecondsSinceEpoch(0);

  late YoutubeIdentity _current = identity;

  /// El de ahora, el mismo para todas las descargas.
  Future<_Visitor>? _visitor;

  /// Baja el audio de [videoId] al fichero que diga [file] a partir de la extensión, y avisa en [onBytes] de lo que va llegando. Lanza
  /// [YoutubeRefused] si YouTube no lo da y [AppException] si no hay conexión.
  Future<({YoutubeAudio audio, File file})> download(
    String videoId, {
    required File Function(String extension) file,
    void Function(YoutubeAudio audio, File file, int received)? onBytes,
    YoutubeImportCancellation? cancellation,
  }) async {
    YoutubeAudio? audio;
    late File output;
    RandomAccessFile? writer;
    var received = 0;
    // Dónde está el audio y a qué visitante se lo ha dicho; sin dirección, hay que preguntarlo.
    Uri? address;
    Future<_Visitor>? asked;
    // Desde la última vez que llegó audio: las veces que YouTube lo ha negado y las que se ha cortado la conexión.
    var refusals = 0;
    var cuts = 0;
    try {
      while (true) {
        final before = received;
        try {
          if (address == null) {
            await _turn(cancellation);
            asked = _someone();
            final found = await _find(
              videoId,
              await _unlessCancelled(asked, cancellation),
              like: received == 0 ? null : audio,
              cancellation: cancellation,
            );
            if (received == 0) {
              await writer?.close();
              writer = null;
              output = file(found.extension);
              writer = await output.open(mode: FileMode.write);
            }
            audio = found;
            address = found.uri;
          }
          final agent = (await asked!).identity.agent;
          while (received < audio!.bytes) {
            cancellation?.throwIfCancelled();
            final until = min(received + chunkBytes, audio.bytes);
            await for (final bytes in await _chunk(
              address,
              agent,
              from: received,
              to: until - 1,
              cancellation: cancellation,
            )) {
              await writer!.writeFrom(bytes);
              received += bytes.length;
              onBytes?.call(audio, output, received);
            }
            if (received < until) {
              throw http.ClientException('se ha cortado', address);
            }
          }
          _tries = maxVisitors;
          return (audio: audio, file: output);
        } on Exception catch (error) {
          cancellation?.throwIfCancelled();
          if (received > before) refusals = cuts = 0;
          if (error is YoutubeRefused && !error.lasting) {
            // Otra descarga puede haberlo cambiado ya.
            if (identical(_visitor, asked)) _visitor = null;
            address = null;
            refusals += 1;
            if (refusals >= _tries) {
              _tries = _visitorsAfterFailure;
              _current = identity;
              _visitor = null;
              rethrow;
            }
            if (refusals == _visitorsPerIdentity) await _readPublished();
          } else if (_isCut(error)) {
            final pauses = received == 0 ? _pausesAtFirst : _pausesMidway;
            if (cuts == pauses.length) {
              throw const AppException('No hay conexión con YouTube.');
            }
            await _pause(Duration(seconds: pauses[cuts]), cancellation);
            cuts += 1;
          } else {
            rethrow;
          }
        }
      }
    } finally {
      await writer?.close();
    }
  }

  /// El visitante de ahora o, si no hay, uno nuevo. El que falla no se guarda.
  Future<_Visitor> _someone() {
    final current = _visitor;
    if (current != null) return current;
    final asking = _newVisitor(_current);
    _visitor = asking;
    asking.then((_) {}, onError: (_) {
      if (identical(_visitor, asking)) _visitor = null;
    });
    return asking;
  }

  Future<_Visitor> _newVisitor(YoutubeIdentity identity) async {
    final context = (await _ask('visitor_id', identity))['responseContext'];
    final id = context is Map ? context['visitorData'] : null;
    if (id is! String || id.isEmpty) {
      throw const YoutubeRefused.now('no da un visitante');
    }
    return (id: id, identity: identity);
  }

  /// Los motivos que son cosa del visitante y no del vídeo: que parece un bot o que ya ha pedido demasiados.
  static final RegExp _aboutVisitor = RegExp(
    r'\bbot\b|más tarde|later',
    caseSensitive: false,
  );

  /// Dónde está el audio de [videoId]. La dirección solo sirve desde esta conexión y durante unas horas.
  Future<YoutubeAudio> _find(
    String videoId,
    _Visitor visitor, {
    YoutubeAudio? like,
    YoutubeImportCancellation? cancellation,
  }) async {
    final answer = await _ask(
      'player',
      visitor.identity,
      visitor: visitor.id,
      body: {
        ...visitor.identity.player,
        'videoId': videoId,
        'contentCheckOk': true,
        'racyCheckOk': true,
      },
      cancellation: cancellation,
    );
    final playability = answer['playabilityStatus'];
    if (playability is! Map) {
      throw const YoutubeRefused.now('no dice si se puede ver');
    }
    final reason = '${playability['reason'] ?? ''}'.trim();
    if (playability['status'] != 'OK') {
      if (_aboutVisitor.hasMatch(reason)) throw YoutubeRefused.now(reason);
      throw YoutubeRefused(
        'YouTube no deja bajar este vídeo'
        '${reason.isEmpty ? '.' : ': ${reason.replaceFirst(RegExp(r'\.$'), '')}.'}',
        lasting: true,
      );
    }
    final audio = YoutubeAudio.best(answer, like: like);
    if (audio == null) {
      final details = answer['videoDetails'];
      if (details is Map && details['isLive'] == true) {
        throw const YoutubeRefused(
          'Es una emisión en directo: se podrá bajar cuando acabe.',
          lasting: true,
        );
      }
      throw const YoutubeRefused.now('no dice dónde está el audio');
    }
    if (audio.bytes > maxBytes) {
      throw const YoutubeRefused(
        'Este vídeo es demasiado largo para bajarlo.',
        lasting: true,
      );
    }
    return audio;
  }

  /// Pregunta a YouTube y devuelve lo que contesta.
  Future<Map<String, Object?>> _ask(
    String what,
    YoutubeIdentity identity, {
    String? visitor,
    Map<String, Object?> body = const {},
    YoutubeImportCancellation? cancellation,
  }) async {
    final request =
        http.AbortableRequest(
            'POST',
            Uri.https(_host, '/youtubei/v1/$what', {'prettyPrint': 'false'}),
            abortTrigger: cancellation?.whenCancelled,
          )
          ..headers.addAll({
            'Content-Type': 'application/json',
            'Origin': 'https://$_host',
            'User-Agent': identity.agent,
            'X-YouTube-Client-Name': '${identity.number}',
            'X-YouTube-Client-Version': identity.version,
            'X-Goog-Visitor-Id': ?visitor,
          })
          ..body = jsonEncode({
            ...body,
            'context': {
              'client': {
                ...identity.client,
                'hl': 'es', // los motivos, en español
                'gl': 'ES',
                'visitorData': ?visitor,
              },
            },
          });
    final response = await client
        .send(request)
        .then(http.Response.fromStream)
        .timeout(_patience);
    _check(response.statusCode, request.url);
    try {
      final answer = jsonDecode(utf8.decode(response.bodyBytes));
      if (answer is Map<String, Object?>) return answer;
    } on FormatException {
      // No es YouTube quien contesta, o ya no contesta así.
    }
    throw const YoutubeRefused.now('no se entiende lo que contesta');
  }

  /// Un trozo del audio, los dos extremos incluidos.
  Future<Stream<List<int>>> _chunk(
    Uri uri,
    String agent, {
    required int from,
    required int to,
    YoutubeImportCancellation? cancellation,
  }) async {
    final request = http.AbortableRequest(
      'GET',
      uri,
      abortTrigger: cancellation?.whenCancelled,
    )..headers.addAll({'User-Agent': agent, 'Range': 'bytes=$from-$to'});
    final response = await client.send(request).timeout(_patience);
    if (response.statusCode != HttpStatus.partialContent) {
      unawaited(response.stream.listen(null).cancel());
      _check(response.statusCode, uri);
      throw const YoutubeRefused.now('no da el audio a trozos');
    }
    return response.stream.timeout(_patience);
  }

  static void _check(int status, Uri uri) {
    if (status >= 500) throw http.ClientException('respondió $status', uri);
    if (status >= 300) {
      throw YoutubeRefused.now('respondió $status a ${uri.path}');
    }
  }

  static bool _isCut(Exception error) =>
      error is http.ClientException ||
      error is SocketException ||
      error is HttpException ||
      error is TlsException ||
      error is TimeoutException;

  /// Se pasa a la identidad que publica la web, si es otra.
  Future<void> _readPublished() async {
    try {
      final response = await client.get(published).timeout(_patience);
      final other = response.statusCode == 200
          ? YoutubeIdentity.parse(jsonDecode(utf8.decode(response.bodyBytes)))
          : null;
      if (other == null || other.sameAs(_current)) return;
      _current = other;
      _visitor = null;
    } catch (_) {
      // Sin ella se sigue con la que hay.
    }
  }

  Future<void> _turn(YoutubeImportCancellation? cancellation) async {
    final now = _clock();
    final earliest = now.subtract(_gap * _burst);
    _due = (_due.isBefore(earliest) ? earliest : _due).add(_gap);
    final delay = _due.difference(now);
    if (delay > Duration.zero) await _pause(delay, cancellation);
  }

  Future<void> _pause(
    Duration duration,
    YoutubeImportCancellation? cancellation,
  ) => _unlessCancelled(_wait(duration), cancellation);

  /// Lo que tarde [work], o hasta que se cancele.
  static Future<T> _unlessCancelled<T>(
    Future<T> work,
    YoutubeImportCancellation? cancellation,
  ) async {
    await Future.any<void>([work, ?cancellation?.whenCancelled]);
    cancellation?.throwIfCancelled();
    return work;
  }
}
