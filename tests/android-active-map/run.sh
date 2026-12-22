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
mkdir -p "$out/build"
cp ../android-resume/build.sh ../android-active/OverviewRelay.java MapOverviewTest.java "$out/build/"
pkg=app.mindflow.activemapfixture
sed -e "s/app.mindflow.activefixture/$pkg/g" -e 's/mobile.OverviewTest/mobile.MapOverviewTest/' ../android-active/AndroidManifest.xml > "$out/build/AndroidManifest.xml"
node scenario.mjs > "$out/build/Scenario.java"
bash "$out/build/build.sh" "$src" "$out/test.apk" "$out/../map-fixture.p12"
device install --no-incremental -r -t "$out/test.apk"
device shell pm clear "$pkg"
device shell am instrument -w "$pkg/app.mindflow.mobile.MapOverviewTest" | tee "$out/log"
for file in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
  [[ $file =~ ^[a-z0-9-]+\.png$ ]] || continue
  device exec-out run-as "$pkg" cat "files/$file" > "$out/$file"
done
grep -q 'result=passed' "$out/log"
