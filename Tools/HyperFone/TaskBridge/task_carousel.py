#!/usr/bin/env python3
"""HyperFone native task carousel, backed by Android's real ActivityTaskManager.

No browser video/control path, no task simulation, no replacement SystemUI APK.
Requires the existing explicitly authorised ADB shell and compiled TaskBridge dex.
A task-card click invokes startActivityFromRecents for that exact task ID.
If Samsung denies an operation, report the denial rather than relaunch an app.
"""
from __future__ import annotations

import re
import subprocess
import threading
from dataclasses import dataclass

from PyQt6.QtCore import QObject, Qt, QTimer, pyqtSignal
from PyQt6.QtGui import QPixmap
from PyQt6.QtWidgets import (
    QApplication, QFrame, QHBoxLayout, QLabel, QPushButton, QScrollArea,
    QSpinBox, QVBoxLayout, QWidget
)

SERIAL = "10.1.1.104:5555"
DEX = "/data/local/tmp/hyperfone-taskbridge.jar"
CLASS = "au.net.hyperit.hyperfone.TaskBridge"
SCRCPY = "/home/god/.local/opt/scrcpy-linux-x86_64-v5.0.1/scrcpy"
LAUNCH_LOG = "/home/god/.cache/hyperfone-native-taskbridge-scrcpy.log"


def run(command: list[str], timeout: float = 14) -> bytes:
    proc = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          timeout=timeout, check=False)
    if proc.returncode:
        reason = (proc.stderr or proc.stdout).decode("utf-8", "replace").strip()
        raise RuntimeError(reason[-550:] or f"Command exited {proc.returncode}")
    return proc.stdout


def android(*args: str, timeout: float = 14) -> str:
    command = "CLASSPATH=" + DEX + " app_process / " + CLASS + " " + " ".join(args)
    return run(["adb", "-s", SERIAL, "shell", command], timeout).decode("utf-8", "replace")


@dataclass(frozen=True)
class Task:
    id: int
    display: int
    package: str
    component: str
    label: str
    activity_type: int


class Signals(QObject):
    listed = pyqtSignal(object, str)
    outcome = pyqtSignal(str)
    preview = pyqtSignal(int, bytes)
    preview_done = pyqtSignal(str)


class TaskCard(QFrame):
    def __init__(self, task: Task, click):
        super().__init__()
        self.setObjectName("taskCard")
        self.setFixedSize(230, 196)
        column = QVBoxLayout(self)
        self.thumbnail = QLabel("Android task snapshot\n(not loaded)")
        self.thumbnail.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.thumbnail.setFixedHeight(103)
        self.thumbnail.setObjectName("taskPreview")
        column.addWidget(self.thumbnail)
        button = QPushButton(task.label[:37] or task.package[:37])
        button.setToolTip(task.component)
        button.clicked.connect(lambda _=False: click(task))
        column.addWidget(button)
        desc = QLabel(f"Task {task.id}    ·    Display {task.display}")
        desc.setObjectName("taskMeta")
        column.addWidget(desc)
        pkg = QLabel(task.package)
        pkg.setObjectName("taskMeta")
        column.addWidget(pkg)

    def set_preview(self, png: bytes) -> None:
        image = QPixmap()
        if image.loadFromData(png, "PNG"):
            self.thumbnail.setPixmap(image.scaled(
                214, 103, Qt.AspectRatioMode.KeepAspectRatio,
                Qt.TransformationMode.SmoothTransformation))
            self.thumbnail.setText("")


