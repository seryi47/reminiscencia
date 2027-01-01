# Publicar una versión de la app Android

Procedimiento para publicar una versión nueva de la app Android (`mobile/`, paquete `es.orbitalabs.reminiscencia`). La compilación, la firma y la publicación las hace el workflow [android](../../.github/workflows/android.yml) al subir una etiqueta `android-vX.Y.Z`.

La versión que ven los teléfonos es la que contesta el Worker: https://reminiscencia.cometia.es/api/releases/android/latest-arm64-v8a.

## Antes de empezar

- Flutter 3.44.9 (la misma versión que usa la CI), JDK 17 y el SDK de Android con sus build-tools.
- Los cuatro secretos de firma y los de R2 están en GitHub ([Secretos del repositorio](#secretos-del-repositorio)). La clave solo hace falta en local para compilar en local un APK de producción.

## 1. Subir la versión

En los dos sitios, y en el mismo commit (una prueba y el workflow comprueban que coinciden):

- `mobile/pubspec.yaml`, línea `version: X.Y.Z+B`. `X.Y.Z` es la versión que ve el usuario. `B` es el número de compilación, un entero que siempre sube; se suma 100 cada vez (`1.4.84+3000` → `1.4.85+3100`). En los APK por arquitectura Flutter le suma 1000 (armeabi-v7a), 2000 (arm64-v8a) o 4000 (x86_64).
- `mobile/lib/app_version.dart`, `kAppVersionName = 'X.Y.Z'`: es con lo que la app decide si hay una versión más nueva.

## 2. Comprobar el código

```
cd mobile
flutter pub get
flutter analyze
flutter test
```

`flutter test` corre siempre en el ordenador, aunque se le diga `-d <dispositivo>`. Lo que depende de Android (el reproductor, la conversión con FFmpeg, los ficheros) solo lo prueban las de `integration_test/`, en un emulador o en un teléfono:

```
adb devices                                                      # el identificador del dispositivo
flutter test integration_test/reproductor_test.dart -d <dispositivo>

node scripts/servidor_local.mjs --puerto=8787                    # en otra terminal, desde la raíz: el Worker, en local
adb reverse tcp:8787 tcp:8787
flutter test integration_test/subida_test.dart -d <dispositivo>
flutter test integration_test/youtube_test.dart -d <dispositivo>     # con YouTube de verdad (ADR-0063)
```

- Tardan unos 8 minutos entre las tres y no tocan producción. La CI no las ejecuta: hay que pasarlas a mano antes de publicar si cambia el reproductor, las subidas, la biblioteca o lo de YouTube.
- `flutter test` desinstala la app al acabar. Por eso la versión de depuración tiene otro identificador (`es.orbitalabs.reminiscencia.pruebas`, ADR-0060): la app de verdad, con sus listas y sus canciones guardadas, no se toca.

## 3. Actualizar el CHANGELOG y subir a main

Añade la entrada de la versión en `CHANGELOG.md`, con la fecha, los cambios visibles para el usuario y los cambios técnicos relevantes. Va en el mismo commit que la versión. Con el push a `main`, el workflow `android` analiza, prueba y compila el APK de depuración.

## 4. Etiquetar

La etiqueta va en ese mismo commit de `main`:

```
git tag -a android-v1.4.85 -m "App Android 1.4.85"
git push origin android-v1.4.85
```

## 5. Qué hace la CI con la etiqueta

1. Comprueba que la etiqueta, `pubspec.yaml` y `app_version.dart` dicen la misma versión.
2. Compila a la vez los cuatro APK de producción (`arm64-v8a`, `armeabi-v7a`, `x86_64` y el universal) con la clave de los secretos y comprueba que la huella de cada uno es la de referencia.
3. Espera a que las pruebas de ese commit en `main` acaben. **Si no están en verde, no publica nada.** La etiqueta no las repite, así que un commit que no haya pasado por `main` no se puede publicar.
4. Sube cada APK a R2 (`releases/android/<versión>/<arquitectura>.apk`) y actualiza `latest-<arquitectura>.json`. Desde ese momento los teléfonos ven la actualización.
5. Crea la release `android-vX.Y.Z` en GitHub con los cuatro APK y `SHA256SUMS.txt`. Es la copia de respaldo: la app solo la mira si el Worker no contesta.

En total, unos 10 minutos si la etiqueta se sube justo después de `main`: compilar los APK son unos 7 y el resto es esperar a las pruebas. A mano (pestaña Actions, Run workflow) compila y verifica los de producción sin publicar nada.

El APK de depuración es el artefacto `apk-depuracion` de la ejecución de `main`. No va en la release: es la versión de pruebas y se instala aparte de la app de verdad.

## 6. Comprobar la release

- `curl -s https://reminiscencia.cometia.es/api/releases/android/latest-arm64-v8a` da la versión nueva, y el `sha256` coincide con el del APK descargado.
- La release de GitHub tiene cinco ficheros: los cuatro APK y `SHA256SUMS.txt`. Para comprobar una descarga, desde su carpeta: `shasum -a 256 -c SHA256SUMS.txt`.

## Si algo falla

- **«Las pruebas no están en verde».** Mira la ejecución de `main` de ese commit. Con el fallo arreglado, sube la versión otra vez (X.Y.Z+1) y etiqueta el commit nuevo.
- **La etiqueta no coincide con la versión.** Corrige la etiqueta o los dos ficheros de la versión. Si ya se creó la release de una etiqueta equivocada, bórrala con su etiqueta antes de volver a empezar:

  ```
  gh release delete android-v1.4.85 --cleanup-tag --yes
  git tag -d android-v1.4.85
  ```

- **Faltan secretos de firma.** Una ejecución manual omite el APK de producción y una etiqueta no puede completar la release. Vuelve a cargarlos desde la copia de seguridad ([Secretos del repositorio](#secretos-del-repositorio)).
- **El almacén no se abre.** El paso «Comprobar el almacén de firma» falla si `ANDROID_KEYSTORE_PASSWORD` o `ANDROID_KEY_ALIAS` no son correctos.
- **La huella del certificado no coincide.** El almacén de los secretos no es la clave de producción. No publiques: compáralo con la copia de seguridad.
- **Una versión publicada tiene un fallo grave.** No se puede retirar de los teléfonos que ya la tienen: publica otra más nueva.

## Compilar y verificar en local

```
cd mobile
flutter build apk --debug
../scripts/android/verify_apk.sh build/app/outputs/flutter-apk/app-debug.apk

flutter build apk --release --split-per-abi
../scripts/android/verify_apk.sh build/app/outputs/flutter-apk/app-arm64-v8a-release.apk 8f305105155f87056d858948614bfc4e114d9dc67a6e3e57dbb4679de46b657c
```

La compilación de producción necesita las dos copias locales de la firma, fuera de Git: `mobile/android/key.properties` y `mobile/android/app/upload.jks` (las claves están en `~/.android-keys/`). Si faltan, Gradle firma con la clave de depuración; `verify_apk.sh` lo detecta y falla. No uses ese APK. Es correcto si termina con «Verificación correcta» y «OK: la huella del certificado coincide con la esperada».

Un APK compilado así no lleva la contraseña del Worker, que la CI inyecta al compilar (`--dart-define=AUTH_PASSWORD`): la app la pide al subir o editar.

El contenido de `key.properties` tiene este formato (los valores reales están en la copia de seguridad):

```
storePassword=<contraseña del almacén>
keyPassword=<contraseña de la clave>
keyAlias=<alias de la clave>
storeFile=upload.jks
```

## Clave de firma

### Generar un almacén

Genera un almacén nuevo solo si no existe la clave de producción. Cambiar de clave impide que los usuarios actualicen la app que ya tienen instalada: Android exige la misma firma en todas las versiones.

```
keytool -genkeypair -v -keystore upload.jks -alias <alias> -keyalg RSA -keysize 2048 -validity 10000
```

- Elige un alias sin espacios y una contraseña sin barras invertidas (`\`). `key.properties` se lee como fichero de propiedades de Java, donde `\` es carácter de escape.
- Si cambias de clave, actualiza la huella en tres sitios en el mismo cambio: la variable `HUELLA_CERTIFICADO_PRODUCCION` de `.github/workflows/android.yml`, `releases/android/production/README.md` y este documento. Recuerda que los usuarios con la versión anterior no podrán actualizar a la nueva.

### Copia de seguridad

- Guarda fuera del repositorio `upload.jks`, el alias y las dos contraseñas: en un gestor de contraseñas y en una copia cifrada en un soporte externo.
- Nunca en Git, en mensajes, en correo ni en una nube sin cifrar.
- Si pierdes la clave, no podrás publicar actualizaciones de la app ya instalada.

### Huella de referencia

`8f305105155f87056d858948614bfc4e114d9dc67a6e3e57dbb4679de46b657c`

Es la huella SHA-256 del certificado de firma de producción, la misma que muestra `verify_apk.sh` sobre el APK 1.1.0. Es un dato público: viaja en cada APK firmado con esa clave.

## Secretos del repositorio

Los cuatro de firma están configurados desde el 2026-11-21. Van con `AUTH_PASSWORD` (la contraseña del Worker, que se compila dentro de la app) y los de R2 (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` y `R2_BUCKET`), que usa el paso que publica en los teléfonos.

Si hay que volver a cargarlos, en GitHub: Ajustes del repositorio → Secrets and variables → Actions → New repository secret. Los nombres son exactos:

| Nombre | Contenido |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | `upload.jks` codificado en base64, en una sola línea |
| `ANDROID_KEYSTORE_PASSWORD` | contraseña del almacén |
| `ANDROID_KEY_ALIAS` | alias de la clave |
| `ANDROID_KEY_PASSWORD` | contraseña de la clave |

Con la CLI de GitHub, sin que el valor quede escrito en el historial de la terminal:

```
base64 < upload.jks | tr -d '\n' | gh secret set ANDROID_KEYSTORE_BASE64
gh secret set ANDROID_KEYSTORE_PASSWORD
gh secret set ANDROID_KEY_ALIAS
gh secret set ANDROID_KEY_PASSWORD
```

Sin `--body`, `gh secret set` lee el valor de la entrada estándar y no lo muestra.
