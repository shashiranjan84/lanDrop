#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
export JAVA_HOME="${JAVA_HOME:-/Applications/Android Studio.app/Contents/jbr/Contents/Home}"
export PATH="$JAVA_HOME/bin:$PATH"
ANDROID_SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
BUILD_TOOLS="$ANDROID_SDK/build-tools/36.0.0"
ANDROID_JAR="$ANDROID_SDK/platforms/android-34/android.jar"

BUILD_DIR="$DIR/build"
OUT_DIR="$DIR/dist"
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/classes" "$BUILD_DIR/dex" "$OUT_DIR"

echo "1. Compiling Java sources..."
"$JAVA_HOME/bin/javac" \
  --release 11 \
  -classpath "$ANDROID_JAR" \
  -d "$BUILD_DIR/classes" \
  "$DIR/src/com/landrop/app"/*.java

echo "2. Converting bytecode to DEX..."
"$BUILD_TOOLS/d8" \
  --min-api 26 \
  --lib "$ANDROID_JAR" \
  --output "$BUILD_DIR/dex" \
  "$BUILD_DIR/classes/com/landrop/app"/*.class

echo "3. Linking AndroidManifest into base APK..."
"$BUILD_TOOLS/aapt2" link \
  -o "$BUILD_DIR/unaligned.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$DIR/AndroidManifest.xml" \
  --min-sdk-version 26 \
  --target-sdk-version 34 \
  --version-code 7 \
  --version-name 3.1.0

echo "4. Adding classes.dex to APK..."
(cd "$BUILD_DIR/dex" && zip -q "$BUILD_DIR/unaligned.apk" classes.dex)

echo "5. Aligning APK..."
"$BUILD_TOOLS/zipalign" -f -p 4 "$BUILD_DIR/unaligned.apk" "$BUILD_DIR/aligned.apk"

KEYSTORE="$DIR/landrop-debug.keystore"
if [ ! -f "$KEYSTORE" ]; then
  echo "6. Generating signing keystore..."
  "$JAVA_HOME/bin/keytool" -genkeypair -v \
    -keystore "$KEYSTORE" \
    -storepass landrop123 \
    -keypass landrop123 \
    -alias landrop \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=LanDrop, OU=App, O=LanDrop, L=Local, S=Local, C=US"
fi

echo "7. Signing APK..."
"$BUILD_TOOLS/apksigner" sign \
  --ks "$KEYSTORE" \
  --ks-pass pass:landrop123 \
  --key-pass pass:landrop123 \
  --out "$OUT_DIR/lanDrop-v3.1.0.apk" \
  "$BUILD_DIR/aligned.apk"

echo "Built APK: $OUT_DIR/lanDrop-v3.1.0.apk"