class Carousel(QWidget):
    def __init__(self):
        super().__init__()
        self.tasks: list[Task] = []
        self.cards: dict[int, TaskCard] = {}
        self.busy = False
        self.signals = Signals()
        self.signals.listed.connect(self.render)
        self.signals.outcome.connect(self.set_status)
        self.signals.preview.connect(self.apply_preview)
        self.signals.preview_done.connect(self.preview_finished)
        self.setWindowTitle("HyperFone — Android-native Recent Tasks")
        self.setMinimumSize(850, 315)
        self.resize(1500, 345)

        root = QVBoxLayout(self)
        controls = QHBoxLayout()
        root.addLayout(controls)
        title = QLabel("HyperFone  /  Native Recent Tasks")
        title.setObjectName("heading")
        controls.addWidget(title)
        controls.addStretch(1)
        controls.addWidget(QLabel("Target display"))
        self.display = QSpinBox()
        self.display.setRange(0, 999)
        self.display.setValue(99)
        controls.addWidget(self.display)
        for text, callback in [
            ("Start native landscape", self.open_landscape),
            ("Refresh tasks", self.refresh),
            ("Load real previews", self.load_previews),
        ]:
            button = QPushButton(text)
            button.clicked.connect(callback)
            controls.addWidget(button)

        self.scroller = QScrollArea()
        self.scroller.setWidgetResizable(True)
        self.scroller.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAsNeeded)
        self.scroller.setVerticalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self.scroller.setFixedHeight(230)
        container = QWidget()
        self.horiz = QHBoxLayout(container)
        self.horiz.setAlignment(Qt.AlignmentFlag.AlignLeft)
        self.scroller.setWidget(container)
        root.addWidget(self.scroller)
        self.status = QLabel("Checking authorised Android task service…")
        root.addWidget(self.status)
        self.setStyleSheet("""
        QWidget { background:#101318; color:#dfe5ed; font-size:12px; }
        #heading { font-size:16px; font-weight:700; }
        QPushButton { background:#252e39; border:1px solid #415064;
                      border-radius:7px; padding:8px; }
        QPushButton:hover { background:#38485b; }
        #taskCard { background:#1c2530; border:1px solid #364456; border-radius:9px; }
        #taskPreview { background:#0b111a; color:#8694a6; border-radius:5px; }
        #taskMeta { color:#9aadc1; font-size:10px; }
        QScrollArea { border:0; }
        """)
        self.refresh()

    def spawn(self, function):
        def job():
            try:
                function()
            except Exception as exc:
                self.signals.outcome.emit(f"TaskBridge: {exc}")
            finally:
                self.busy = False
        if self.busy:
            self.status.setText("TaskBridge: operation already running")
            return
        self.busy = True
        threading.Thread(target=job, daemon=True).start()

    def set_status(self, message: str):
        self.status.setText(message)

    def refresh(self):
        self.status.setText("Reading actual Android recent tasks…")
        def work():
            response = android("list", "50")
            tasks = []
            for line in response.splitlines():
                if not line.startswith("TASK\t"):
                    continue
                parts = line.split("\t")
                if len(parts) != 7:
                    continue
                try:
                    task = Task(int(parts[1]), int(parts[2]), parts[3], parts[4],
                                parts[5], int(parts[6]))
                except ValueError:
                    continue
                # Hide HOME/RECENTS tasks, not real user-app tasks.
                if task.activity_type not in (0, 1) or not task.package:
                    continue
                tasks.append(task)
            if not response.startswith("TASKBRIDGE\t1"):
                raise RuntimeError("Unexpected Android task-service reply")
            self.signals.listed.emit(tasks, f"{len(tasks)} native Android tasks")
        self.spawn(work)

    def render(self, tasks, status: str):
        self.tasks = tasks
        while self.horiz.count():
            item = self.horiz.takeAt(0)
            if item.widget():
                item.widget().deleteLater()
        self.cards = {}
        for task in tasks:
            card = TaskCard(task, self.activate)
            self.horiz.addWidget(card)
            self.cards[task.id] = card
        self.set_status(status + " · Click a card to activate that exact task ID")

    def activate(self, task: Task):
        display_id = self.display.value()
        self.set_status(f"Requesting task {task.id} on display {display_id}…")
        def work():
            response = android("activate", str(task.id), str(display_id))
            if not response.startswith("ACTIVATED\t"):
                raise RuntimeError(response.strip())
            self.signals.outcome.emit(
                f"Android accepted task {task.id} activation on display {display_id}")
        self.spawn(work)

    def load_previews(self):
        if not self.tasks:
            self.set_status("Refresh tasks before requesting snapshots")
            return
        self.set_status("Requesting Android-owned task snapshots (permissions enforced)…")
        def work():
            count = 0
            # First denial stops all further requests: no unauthorised workarounds.
            for task in self.tasks[:8]:
                path = f"/data/local/tmp/hyperfone-taskbridge-{task.id}.png"
                try:
                    android("snapshot", str(task.id), path, timeout=12)
                    try:
                        png = run(["adb", "-s", SERIAL, "exec-out", "cat", path], timeout=12)
                    finally:
                        run(["adb", "-s", SERIAL, "shell", "rm", path], timeout=7)
                    if not png.startswith(b"\x89PNG\r\n\x1a\n"):
                        raise RuntimeError("Task snapshot was not PNG")
                    self.signals.preview.emit(task.id, png)
                    count += 1
                except Exception as exc:
                    self.signals.preview_done.emit(
                        f"Loaded {count} real snapshots; Android denied/unavailable for task "
                        f"{task.id}: {exc}")
                    return
            self.signals.preview_done.emit(f"Loaded {count} actual Android task snapshots")
        self.spawn(work)

    def apply_preview(self, task_id: int, png: bytes):
        card = self.cards.get(task_id)
        if card:
            card.set_preview(png)

    def preview_finished(self, message: str):
        self.set_status(message)

    def open_landscape(self):
        ps = run(["ps", "-eo", "comm,args"]).decode("utf-8", "replace")
        if any(line.startswith("scrcpy ") and "HyperFone Native Landscape" in line
               for line in ps.splitlines()):
            self.set_status("Native landscape scrcpy already running; left unchanged")
            return
        with open(LAUNCH_LOG, "ab", buffering=0) as log:
            proc = subprocess.Popen([
                SCRCPY, "--serial", SERIAL, "--no-audio", "--video-codec=h264",
                "--new-display=1920x1080/200", "--start-app=com.android.settings",
                "--mouse=sdk", "--keyboard=sdk",
                "--window-title=HyperFone Native Landscape",
                "--window-width=1600", "--window-height=900",
            ], stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
               start_new_session=True)
        self.set_status(f"Native landscape starting (PID {proc.pid}); detecting Android display ID…")
        QTimer.singleShot(4500, self.detect_display)

    def detect_display(self):
        try:
            with open(LAUNCH_LOG, encoding="utf-8", errors="replace") as log:
                content = log.read()
            ids = re.findall(r"New display: \d+x\d+/\d+ \(id=(\d+)\)", content)
            if not ids:
                self.set_status("Native display ID not reported; check scrcpy log")
                return
            actual = int(ids[-1])
            self.display.setValue(actual)
            self.set_status(f"Native landscape uses Android display {actual}; ready for task activation")
        except Exception as error:
            self.set_status(f"Display detection failed: {error}")


if __name__ == "__main__":
    import sys
    app = QApplication(sys.argv)
    window = Carousel()
    window.show()
    raise SystemExit(app.exec())
