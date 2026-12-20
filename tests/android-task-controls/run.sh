#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
src=$(cd ../../android && pwd)
pkg=app.mindflow.taskcontrolsfixture
export ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
export PATH="${JAVA_HOME:+$JAVA_HOME/bin:}$ANDROID_HOME/build-tools/35.0.0:$ANDROID_HOME/platform-tools:$PATH"
out=$(mktemp -d "${TMPDIR:-/tmp}/task-controls.XXXXXXXX")
out=$(cd "$out" && pwd)
trap 'rm -rf "$out"' EXIT
mkdir "$out/build" "$out/tmp"
cp ../android-resume/build.sh ./*.java AndroidManifest.xml "$out/build/"
TMPDIR="$out/tmp" bash "$out/build/build.sh" "$src" "$out/test.apk" "$out/fixture.p12"
aapt dump badging "$out/test.apk" > "$out/manifest"
grep -Fq "package: name='$pkg'" "$out/manifest"
if grep -q "android.permission.INTERNET" "$out/manifest"; then exit 1; fi
if [[ ${1:-} == --build-only ]]; then exit 0; fi
[[ ${AVD_IDLE_CONFIRMED:-} == 1 && ${ANDROID_SERIAL:-} =~ ^emulator-[0-9]+$ ]]
[[ ${ANDROID_ADB_SERVER_PORT:-} =~ ^[1-9][0-9]{0,4}$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
[[ -n ${LIVE_AVD:-} ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r' | head -1) == "$LIVE_AVD" ]]
[[ $(device shell settings get global airplane_mode_on | tr -d '\r') == 1 ]]
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') -ge 29 ]]
[[ -z $(device shell pm path "$pkg") ]]
device install --no-incremental -t "$out/test.apk"
trap 'device uninstall "$pkg" >/dev/null || true; rm -rf "$out"' EXIT
status=0
if [[ $# == 0 ]]; then set -- legacy denied child sibling sibling-root rename retry; fi
for mode in "$@"; do
    case $mode in legacy|denied|child|sibling|sibling-root|rename|retry) ;; *) exit 2;; esac
    device shell pm clear "$pkg" | grep -q Success
    device shell am instrument -w -e mode "$mode" "$pkg/app.mindflow.mobile.TaskControlsTest" | tee "$out/$mode.log"
    grep -Fq "result=passed $mode " "$out/$mode.log" || status=1
done
exit "$status"
