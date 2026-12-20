#!/bin/bash
set -euo pipefail
phase=$1
out=$2
device() { adb -P "${ANDROID_ADB_SERVER_PORT:?}" -s "${ANDROID_SERIAL:?}" "$@"; }
[[ $ANDROID_SERIAL == emulator-* && $(device emu avd name | tr -d '\r' | head -1) == "${LIVE_AVD:?}" ]]
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
pkg=app.mindflow.livetest
device install --no-incremental -t -r -d "$out/live.apk"
device shell pm clear "$pkg"
device shell am instrument -w -e phase "$phase" "$pkg/app.mindflow.mobile.LiveTest" | tee "$out/log"
for f in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
    [[ $f =~ ^[a-z0-9-]+\.png$ ]] || continue
    device exec-out run-as "$pkg" cat files/"$f" >"$out/$f"
done
grep -q 'result=passed' "$out/log"
