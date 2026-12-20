#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT =~ ^[0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r'|head -1) == "${LIVE_AVD:?}" ]]
pkg=app.mindflow.tabsfixture
src=$1
out=$2
shift 2
[[ $src = /* && $out = /* && ! -e $out ]]
[[ $(device shell settings get global airplane_mode_on | tr -d '\r') == 1 ]]
mkdir -p "$out/build"
cp ../android-resume/build.sh ./*.java AndroidManifest.xml "$out/build/"
device shell dumpsys connectivity | grep 'Active default network: none'
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
node directory.mjs > "$out/build/DirectoryData.java"
bash "$out/build/build.sh" "$src" "$out/test.apk" "$out/../tabs-fixture.p12"
device install --no-incremental -r -d -t "$out/test.apk"
if [ $# = 0 ]; then
    set -- switch narrow drafts refresh prune search timeout legacy invalid single
fi
status=0
for mode in "$@"; do
    case "$mode" in switch|narrow|drafts|refresh|prune|search|timeout|legacy|invalid|single) ;; *) exit 2;; esac
    if [[ $mode == narrow ]]; then
        [[ $(device shell wm size) != *Override* ]]
        trap 'device shell wm size reset' EXIT
        device shell wm size 840x1680
    fi
    mkdir -p "$out/$mode"
    device shell pm clear "$pkg"
    device shell am instrument -w -e mode "$mode" "$pkg/app.mindflow.mobile.TabsTest" | tee "$out/$mode/log"
    for f in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
        [[ $f =~ ^[a-z0-9-]+\.png$ ]] || continue
        device exec-out run-as "$pkg" cat files/"$f" > "$out/$mode/$f"
    done
    if [[ $mode == narrow ]]; then device shell wm size reset; trap - EXIT; fi
    grep -q 'result=passed' "$out/$mode/log" || status=1
done
exit "$status"
