#!/bin/bash
set -euo pipefail
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT =~ ^[1-9][0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r' | head -1) == speed35 ]]
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
pkg=app.mindflow.speedtest
apk=$1
out=$2
profile=${3:-bundled}
case "$profile" in baseline|legacy|bundled) ;; *) exit 2 ;; esac
mkdir -p "$out"
aapt dump badging "$apk" | grep "^package: name='$pkg' "
permissions=$(aapt dump permissions "$apk")
[[ $permissions != *android.permission.INTERNET* ]]
device install --no-incremental -r -t "$apk"
sample() {
    device shell am instrument -w -e delay "${DELAY:-180}" -e profile "$profile" -e mode "$1" "$pkg/app.mindflow.mobile.SpeedTest" | tee "$out/$1-$i.log"
    grep -q 'result=passed' "$out/$1-$i.log"
}
for ((i=0;i<=${COUNT:-5};i++)); do
    device shell pm clear "$pkg" | grep Success
    sample seed
    sample cold
    sample restart
done
sample isolate
sample stale
if [[ "$profile" == bundled ]]; then
    for mode in fallback wrongDevice malformed multiple manual; do sample "$mode"; done
fi
