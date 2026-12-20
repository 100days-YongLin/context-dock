#!/bin/bash
set -euo pipefail
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT =~ ^[1-9][0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r' | head -1) == speed35 ]]
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
pkg=app.mindflow.speedtest
apk=$1
out=$2
preview=${PREVIEW:-none}
case "$preview" in none|baseline|required) ;; *) exit 2 ;; esac
mkdir "$out"
aapt dump badging "$apk" | grep "^package: name='$pkg' "
permissions=$(aapt dump permissions "$apk")
[[ $permissions != *android.permission.INTERNET* ]]
device install --no-incremental -r -t "$apk"
device shell pm clear "$pkg" | grep Success
sample() {
    device shell am instrument -w -e mode "$1" -e preview "$preview" -e delay 180 -e historyDelay "$2" \
        "$pkg/app.mindflow.mobile.SpeedTest" | tee "$out/$3.log"
    grep -q 'result=passed' "$out/$3.log"
}
sample seed 180 seed
for ((i=0;i<=${COUNT:-5};i++)); do
    for ms in 0 180 900; do sample body "$ms" "body-$ms-$i"; done
done
if [[ "$preview" != none ]]; then
    sample body 5000 body-5000-1
    sample swap 900 swap
fi
for mode in mismatch stale isolate; do sample "$mode" 180 "$mode"; done
python3 -B "$(dirname "$0")/body.py" "$out" | tee "$out/summary.txt"
