#!/bin/bash
set -eu
cd "$(dirname "$0")"
src=$1/app
out=$2
key=$3
work=$(mktemp -d)
jar="$ANDROID_HOME/platforms/android-35/android.jar"
mkdir -p "$work/classes"
code=$(awk '/versionCode =/{print $3}' "$src/build.gradle")
name=$(awk -F"'" '/versionName =/{print $2}' "$src/build.gradle")
javac --release 17 -cp "$jar" -d "$work/classes" "$src"/src/main/java/app/mindflow/mobile/*.java ./*.java
d8 --min-api 26 --lib "$jar" --output "$work" "$work"/classes/app/mindflow/mobile/*.class
# Keep the tested revision's resource qualifiers, including values-night.
aapt package -A "$4" --version-code "$code" --version-name "$name" -M AndroidManifest.xml -S "$src/src/main/res" -I "$jar" -F "$work/base.apk"
(cd "$work" && aapt add base.apk classes.dex)
zipalign 4 "$work/base.apk" "$work/aligned.apk"
if [ ! -f "$key" ]; then
    keytool -genkeypair -keystore "$key" -storepass fixture -keyalg RSA -alias fixture -dname CN=Fixture -validity 7
fi
apksigner sign --ks "$key" --ks-pass pass:fixture --out "$out" "$work/aligned.apk"
apksigner verify "$out"
aapt dump badging "$out" | head -1
