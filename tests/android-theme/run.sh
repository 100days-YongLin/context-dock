#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
src=$1
out=$2
[[ $src = /* && $out = /* && ! -e $out ]]
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT =~ ^[0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r' | head -1) == "${LIVE_AVD:?}" ]]
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
[[ $(device shell settings get global airplane_mode_on | tr -d '\r') == 1 ]]
device shell dumpsys connectivity | grep 'Active default network: none'
[[ $(device shell wm size) != *Override* && $(device shell wm density) == 'Physical density: 420' ]]
night=$(device shell cmd uimode night | tr -d '\r' | awk '{print $NF}')
[[ $night == no || $night == yes || $night == auto ]]
pkg=app.mindflow.themefixture
mkdir -p "$out/build"
cp ThemeTest.java ../android-tabs/TabsRelay.java ../android-resume/build.sh "$out/build/"
config=$(sed -n 's/.*android:configChanges="\([^"]*\)".*/\1/p' "$src/app/src/main/AndroidManifest.xml")
[[ -n $config && $config != *$'\n'* ]]
sed -e "s/android:configChanges=\"[^\"]*\"/android:configChanges=\"$config\"/" -e 's/tabsfixture/themefixture/g' -e 's/TabsTest/ThemeTest/g' ../android-tabs/AndroidManifest.xml > "$out/build/AndroidManifest.xml"
node ../android-tabs/directory.mjs > "$out/build/DirectoryData.java"
bash "$out/build/build.sh" "$src" "$out/test.apk" "$out/../theme-fixture.p12"
device install --no-incremental -r -t "$out/test.apk"
device shell pm clear "$pkg" | grep Success
trap 'device shell wm size reset; device shell cmd uimode night "$night"' EXIT
phase() {
    device shell am force-stop "$pkg"
    device shell cmd uimode night "$2"
    sleep 1
    device shell am instrument -w -e phase "$1" "$pkg/app.mindflow.mobile.ThemeTest" | tee "$out/$1.log"
    for f in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
        [[ $f =~ ^$1-[a-z]+\.png$ ]] || continue
        device exec-out run-as "$pkg" cat files/"$f" > "$out/$f"
    done
    grep -q "result=passed $1" "$out/$1.log"
}
phase toggle no
phase dark no
phase light yes
phase follow no
device shell wm size 840x1680
phase narrow yes
