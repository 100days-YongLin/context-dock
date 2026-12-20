#!/bin/bash
# Use only a disposable, empty API 35 AVD. Never select the default adb device.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
out=${1:?private output directory}
shift
mkdir -p "$out"
out=$(cd "$out" && pwd)
device() { adb -P "${ANDROID_ADB_SERVER_PORT:?}" -s "${ANDROID_SERIAL:?}" "$@"; }
[[ $ANDROID_SERIAL == emulator-* && ${LIVE_AVD:?} == ImageFixture* ]]
[[ $(device emu avd name | tr -d '\r' | head -1) == "$LIVE_AVD" ]]
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
work=$(mktemp -d)
export TMPDIR="$work"
trap 'rm -rf "$work"' EXIT
mkdir "$work/assets"
cp tests/android-live/build.sh tests/android-images/{AndroidManifest.xml,*.java} "$work/"
bash "$work/build.sh" "$PWD/android" "$out/images.apk" "$out/fixture.p12" "$work/assets"
pkg=app.mindflow.imagetest
device install --no-incremental -t -r "$out/images.apk"
device shell input keyevent WAKEUP
device shell wm dismiss-keyguard
device shell svc power stayon true
device shell settings put secure show_ime_with_hard_keyboard 1
device shell wm density 440
device shell wm size 880x1800
if (( !$# )); then set -- standard queue handoff limit revoke; fi
for mode in "$@"; do
    case "$mode" in
        standard|handoff|limit|revoke) device shell cmd uimode night no ;;
        queue) device shell cmd uimode night yes ;;
        *) exit 2 ;;
    esac
    mkdir -p "$out/$mode"
    device shell pm clear "$pkg"
    device shell am instrument -w -e mode "$mode" "$pkg/app.mindflow.mobile.ImageTest" | tee "$out/$mode/log"
    for f in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
        [[ $f =~ ^[a-z0-9-]+\.png$ ]] || continue
        device exec-out run-as "$pkg" cat files/"$f" >"$out/$mode/$f"
    done
    grep -q 'result=passed' "$out/$mode/log"
done
