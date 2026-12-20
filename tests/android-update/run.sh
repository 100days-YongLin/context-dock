#!/bin/bash
# From repository root on a fresh disposable emulator only. Same SDK/PATH as tests/android-load.
set -eu
case "${ANDROID_SERIAL:?}" in emulator-*) ;; *) exit 1 ;; esac
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export FIXTURE_KEY="$work/test.p12"
bash tests/android-load/build.sh android "$work/test.apk" android-update
cd "$work"
mkdir assets
keytool -genkeypair -keystore other.p12 -storepass fixture -keyalg RSA -alias other -dname CN=Other -validity 7
for candidate in valid other foreign; do
    package=app.mindflow.updatetest
    key=test.p12
    if [ "$candidate" = foreign ]; then package=app.mindflow.foreign; fi
    if [ "$candidate" = other ]; then key=other.p12; fi
    cat > AndroidManifest.xml <<XML
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="$package"
    android:versionCode="7" android:versionName="1.5.0">
    <uses-sdk android:minSdkVersion="26" android:targetSdkVersion="35" />
    <application android:hasCode="false"/>
</manifest>
XML
    aapt package -M AndroidManifest.xml -I "$ANDROID_HOME/platforms/android-35/android.jar" -F "$candidate.apk"
    apksigner sign --ks "$key" --ks-pass pass:fixture --out "assets/$candidate.apk" "$candidate.apk"
done
aapt add test.apk assets/*.apk
apksigner sign --ks test.p12 --ks-pass pass:fixture --out suite.apk test.apk
target=app.mindflow.updatetest
adb -s "$ANDROID_SERIAL" install --no-incremental -r suite.apk
for access in deny allow; do
    adb -s "$ANDROID_SERIAL" shell appops set "$target" REQUEST_INSTALL_PACKAGES "$access"
    adb -s "$ANDROID_SERIAL" shell am instrument -w -e access "$access" "$target/app.mindflow.mobile.AppUpdateTest" | tee result
    grep -q 'result=passed' result
done
adb -s "$ANDROID_SERIAL" uninstall "$target"
