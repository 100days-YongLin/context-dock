#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT =~ ^[0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r'|head -1) == "${LIVE_AVD:?}" ]]
pkg=app.mindflow.resumetest
src=$1
out=$2
shift 2
mkdir -p "$out"
bash build.sh "$src" "$out/test.apk" "$out/../key.p12"
device install --no-incremental -r -d -t "$out/test.apk"
if [ $# = 0 ]; then
    set -- wake late revoked rebind queue
    if ! grep -q "versionName = '1.5.5'" "$src/app/build.gradle"; then set -- "$@" unshare early anchor; fi
    if [[ $(awk '/versionCode =/{print $3}' "$src/app/build.gradle") -ge 32 ]]; then
        set -- "$@" snapshot502 history503 timeout prolonged retryDenied uncertain
    fi
fi
status=0
for mode in "$@"; do
    case "$mode" in snapshot502|history503|timeout|prolonged|retryDenied|uncertain|wake|late|revoked|rebind|queue|unshare|early|anchor) ;; *) exit 2;; esac
    mkdir -p "$out/$mode"
    device shell pm clear "$pkg"
    device shell am instrument -w -e mode "$mode" "$pkg/app.mindflow.mobile.ResumeTest" | tee "$out/$mode/log"
    for f in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
        [[ $f =~ ^[a-z0-9-]+\.png$ ]] || continue
        device exec-out run-as "$pkg" cat files/"$f" > "$out/$mode/$f"
    done
    grep -q 'result=passed' "$out/$mode/log" || status=1
done
exit "$status"
