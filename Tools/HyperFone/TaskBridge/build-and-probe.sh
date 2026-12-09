#!/usr/bin/env bash
# Build and push a standalone Android app_process dex, without installing an APK.
# No root, Android permission changes, firmware changes, or package replacement.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || exit 2
SDK=/opt/android-sdk
ANDROID_JAR="$SDK/platforms/android-36/android.jar"
D8="$SDK/cmdline-tools/latest/bin/d8"
OUT="$ROOT/build"
CLASS="$ROOT/android/au/net/hyperit/hyperfone/TaskBridge.java"
SERIAL="${1:-10.1.1.104:5555}"

test -f "$ANDROID_JAR" || { echo "ANDROID_SDK_36_MISSING"; exit 3; }
test -x "$D8" || { echo "ANDROID_D8_MISSING"; exit 4; }
command -v javac >/dev/null || { echo "JAVAC_MISSING"; exit 5; }
command -v jar >/dev/null || { echo "JAR_MISSING"; exit 6; }
test -f "$CLASS" || { echo "TASKBRIDGE_SOURCE_MISSING"; exit 7; }
mkdir -p "$OUT/classes" "$OUT/dex" || exit 8
javac -source 8 -target 8 -cp "$ANDROID_JAR" -d "$OUT/classes" "$CLASS" || exit 9
"$D8" --min-api 28 --lib "$ANDROID_JAR" --output "$OUT/dex" \
    "$OUT/classes/au/net/hyperit/hyperfone/TaskBridge.class" || exit 10
jar cf "$OUT/hyperfone-taskbridge.jar" -C "$OUT/dex" classes.dex || exit 11
test -s "$OUT/hyperfone-taskbridge.jar" || exit 12
echo "BUILD=COMPLETED artifact=$OUT/hyperfone-taskbridge.jar"
adb -s "$SERIAL" get-state | grep -qx device || { echo "ADB_DEVICE_NOT_AUTHORISED_OR_OFFLINE"; exit 13; }
adb -s "$SERIAL" push "$OUT/hyperfone-taskbridge.jar" /data/local/tmp/hyperfone-taskbridge.jar || exit 14
echo "PUSH=COMPLETED device=$SERIAL"
# Exactly one bounded native API read. No fabricated task records or test loops.
adb -s "$SERIAL" shell \
    "CLASSPATH=/data/local/tmp/hyperfone-taskbridge.jar app_process / au.net.hyperit.hyperfone.TaskBridge list 50" || exit 15
echo "NATIVE_TASK_LIST=COMPLETED"
