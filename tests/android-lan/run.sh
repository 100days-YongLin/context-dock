#!/bin/bash
# JDK 17+. Supply Android Studio's layoutlib.jar as argument 1.
# Measures LanClient.start() through the first workspace callback. The host
# doubles exclude real discovery, TLS, Android layout, timers and network I/O.
set -euo pipefail
cd "$(dirname "$0")/../.."
fixture=tests/android-lan/host
src=android/app/src/main/java/app/mindflow/mobile/LanClient.java
work=$(mktemp -d)
git show "52bf707:$src" > "$work/LanClient.java"
measure() {
    echo "$1"
    javac --release 17 -cp "$jar" -d "$work/$1" "$2" "${src%/*}"/{HistoryPreview,WorkspaceProtocol}.java "$fixture"/*.java "$fixture"/android/*/*.java
    java -cp "$work/$1:$jar" app.mindflow.mobile.LanBench "$3"
}
jar=$1
measure 1.4.0 "$work/LanClient.java" 2
measure current "$src" 1
