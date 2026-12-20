#!/bin/bash
# build.sh <android source root> <output.apk> [android-cloud]
# Requires JDK 17+, Build Tools 35 on PATH. Use one ephemeral key per comparison.
set -eu
work=$(mktemp -d)
tests=$(cd "$(dirname "$0")/.." && pwd)
suite="$tests/${3:-android-load}"
jar="$ANDROID_HOME/platforms/android-35/android.jar"
mkdir "$work/classes"
javac --release 17 -cp "$jar" -d "$work/classes" "$1"/app/src/main/java/app/mindflow/mobile/*.java "$suite"/*.java
d8 --min-api 26 --lib "$jar" --output "$work" "$work"/classes/app/mindflow/mobile/*.class
aapt package -M "$suite/AndroidManifest.xml" -I "$jar" -F "$work/base.apk"
(cd "$work" && aapt add base.apk classes.dex)
zipalign 4 "$work/base.apk" "$work/aligned.apk"
key="${FIXTURE_KEY:-$work/fixture.p12}"
if [ ! -f "$key" ]; then
    keytool -genkeypair -keystore "$key" -storepass fixture -keyalg RSA -alias fixture -dname CN=Fixture -validity 7
fi
apksigner sign --ks "$key" --ks-pass pass:fixture --out "$2" "$work/aligned.apk"
