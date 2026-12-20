#!/bin/bash
set -euo pipefail
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT =~ ^[1-9][0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r' | head -1) == speed35 ]]
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
pkg=app.mindflow.speedtest
apk=$1
out=$2
profile=${3:-journeyNew}
case "$profile" in bundled|journeyNew) ;; *) exit 2 ;; esac
mkdir "$out"
aapt dump badging "$apk" | grep "^package: name='$pkg' "
permissions=$(aapt dump permissions "$apk")
[[ $permissions != *android.permission.INTERNET* ]]
device install --no-incremental -r -t "$apk"
sample() {
    device shell am instrument -w -e mode "$1" -e profile "$profile" -e preview summary -e delay "$2" \
        "$pkg/app.mindflow.mobile.SpeedTest" | tee "$out/${3:-$1}-$i.log"
    grep -q 'result=passed' "$out/${3:-$1}-$i.log"
}
for ((i=0;i<=${COUNT:-3};i++)); do
    device shell pm clear "$pkg" | grep Success
    sample seed 0 seed-multi
    sample journeyMulti "${DELAY:-1000}"
    sample journeyMultiRestart "${DELAY:-1000}"
    device shell pm clear "$pkg" | grep Success
    sample seed 0 seed-single
    sample journeySingle "${DELAY:-1000}"
done
python3 -B "$(dirname "$0")/journey.py" "$out" | tee "$out/summary.txt"
