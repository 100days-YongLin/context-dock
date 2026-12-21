#!/bin/bash
# Run on a disposable, offline Android 15 emulator using a dedicated adb server.
# Pass a private temporary output directory. Only the isolated fixture is installed.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
[[ ${ANDROID_SERIAL:?} =~ ^emulator-[0-9]+$ && ${ANDROID_ADB_SERVER_PORT:?} =~ ^[0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r' | head -1) == "${LIVE_AVD:?}" ]]
[[ $(device shell settings get global airplane_mode_on | tr -d '\r') == 1 ]]
device shell dumpsys connectivity | grep 'Active default network: none'
mkdir -p "${1:?private output directory}"
out=$(cd "$1" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp tests/android-resume/build.sh tests/android-picture-rows/{AndroidManifest.xml,PictureRowsTest.java} "$work/"
bash "$work/build.sh" "$PWD/android" "$out/rows.apk" "$out/fixture.p12"
device install --no-incremental -t -r "$out/rows.apk"
device shell am instrument -w app.mindflow.picturerows/app.mindflow.mobile.PictureRowsTest | tee "$out/rows.log"
grep -q 'result=passed' "$out/rows.log"
