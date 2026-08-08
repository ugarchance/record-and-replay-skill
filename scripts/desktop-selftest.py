#!/usr/bin/env python
"""record-and-replay — end-to-end self-test for the desktop engine.

The desktop counterpart of recorder.mjs --self-test. It injects fake listeners in
place of pynput so the whole engine runs WITHOUT Input Monitoring permission,
verifying event ordering, the worker queue, screenshot writing, AX target
joining, STOP finalization and the summarizer's output.

Usage: .venv-desktop/bin/python scripts/desktop-selftest.py
Exit code 0 → PASS.
"""

import importlib.util
import json
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
LISTENERS = []


class FakeButton:
    def __str__(self):
        return "Button.left"


class FakeListener:
    def __init__(self, **handlers):
        self.handlers = handlers

    def start(self):
        LISTENERS.append(self)

    def wait(self):
        pass

    def stop(self):
        pass


def install_fake_pynput():
    import types
    mouse = types.ModuleType("pynput.mouse")
    keyboard = types.ModuleType("pynput.keyboard")
    mouse.Listener = FakeListener
    keyboard.Listener = FakeListener
    pynput = types.ModuleType("pynput")
    pynput.mouse = mouse
    pynput.keyboard = keyboard
    sys.modules["pynput"] = pynput
    sys.modules["pynput.mouse"] = mouse
    sys.modules["pynput.keyboard"] = keyboard


def load_recorder():
    spec = importlib.util.spec_from_file_location(
        "rr_lite", HERE / "desktop-lite-recorder.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def read_events(path: Path):
    return [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]


def wait_for(predicate, timeout=20.0, interval=0.1):
    end = time.time() + timeout
    while time.time() < end:
        if predicate():
            return True
        time.sleep(interval)
    return False


def main() -> int:
    install_fake_pynput()
    recorder = load_recorder()

    out_dir = Path(tempfile.mkdtemp(prefix="rr-desktop-selftest-"))
    events_path = out_dir / "desktop-events.jsonl"
    failures = []

    sys.argv = ["desktop-lite-recorder.py", str(out_dir), "selftest", "2"]
    thread = threading.Thread(target=recorder.main, daemon=True)
    thread.start()

    if not wait_for(lambda: len(LISTENERS) >= 2 and events_path.exists()):
        print("FAIL: recorder did not start")
        return 1
    mouse_l = next(l for l in LISTENERS if "on_click" in l.handlers)
    kb_l = next(l for l in LISTENERS if "on_press" in l.handlers)

    # --- synthetic user flow ------------------------------------------------
    mouse_l.handlers["on_click"](120, 240, FakeButton(), True)
    mouse_l.handlers["on_click"](120, 240, FakeButton(), False)  # button up → must be ignored

    class K:
        def __init__(self, char=None, name=None):
            if char is not None:
                self.char = char
            if name is not None:
                self.name = name

    for ch in "hello":
        kb_l.handlers["on_press"](K(char=ch))
    kb_l.handlers["on_press"](K(name="enter"))

    # Rate limit: a second click within 700 ms must NOT produce a screenshot.
    mouse_l.handlers["on_click"](300, 300, FakeButton(), True)
    time.sleep(0.9)
    mouse_l.handlers["on_click"](500, 400, FakeButton(), True)

    for _ in range(3):
        mouse_l.handlers["on_scroll"](10, 10, 0, -1)  # 1 s debounce → 1 event

    time.sleep(1.0)
    (out_dir / "STOP").write_text("stop\n")
    if not wait_for(lambda: not thread.is_alive(), timeout=25):
        failures.append("recorder did not exit after STOP")

    events = read_events(events_path)
    by = lambda k, t=None: [e for e in events
                            if e.get("kind") == k and (t is None or e.get("type") == t)]

    clicks = by("input", "click")
    presses = by("input", "press")
    scrolls = by("input", "scroll")
    targets = by("target")
    stopping = by("session", "stopping")

    if len(clicks) != 3:
        failures.append(f"expected 3 clicks, found {len(clicks)} (a mouse-up may have leaked)")
    if len(presses) != 6:
        failures.append(f"expected 6 key presses, found {len(presses)}")
    if len(scrolls) != 1:
        failures.append(f"scroll debounce failed: {len(scrolls)} events")
    if not stopping or stopping[0].get("reason") != "stop_file":
        failures.append("did not finalize via the STOP file")

    # Every target line must join back to a real click seq.
    click_seqs = {c["seq"] for c in clicks}
    orphan = [t for t in targets if t.get("forSeq") not in click_seqs]
    if orphan:
        failures.append(f"{len(orphan)} target lines join to no click")

    shots = sorted((out_dir / "screens").glob("*.jpg"))
    shot_events = [t for t in targets if t.get("screenshot")]
    if len(shots) != len(shot_events):
        failures.append(f"{len(shot_events)} screenshot events but {len(shots)} files on disk")
    # Clicks 1 and 2 fall within 700 ms → exactly 2 frames for 3 clicks.
    if shots and len(shots) != 2:
        failures.append(f"screenshot rate limit failed: {len(shots)} frames (2 expected)")

    # The summarizer must be able to read this recording.
    summary = subprocess.run([sys.executable, str(HERE / "desktop-summarize.py"), str(out_dir)],
                             capture_output=True, text=True)
    if summary.returncode != 0:
        failures.append(f"summarizer failed: {summary.stderr.strip()[:200]}")
    elif 'type → "hello"' not in summary.stdout:
        failures.append("summarizer did not coalesce the typed block")

    print(f"clicks={len(clicks)} keys={len(presses)} scroll={len(scrolls)} "
          f"targets={len(targets)} screenshots={len(shots)}")
    if failures:
        for f in failures:
            print("  ✗", f)
        print("DESKTOP SELF-TEST FAIL")
        print(f"inspect the recording at: {out_dir}")
        return 1
    print("DESKTOP SELF-TEST PASS")
    subprocess.run(["rm", "-rf", str(out_dir)])
    return 0


if __name__ == "__main__":
    sys.exit(main())
