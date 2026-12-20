#!/bin/bash
# JDK 17+, layoutlib.jar as argument 1. Only fake discovery and transport.
set -euo pipefail
cd "$(dirname "$0")/../.."
fixture=tests/android-lan/host
src=android/app/src/main/java/app/mindflow/mobile
work=$(mktemp -d)
git show "9ca0b84:$src/LanClient.java" > "$work/LanClient.java"
for current in false true; do
    file="$work/LanClient.java"
    if [[ "$current" == true ]]; then file="$src/LanClient.java"; fi
    javac --release 17 -cp "$1" -d "$work/$current" "$file" "$src"/{HistoryPreview,WorkspaceProtocol}.java "$fixture"/*.java "$fixture"/android/*/*.java
    for polling in false true; do
        delay=${DELAY:-5000}
        if [[ "$polling" == true ]]; then delay=${POLL_DELAY:-300}; fi
        java -cp "$work/$current:$1" app.mindflow.mobile.PreviewBench "$current" "$polling" "$delay"
    done
done
