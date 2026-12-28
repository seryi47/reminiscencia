# ADR-0060: un reproductor que no se queda parado ni miente

**Fecha:** 2026-12-28
**Estado:** Aceptado
**Amplía:** ADR-0036 (errores del reproductor) y ADR-0046 (espera sin cobertura)
**Cambia:** la frase de ADR-0036 «`playAt` siempre recarga la cola, nunca busca»
**Relacionados:** ADR-0031 (direcciones del audio), ADR-0059 (el audio, antes que la canción)

## El problema

ADR-0059 quita la causa de los 404 de las canciones recién descargadas. Pero una canción que no llega no debería dejar la
app parada, y la dejaba. Buscando por qué, con el código de just_audio 0.10.6 y el de ExoPlayer delante y después en un
Android de verdad, salieron cinco fallos del reproductor que las pruebas no veían, porque el reproductor simulado era más
amable que el real:

1. **Tocar otra canción de la misma lista cuyo audio falla bloqueaba la app.** Eso es una búsqueda (`seek`), y just_audio no
   da la búsqueda por acabada si la canción de destino falla. La orden se quedaba esperando sin fin y, detrás de ella, la
   recuperación del error y todos los toques siguientes. ADR-0036 ya lo había visto y por eso no buscaba nunca; una
   optimización del 2026-11-18 (`e73fe99`, para cambiar de canción más rápido) volvió a hacerlo.
2. **Un servidor que acepta la conexión y no contesta bloqueaba todas las canciones.** just_audio no empieza una carga hasta
   que acaba la primera de cada reproductor nativo, y esa no acababa nunca. Solo se arreglaba cerrando la app.
3. **En los últimos 5 segundos, con la siguiente rota, «Cargando audio…» para siempre.** Android no da por lista una
   canción a la que le queda menos que ese margen hasta tener el principio de la siguiente, y si no llega no da error. Pasaba
   también con las guardadas y sin conexión, por ejemplo al llevar la barra al final.
4. **El aviso mentía.** Cualquier fallo acababa en «no está guardada y no hay conexión», también con red.
5. **Un fallo de la biblioteca se saltaba la cola entera**, canción a canción, y culpaba a la que no era.

Una revisión independiente del arreglo, antes de publicarlo, y más pruebas en Android sacaron otros tres que ya estaban:

6. **Tras un corte, la canción empezaba de nuevo.** Al pararse por un error, just_audio vuelve a dar la posición de la última
   vez que arrancó, saltó o se pausó. Con 15 s sonando decía 0:00.
7. **En aleatorio, la lista seguía por un orden y «Siguiente» por otro.** `shuffle()` de just_audio no le pasa el orden nuevo a
   Android.
8. **Al acabar la lista, el botón se quedaba en «Pausar»** y después «Reproducir» no hacía nada.

Y dos cosas pequeñas: el título volvía un momento a la canción anterior al pulsar «Siguiente», y los datos de la canción se
reenviaban a Android varias veces por segundo (batería).

## La decisión

**Lo que pide la persona manda, y toda espera tiene un final.** (`mobile/lib/sonidos_audio_handler.dart`)

- **Una orden nueva deja sin efecto a la anterior.** Tocar, siguiente, anterior y parar cortan la carga, los reintentos y la
  espera de red de lo que hubiera (`_takeOver`). Lo que esperaba su turno y ya no es lo último pedido no se hace.
- **Ninguna espera es infinita.** Una búsqueda, 5 s (`kSeekWait`); una carga, 20 s (`kStallTimeout`). Si al cargar otra
  canción la carga anterior sigue sin terminar, antes se suelta el reproductor (`stop`), que es lo único que lo desbloquea. La
  interfaz y el servicio no ven ninguna pausa mientras tanto.
- **Cuenta adónde va el reproductor, no dónde dice que está** (`_target`). Mientras una canción se carga, se salta a ella o se
  espera a la red, just_audio da la de antes, la primera de la lista o el punto del último arranque. El título, la barra,
  «Siguiente», «Anterior» y la recuperación de un error parten de donde tiene que llegar. Por eso tres «Siguiente» seguidos
  avanzan tres canciones aunque la primera aún no haya cargado, y al tocar en otra lista la barra vuelve al principio a la vez que
  cambia el título, aunque Android siga un momento con la de antes.
- **Un corte se apunta con la hora** (`_noteCut`): la posición del último aviso más lo que ha pasado desde entonces, sin pasar de
  lo que había cargado. La canción sigue por ahí, y la barra solo avanza mientras suena.
- **Una canción que falla se vuelve a cargar, no se busca.** El reproductor tiene cargada la fuente que falló.
- **Atascada en los últimos segundos, a los 4 s se pasa a la siguiente** (`kTailWait`). Si es la que está rota, el camino de
  error dice por qué y sigue con otra.
- **Se pregunta antes de culpar.** Sin red: se espera y sigue sola al volver, o pasa a una guardada si la cola había
  llegado sola a esa canción. Con red, se pide a la biblioteca el código de esa canción (`HEAD`, 5 s): si es 404, se dice que
  su audio no está en la biblioteca y se pasa a otra; si no, se prueban las demás direcciones y después todas otra vez a los 2, 4
  y 8 s (`kRetryDelays`). Solo entonces se pasa a la siguiente.
