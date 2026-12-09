## Native Samsung Recents test — supported display class

The separate TaskBridge carousel was **not** the requested fix for Samsung's
three-line Recent Apps button. That button is owned by Samsung's Quickstep/
SecondaryLauncher and did not populate its cards on scrcpy's `--new-display`
virtual display. Direct Binder task-list access succeeded, but did not change
Samsung's rendering.

**Test candidate:** `native_recents_session.py` creates a *system simulated
secondary display*, requests system decorations, and mirrors that existing
display using unmodified scrcpy (`--display-id=N`). This changes the Android
display class presented to One UI so its native Recents can manage tasks on the
display, without rewriting/overriding Samsung's launcher.

Launch on MetaVerse through the approved command path:

```bash
python3 Tools/HyperFone/TaskBridge/native_recents_session.py start
```

The wrapper stays alive while the scrcpy window is open; normal window close
restores the original Android overlay setting. To stop from another shell:

```bash
python3 Tools/HyperFone/TaskBridge/native_recents_session.py stop
```

This test is **not** the same as starting `task_carousel.py`. The native
Recent Apps button in the new scrcpy window is what must display actual cards.

**Known tradeoff:** Android's simulated secondary display places a reduced
overlay preview on the physical phone while active. On some Samsung firmware,
the overlay may not support multiwindow dragging or may destabilise SystemUI;
if that occurs, close the mirror and restore the setting. The script refuses
to replace an already configured overlay, keeps 1920×1080 / 240 DPI, and never
changes a system app or APK.

**Acceptance:** Samsung's three-line button shows actual task cards in the
*same* 1920×1080 native scrcpy window and selecting a card restores the
corresponding task. Display enumeration and the scrcpy window alone do not
constitute proof.

**Source:** AOSP `OverlayDisplayAdapter` and independent scrcpy projects
(MyDeX, LocalDex). This remains A16-specific until a physical test verifies it.

# HyperFone Native TaskBridge (A16 / scrcpy 5.0.1)

**Purpose:** Restore a real horizontal Android Recent Apps task carousel when Samsung One UI displays an empty green/blurred Recents screen on a scrcpy-created virtual display.

**Approach:** Do not replace Samsung SystemUI and do not modify scrcpy's working H.264/video/input transport. Use the Android platform's ActivityTaskManager Binder services from the existing authorised ADB shell and draw a separate native desktop carousel with PyQt6.

## Components

- `android/au/net/hyperit/hyperfone/TaskBridge.java`: standalone Android `app_process` entry point. Uses AOSP `IActivityTaskManager` for `getRecentTasks()`, `startActivityFromRecents()`, and `getTaskSnapshot()`. Permission failures are explicit.
- `task_carousel.py`: horizontal native Qt cards showing actual task IDs, package/activity labels and display IDs. Clicking a card requests activation of its *existing* Android task, never a synthetic relaunch. The optional **Load real previews** control requests up to eight actual Android-owned snapshots; Android can reject individual requests or protected content.
- `build-and-probe.sh`: compile the one Java class to `classes.dex` with the installed Android SDK, deploy it to `/data/local/tmp/`, then make exactly one real task-list request. It does **not** install or replace any Android APK.

## Install and run on MetaVerse

From the existing `/home/god/Projects/PlainApp-HyperFone-scrcpy-20261209` worktree:

```bash
bash Tools/HyperFone/TaskBridge/build-and-probe.sh
DISPLAY=:0 QT_QPA_PLATFORM=xcb python3 Tools/HyperFone/TaskBridge/task_carousel.py
```

Use **Start native landscape** in the Qt window if the scrcpy landscape session is not already running. The GUI detects the Android display ID from scrcpy's real log; recent task cards remain derived from Android itself. Set the **Target display** to the current virtual display before activating tasks.

The existing portrait native scrcpy, Android package identity, phone data and video integration remain untouched. No shell startup flags, root, bootloader changes, SystemUI replacement or proxy changes are needed.

## Confirmed permission baseline (MetaVerse / Samsung Galaxy A16 Android 16)

A live read-only check confirmed that the authorised ADB shell (`uid=2000`) has:

`REAL_GET_TASKS`, `GET_TASKS`, `START_TASKS_FROM_RECENTS`, `MANAGE_ACTIVITY_TASKS`, `READ_FRAME_BUFFER` — all granted.

This **does not** prove Binder calls or snapshot transfer work on this OEM build. The first end-to-end test is the guarded `build-and-probe.sh` plus native UI. Rejected Binder calls fail clearly; there is no privilege-bypass fallback.

## Acceptance

A completed test must demonstrate: (1) actual nonempty task records obtained through Android, (2) card selection activating the same task ID on the requested valid display, (3) optionally an actual snapshot from Android when permitted, (4) the physical phone/portrait view and existing scrcpy video unaffected.

The green Samsung Recents screen may remain broken independently. The separate native carousel is our functional replacement, not a claim to have patched Samsung firmware.

## Reversal

Close the PyQt6 TaskBridge window. Leave native scrcpy running or close it normally. The deployed dex file is inert when no `app_process` process is running. To clean it from the phone explicitly:

```bash
adb -s 10.1.1.104:5555 shell rm /data/local/tmp/hyperfone-taskbridge.jar
```

No installed APK, settings, or credentials require reversal. No secrets are included in these sources.
