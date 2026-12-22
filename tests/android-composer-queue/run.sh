#!/bin/bash
set -eo pipefail
cd "$(dirname "$0")"
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT =~ ^[0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r'|head -1) == "${LIVE_AVD:?}" ]]
pkg=app.mindflow.queuefixture
src=$1
out=$2
shift 2
[[ $src = /* && $out = /* && ! -e $out ]]
[[ $(device shell settings get global airplane_mode_on | tr -d '\r') == 1 ]]
device shell dumpsys connectivity | grep 'Active default network: none'
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
mkdir -p "$out/build"
cp ../android-resume/build.sh ./*.java AndroidManifest.xml "$out/build/"
bash "$out/build/build.sh" "$src" "$out/test.apk" "$out/../queue-fixture.p12"
device install --no-incremental -r -d -t "$out/test.apk"
status=0
options=()
if [[ ${CAPTURE_ONLY:-0} == 1 ]]; then options=(-e capture 1); set -- queue summary paused; fi
trap 'device shell wm size reset; device shell cmd uimode night no' EXIT
for theme in light dark; do
    if [[ $theme == dark ]]; then
        device shell wm size 840x1890
        device shell cmd uimode night yes
    else
        device shell wm size reset
        device shell cmd uimode night no
    fi
    sleep 1
    mkdir "$out/$theme"
    if (( $# == 0 )); then set -- queue summary paused move merge refresh; fi
    for mode in "$@"; do
        [[ $mode =~ ^(queue|summary|paused|move|merge|refresh)$ ]] || exit 2
        device shell pm clear "$pkg"
        device shell am instrument -w "${options[@]}" -e mode "$mode" "$pkg/app.mindflow.mobile.QueueSheetTest" | tee "$out/$theme/$mode.log"
        for f in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
            [[ $f =~ ^[a-z0-9-]+\.png$ ]] || continue
            device exec-out run-as "$pkg" cat files/"$f" > "$out/$theme/$f"
        done
        grep -q 'result=passed' "$out/$theme/$mode.log" || status=1
    done
done
exit "$status"