- **Insistir también tiene un final:** 45 s desde el primer fallo (`kGiveUpAfter`). Un servidor que acepta la conexión y no
  contesta gasta su plazo entero en cada intento, y darlo por perdido llevaba varios minutos.
- **La conectividad solo se escucha esperando a la red**, no entre un reintento y otro. Android dice cómo está en cuanto alguien
  se pone a escuchar, aunque no haya cambiado nada: con «hay red» se volvía a probar en el acto, sin espera y sin fin.
- **Con la biblioteca caída no se recorre la cola.** A las 3 canciones seguidas que fallan (`kMaxFailedInARow`), o si ni siquiera
  contesta, solo se prueban las guardadas.
- **Después de un fallo, directa.** La descarga que guarda mientras suena (`LockCachingAudioSource`) no tiene plazos ni se
  puede cortar. Si falla o se para, los siguientes intentos de esa canción van de la red al reproductor de Android, que sí los
  tiene.
- **En pausa no se arranca nada.** Un corte en pausa no la pone a sonar; al reanudar, carga y sigue donde estaba.
- **El orden aleatorio se le manda a Android** cada vez que se baraja (`_sendShuffleOrder`).
- **Al acabar la lista se para y vuelve al principio de la canción**, como la web. «Reproducir» la pone otra vez y «Siguiente»
  empieza por la primera. En pausa, además, el servicio puede salir de primer plano.
- **Los datos de la canción se publican una vez por canción**, y los avisos con el índice de antes no cuentan.
- **Antes de borrar una descarga por corta, se mide otra vez.** Mientras llega una lista nueva, just_audio puede dar la duración de la
  canción de antes, y con ella una descarga buena parecía cortada (ADR-0046). Y si el fichero termina bien, no se borra: la que está mal
  es la duración del catálogo, y al volver a bajarla llegaría el mismo.

| Lo que pasa | Lo que se lee |
| --- | --- |
| Sin red, canción sin guardar | «X» no está guardada y no hay conexión. Seguirá sola cuando vuelva. |
| La biblioteca no tiene su audio | El audio de «X» no está en la biblioteca. Paso a la siguiente. |
| La biblioteca falla o no contesta | No se pudo cargar «X»: la biblioteca no responde. Paso a la siguiente. |
| Hay respuesta, pero no suena | No se pudo reproducir «X». Paso a la siguiente. |
| No queda ninguna otra | … No queda ninguna otra que pueda sonar. / … No quedan canciones que sonar sin conexión. |

## Lo que no cambia

- **El margen para empezar a sonar** sigue en 5 s (10 tras un parón). Bajarlo quitaría el fallo 3, pero volverían los cortes por
  los que se subió.
- La espera sin cobertura de ADR-0046 y el servicio en primer plano de ADR-0036.

## Cómo se comprueba

- **Pruebas en Android de verdad** (`mobile/integration_test/`), con ExoPlayer, just_audio y FFmpeg reales:
  `reproductor_test.dart` contra una biblioteca que falla como quiere la prueba (404, 503, no contesta, se corta, deja de
  mandar datos, sin red), y `subida_test.dart`, que sube, publica y escucha canciones contra el Worker de verdad en local
  (`scripts/servidor_local.mjs`). No se hacen contra producción.
- **El reproductor simulado** (`mobile/test/support/fake_audio_player.dart`) falla ahora como el de Android: la búsqueda que no
  acaba, la carga colgada que bloquea a las demás, los últimos segundos, el índice repetido, la posición tras un corte, la lista
  nueva que tarda en llegar, el orden aleatorio y el final de la lista. La red simulada (`fake_network.dart`) avisa al empezar a
  escucharla, como connectivity_plus.
- **Cada arreglo tiene quien lo vigile.** Quitándolos de uno en uno, siempre falla alguna prueba.
- **La versión de depuración tiene otro identificador** (`es.orbitalabs.reminiscencia.pruebas`). `flutter test` desinstala la
  app al acabar: con el mismo identificador se llevaría la de verdad, con sus listas y sus canciones guardadas.

`flutter test -d <móvil>` con ficheros de `test/` corre en el ordenador, no en el móvil. Solo lo de `integration_test/` corre en
el dispositivo.

## Lo que se queda como está

- Una canción que se toca y falla enseguida cancela la espera de la anterior: no se vuelve a ella.
- Al mover la barra hacia atrás después de acabar la lista, la canción queda en pausa ahí, como en la web.

## Lo que se descartó

- **Cambiar de reproductor o parchear just_audio.** Los fallos se evitan desde fuera, y una copia propia habría que mantenerla.
- **Dejar de guardar mientras suena.** Es lo que hace que la segunda vez funcione sin conexión.
- **Quitar la búsqueda dentro de la misma lista, como decía ADR-0036.** Es lo que hace que cambiar de canción sea inmediato.
  Basta con no esperarla sin límite y con no usarla hacia una canción que ya ha fallado.
