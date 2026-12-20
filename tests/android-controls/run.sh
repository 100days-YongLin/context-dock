#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT =~ ^[0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r'|head -1) == "${LIVE_AVD:?}" ]]
pkg=app.mindflow.controlsfixture
src=$1
out=$2
shift 2
[[ $src = /* && $out = /* && ! -e $out ]]
[[ $(device shell settings get global airplane_mode_on | tr -d '\r') == 1 ]]
mkdir -p "$out/build"
cp ../android-resume/build.sh ./*.java AndroidManifest.xml "$out/build/"
bash "$out/build/build.sh" "$src" "$out/test.apk" "$out/../controls-fixture.p12"
device install --no-incremental -r -d -t "$out/test.apk"
if [ $# = 0 ]; then
    set -- queue-refresh resume remove up down sendNow stale lost denied protected legacy missing no-revision wrong-receipt access-invalid access-default access-inherit access-legacy access-lost
fi
status=0
for mode in "$@"; do
    case "$mode" in queue-refresh|resume|remove|up|down|sendNow|stale|lost|denied|protected|legacy|missing|no-revision|wrong-receipt|access-invalid|access-default|access-inherit|access-legacy|access-lost) ;; *) exit 2;; esac
    mkdir -p "$out/$mode"
    device shell pm clear "$pkg"
    device shell am instrument -w -e mode "$mode" "$pkg/app.mindflow.mobile.ControlsTest" | tee "$out/$mode/log"
    for f in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
        [[ $f =~ ^[a-z0-9-]+\.png$ ]] || continue
        device exec-out run-as "$pkg" cat files/"$f" > "$out/$mode/$f"
    done
    grep -q 'result=passed' "$out/$mode/log" || status=1
done
exit "$status"
