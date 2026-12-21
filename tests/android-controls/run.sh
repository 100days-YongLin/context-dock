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
device shell dumpsys connectivity | grep 'Active default network: none'
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
mkdir -p "$out/build"
cp ../android-resume/build.sh ./*.java AndroidManifest.xml "$out/build/"
bash "$out/build/build.sh" "$src" "$out/test.apk" "$out/../controls-fixture.p12"
device install --no-incremental -r -d -t "$out/test.apk"
steer=(steer-direct steer-ordinary steer-row steer-row-old steer-row-denied
       steer-error steer-lost steer-wrong-receipt steer-pending steer-narrow
       steer-legacy steer-bad-case steer-bad-length steer-bad-missing steer-disabled)
all=(queue-refresh merge resume remove up down sendNow stale lost denied protected legacy
     missing no-revision wrong-receipt access-invalid access-default access-inherit
     access-legacy access-lost "${steer[@]}")
if (( $# == 0 )); then set -- "${all[@]}"; elif [[ $# == 1 && $1 == steer ]]; then set -- "${steer[@]}"; fi
status=0
for mode in "$@"; do
    valid=false
    for name in "${all[@]}"; do
        if [[ $mode == "$name" ]]; then valid=true; break; fi
    done
    [[ $valid == true ]] || exit 2
    if [[ $mode == steer-narrow ]]; then
        [[ $(device shell wm size) != *Override* ]]
        trap 'device shell wm size reset' EXIT
        device shell wm size 840x1680
    fi
    mkdir -p "$out/$mode"
    device shell pm clear "$pkg"
    device shell am instrument -w -e mode "$mode" "$pkg/app.mindflow.mobile.ControlsTest" | tee "$out/$mode/log"
    for f in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
        [[ $f =~ ^[a-z0-9-]+\.png$ ]] || continue
        device exec-out run-as "$pkg" cat files/"$f" > "$out/$mode/$f"
    done
    if [[ $mode == steer-narrow ]]; then device shell wm size reset; trap - EXIT; fi
    grep -q 'result=passed' "$out/$mode/log" || status=1
done
exit "$status"
