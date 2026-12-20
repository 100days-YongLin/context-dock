#!/bin/bash
# Only use with a dedicated, empty parity35 emulator.
set -euo pipefail
[[ $ANDROID_SERIAL =~ ^emulator-[0-9]+$ && $ANDROID_ADB_SERVER_PORT != 5037 ]]
device() { adb -P "$ANDROID_ADB_SERVER_PORT" -s "$ANDROID_SERIAL" "$@"; }
[[ $(device emu avd name | tr -d '\r' | head -1) == parity35 ]]
[[ $(device shell getprop ro.build.version.sdk | tr -d '\r') == 35 ]]
pkg=app.mindflow.parity
umask 077
shots=$(mktemp -d "${TMPDIR:-/tmp}/mindflow-parity-shots.XXXXXXXX")
printf 'Screenshots: %s\n' "$shots"
if [[ ${2:-} == resume ]]; then phases=new; else phases="old new"; fi
for phase in $phases; do
  apk=$1/$phase.apk
  aapt dump badging "$apk" | grep "^package: name='$pkg' "
  permissions=$(aapt dump permissions "$apk")
  [[ "$permissions" != *android.permission.INTERNET* ]]
  if [[ $phase == old ]]; then
    device install -t "$apk"
  else
    device install -t -r "$apk"
  fi
  device shell am instrument -w -e phase "$phase" "$pkg/app.mindflow.mobile.Parity" | tee "$1/$phase.log"
  for file in $(device shell run-as "$pkg" ls files | tr -d '\r'); do
    [[ $file =~ ^[0-9][0-9]-[a-z]+\.png$ || $file == failure.png ]] || continue
    device exec-out run-as "$pkg" cat "files/$file" > "$shots/$file"
  done
  grep -q 'result=passed' "$1/$phase.log"
done
