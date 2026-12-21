#!/bin/bash
# bash tests/android-lan/images.sh /path/to/layoutlib.jar
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
src=android/app/src/main/java/app/mindflow/mobile
fixture=tests/android-lan/host
out=$(mktemp -d)
trap 'rm -r -- "$out"' EXIT
javac --release 17 -cp "$1" -d "$out" "$src"/{LanClient,WorkspaceProtocol,HistoryPreview,QueueControls,TaskManagement,TurnSteer,WorkspaceTaskState}.java "$fixture"/LanBench.java tests/android-lan/ImageBench.java "$fixture"/android/*/*.java tests/android-workspace/ChatImageReadTest.java
java -cp "$out:$1" app.mindflow.mobile.ChatImageReadTest
java -cp "$out:$1" app.mindflow.mobile.ImageBench
