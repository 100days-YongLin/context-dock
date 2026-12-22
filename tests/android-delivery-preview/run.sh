#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT =~ ^[0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r'|head -1) == "${LIVE_AVD:?}" ]]
pkg=app.mindflow.deliveryfixture
src=$1
out=$2
shift 2
[[ ${1:-full} =~ ^(direct|baseline|full|recheck)$ ]] || exit 2
[[ $src = /* && $out = /* && ! -e $out ]]
[[ $(device shell settings get global airplane_mode_on | tr -d '\r') == 1 ]]
device shell dumpsys connectivity | grep 'Active default network: none'
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
mkdir -p "$out/build"
cp ../android-resume/build.sh ./*.java AndroidManifest.xml "$out/build/"
bash "$out/build/build.sh" "$src" "$out/test.apk" "$out/../delivery-fixture.p12"
device install --no-incremental -r -d -t "$out/test.apk"
status=0
[[ $(device shell wm density | tr -d '\r') == "Physical density: 420" ]]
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
    device shell pm clear "$pkg"
    device shell am instrument -w -e theme "$theme" -e stage "${1:-full}" "$pkg/app.mindflow.mobile.DeliveryTest" | tee "$out/$theme/log"
    for f in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
        [[ $f =~ ^[a-z0-9-]+\.png$ ]] || continue
        device exec-out run-as "$pkg" cat files/"$f" > "$out/$theme/$f"
    done
    grep -q 'result=passed' "$out/$theme/log" || status=1
done
exit "$status"
