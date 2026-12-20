#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT =~ ^[0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r'|head -1) == "${LIVE_AVD:?}" ]]
pkg=app.mindflow.historyfixture
src=$1
out=$2
shift 2
[[ $src = /* && $out = /* && ! -e $out ]]
[[ $(device shell settings get global airplane_mode_on | tr -d '\r') == 1 ]]
mkdir -p "$out/build"
cp ../android-resume/build.sh ./*.java AndroidManifest.xml "$out/build/"
bash "$out/build/build.sh" "$src" "$out/test.apk" "$out/../history-fixture.p12"
device install --no-incremental -r -d -t "$out/test.apk"
if [ $# = 0 ]; then
    set -- legacy direct offline hub same-old same-hub online unready
fi
status=0
for mode in "$@"; do
    case "$mode" in legacy|direct|offline|hub|same-old|same-hub|online|unready) ;; *) exit 2;; esac
    mkdir -p "$out/$mode"
    device shell pm clear "$pkg"
    device shell am instrument -w -e baseline "${BASELINE:-0}" -e mode "$mode" "$pkg/app.mindflow.mobile.HistoryTest" | tee "$out/$mode/log"
    for f in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
        [[ $f =~ ^[a-z0-9-]+\.png$ ]] || continue
        device exec-out run-as "$pkg" cat files/"$f" > "$out/$mode/$f"
    done
    grep -q 'result=passed' "$out/$mode/log" || status=1
done
exit "$status"
