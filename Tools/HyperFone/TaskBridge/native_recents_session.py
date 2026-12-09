#!/usr/bin/env python3
"""HyperFone native Samsung Recents session on a system simulated secondary display.

Unlike scrcpy's --new-display, Android creates this display through its own
OverlayDisplayAdapter. This can give Samsung One UI genuine external-display
window management, including its Recents task cards.

This makes a temporary Android global settings change, owned only while the
scrcpy session is active. The original value is always restored on normal exit
or SIGTERM. Never overwrite another configured overlay display.
"""
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time

PHONE = "10.1.1.104:5555"
SCRCPY = "/home/god/.local/opt/scrcpy-linux-x86_64-v5.0.1/scrcpy"
SETTING = "1920x1080/240,should_show_system_decorations"
STATE = Path("/home/god/.cache/hyperfone-native-recents-session.json")
LOG = Path("/home/god/.cache/hyperfone-native-recents-scrcpy.log")
PROCESS = None


def adb(*args: str, timeout: int = 18) -> str:
    result = subprocess.run(
        ["adb", "-s", PHONE, *args], stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, text=True, timeout=timeout, check=False)
    if result.returncode:
        raise RuntimeError(f"adb {' '.join(args)} exited {result.returncode}: "
                           f"{result.stderr.strip()[:550]}")
    return result.stdout.strip()


def setting_value() -> str:
    return adb("shell", "settings", "get", "global", "overlay_display_devices")


def display_id() -> int:
    dump = adb("shell", "dumpsys", "display", timeout=20)
    # Android's logical-display record associates the runtime display ID with
    # the stable overlay:1 identifier. Never select an unrelated scrcpy display.
    for line in dump.splitlines():
        if "overlay:1" not in line or "DisplayInfo{" not in line:
            continue
        found = re.search(r"\bdisplayId\s*[=: ]\s*(\d+)\b", line)
        if found:
            return int(found.group(1))
    raise RuntimeError("No logical display matching overlay:1; "
                       "refusing to attach to an unrelated Android display")


def restore(original: str) -> None:
    if setting_value() != SETTING:
        print("RESTORE_SKIPPED: another process changed overlay_display_devices",
              flush=True)
        return
    if original == "null":
        adb("shell", "settings", "delete", "global", "overlay_display_devices")
    else:
        adb("shell", "settings", "put", "global", "overlay_display_devices",
            original)
    print("OVERLAY_SETTING_RESTORED", flush=True)


def terminate(_signal, _frame):
    global PROCESS
    if PROCESS is not None and PROCESS.poll() is None:
        PROCESS.terminate()
    else:
        raise KeyboardInterrupt


def start() -> int:
    global PROCESS
    if STATE.exists():
        print("REFUSED: existing session state; inspect or stop it first")
        return 8
    if adb("get-state") != "device":
        print("REFUSED: Android ADB device not ready")
        return 9
    initial = setting_value()
    if initial not in ("", "null"):
        print(f"REFUSED: existing overlay display setting must be preserved ({initial})")
        return 10
    environment = os.environ.copy()
    environment["DISPLAY"] = ":0"
    environment["QT_QPA_PLATFORM"] = "xcb"
    environment["XAUTHORITY"] = "/home/god/.Xauthority"
    if subprocess.run(["xset", "q"], env=environment, stdout=subprocess.DEVNULL,
                      stderr=subprocess.DEVNULL).returncode:
        print("REFUSED: MetaVerse desktop X11 is not available")
        return 11

    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)
    changed = False
    try:
        adb("shell", "settings", "put", "global", "overlay_display_devices", SETTING)
        changed = True
        # AOSP applies simulated-display settings on the DisplayManager handler.
        time.sleep(2)
        actual = display_id()
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("ab", buffering=0) as output:
            PROCESS = subprocess.Popen([
                SCRCPY, "--serial", PHONE, "--display-id=" + str(actual),
                "--no-audio", "--video-codec=h264", "--mouse=uhid",
                "--keyboard=uhid", "--stay-awake",
                "--window-title=HyperFone Native Samsung Recents",
                "--window-width=1600", "--window-height=900",
            ], stdout=output, stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL, env=environment)
        STATE.write_text(json.dumps({
            "session_pid": os.getpid(), "scrcpy_pid": PROCESS.pid,
            "display_id": actual, "original_setting": initial,
            "expected_setting": SETTING,
        }) + "\n")
        print(f"NATIVE_RECENTS_DISPLAY={actual}", flush=True)
        print(f"NATIVE_SCRCPY_PID={PROCESS.pid}", flush=True)
        print("SESSION_ACTIVE: close the scrcpy window to restore the display setting",
              flush=True)
        code = PROCESS.wait()
        print(f"NATIVE_SCRCPY_EXIT={code}", flush=True)
        return code
    finally:
        if PROCESS is not None and PROCESS.poll() is None:
            PROCESS.terminate()
            try:
                PROCESS.wait(timeout=5)
            except subprocess.TimeoutExpired:
                print("WARNING: scrcpy did not exit within graceful shutdown", flush=True)
        if changed:
            try:
                restore(initial)
            except Exception as error:
                print(f"RESTORE_ERROR: {error}", flush=True)
        STATE.unlink(missing_ok=True)


def status() -> int:
    if not STATE.exists():
        print("NO_MANAGED_SIMULATED_DISPLAY_SESSION")
        return 0
    saved = json.loads(STATE.read_text())
    print(json.dumps(saved, indent=2))
    print("CURRENT_OVERLAY_SETTING=" + setting_value())
    return 0


def stop() -> int:
    if not STATE.exists():
        print("NO_MANAGED_SESSION")
        return 0
    saved = json.loads(STATE.read_text())
    pid = int(saved["session_pid"])
    os.kill(pid, signal.SIGTERM)
    print("STOP_REQUESTED: supervisor will restore its original setting")
    return 0


if __name__ == "__main__":
    command = sys.argv[1] if len(sys.argv) > 1 else "status"
    try:
        if command == "start":
            sys.exit(start())
        if command == "stop":
            sys.exit(stop())
        if command == "status":
            sys.exit(status())
        print("USAGE: native_recents_session.py start|status|stop")
        sys.exit(2)
    except Exception as error:
        print(f"SESSION_ERROR: {error}", flush=True)
        sys.exit(3)
