#!/bin/bash
set -euo pipefail
src=$1
assets=$2
key=$3
light=$4
dark=$5
# Earlier Android baselines showed single tool events as static labels.
phase=visual
if [[ ${CHECK_SINGLE_PROGRESS:-0} == 1 ]]; then phase=visual-progress; fi
suite=$(cd "$(dirname "$0")" && pwd)
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT =~ ^[1-9][0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r' | head -1) == "${LIVE_AVD:?}" ]]
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
[[ $(device shell wm size) != *Override* && $(device shell wm density) != *Override* ]]
[[ $(device shell cmd uimode night | tr -d '\r') == "Night mode: no" ]]
mkdir -p "$light" "$dark"
bash "$suite/build.sh" "$src" "$light/live.apk" "$key" "$assets"
[[ $(aapt dump permissions "$light/live.apk") != *android.permission.INTERNET* ]]
cp "$light/live.apk" "$dark/live.apk"
bash "$suite/run.sh" "$phase" "$light"
restoreDisplay() {
    device shell wm size reset
    device shell cmd uimode night no
}
trap restoreDisplay EXIT
device shell wm size 945x1838
device shell cmd uimode night yes
sleep 1
bash "$suite/run.sh" "$phase" "$dark"
