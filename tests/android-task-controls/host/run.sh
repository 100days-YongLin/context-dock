#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
src=../../android/app/src/main/java/app/mindflow/mobile
export PATH="${JAVA_HOME:+$JAVA_HOME/bin:}$PATH"
cp="${JSON_JAR:?set JSON_JAR to a local org.json jar}:${ANDROID_HOME:?}/platforms/android-35/android.jar"
javac --release 17 -cp "$cp" -d "$out" "$src"/*.java TaskRelay.java host/ReceiptTest.java
for mode in legacy denied child sibling sibling-root rename retry; do
    java -cp "$out:$cp" app.mindflow.mobile.ReceiptTest "$mode"
    echo "$mode receipt checks passed"
done
