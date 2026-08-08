#!/usr/bin/env python
"""record-and-replay — LITE desktop recorder (the default engine).

Codex's Record & Replay philosophy: NO video, NO continuous screen reading.
Only:
  - global mouse/keyboard events (pynput — macOS/Windows/Linux)
  - active window/title changes (polled once a second, written on change)
  - ONE screenshot AT EACH CLICK (half-resolution JPEG; at most 1 per 700 ms)
  - on macOS, the accessibility (AX) description of the clicked element, so the
    target is semantic ("AXButton / Save") rather than a coordinate

The heavy work (screenshot + AX query) runs on a separate worker thread: on
macOS the pynput callback runs on the CGEventTap thread, and blocking there can
get the event tap silently disabled.

Output: <outDir>/desktop-events.jsonl + <outDir>/screens/*.jpg
Stopping: the <outDir>/STOP file (signal-free — works identically on Windows)
or the time limit.

Usage: desktop-lite-recorder.py <outDir> <name> <minutes>

Permissions: macOS → Input Monitoring/Accessibility + Screen Recording; Windows
→ no admin needed; Linux → an X11 session. On macOS permissions are checked at
startup and written out as a `permissions` field.
"""

import json
import queue
import sys
import threading
import time
from pathlib import Path

IS_MAC = sys.platform == "darwin"
IS_WIN = sys.platform == "win32"

SHOT_MIN_INTERVAL = 0.7   # s — minimum gap between two screenshots
SHOT_QUEUE_MAX = 8        # drop new jobs when the worker falls behind
AX_TIMEOUT = 0.25         # s — per AX message, so an unresponsive app cannot hang us
AX_BUDGET = 0.35          # s — total per click; stop collecting attributes past this
AX_ATTRS = ("AXRole", "AXTitle", "AXValue", "AXDescription", "AXHelp", "AXIdentifier")

try:
    from ApplicationServices import (AXUIElementCopyAttributeValue,
                                     AXUIElementCopyElementAtPosition,
                                     AXUIElementCreateApplication,
                                     AXUIElementCreateSystemWide,
                                     AXUIElementSetMessagingTimeout)
except ImportError:
    AXUIElementCreateSystemWide = None


def responsible_app() -> str | None:
    """The app that OWNS the permissions. On macOS a TCC grant binds to the .app
    bundle in the process tree, not to the python binary — users routinely grant
    it to the wrong app, so we report the name explicitly."""
    if not IS_MAC:
        return None
    import os
    import re
    import subprocess
    pid = os.getppid()  # our own interpreter lives in Python.app; start above it
    found = None
    for _ in range(12):
        try:
            r = subprocess.run(["ps", "-o", "ppid=,comm=", "-p", str(pid)],
                               capture_output=True, text=True, timeout=2)
        except Exception:
            break
        parts = r.stdout.strip().split(None, 1)
        if len(parts) != 2:
            break
        parent, comm = parts
        m = re.search(r"/([^/]+)\.app/", comm)
        # Framework bundles (Python.app inside Python.framework) never hold the
        # grant. Of the real bundles, TCC follows the OUTERMOST one — a nested
        # helper .app is not what the user sees in System Settings.
        if m and ".framework/" not in comm:
            found = m.group(1)
        if parent in ("0", "1"):
            break
        pid = int(parent)
    return found


def check_permissions() -> dict:
    """Preflights macOS permissions. Returns empty on other platforms."""
    if not IS_MAC:
        return {}
    perms = {}
    try:
        from ApplicationServices import AXIsProcessTrusted
        perms["inputMonitoring"] = bool(AXIsProcessTrusted())
    except Exception:
        pass
    try:
        from Quartz import CGPreflightScreenCaptureAccess
        perms["screenRecording"] = bool(CGPreflightScreenCaptureAccess())
    except Exception:
        pass
    if False in perms.values():
        app = responsible_app()
        if app:
            perms["grantTo"] = app
    return perms


def make_ax_element():
    """System-wide accessibility root for AX queries (None when unavailable)."""
    if AXUIElementCreateSystemWide is None:
        return None
    try:
        el = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(el, AX_TIMEOUT)
        return el
    except Exception:
        return None


def ax_attr(element, name):
    try:
        err, value = AXUIElementCopyAttributeValue(element, name, None)
    except Exception:
        return None
    return value if err == 0 else None


def ax_describe(root, x, y) -> dict | None:
    """Role/title/value of the element under (x, y) — a semantic target for replay."""
    if root is None:
        return None
    try:
        err, el = AXUIElementCopyElementAtPosition(root, float(x), float(y), None)
    except Exception:
        return None
    if err != 0 or el is None:
        return None
    out = {}
    deadline = time.monotonic() + AX_BUDGET
    for attr in AX_ATTRS:
        value = ax_attr(el, attr)
        if value is not None:
            text = str(value).strip().replace("\n", " ")
            if text:
                out[attr[2:].lower()] = text[:120]
        # AXRole alone already identifies the target; the rest is nice to have.
        if time.monotonic() > deadline:
            break
    return out or None


def ax_window_title(pid: int) -> str | None:
    """Focused window title of the given app (far more distinctive than its name).

    The system-wide element does not answer AXFocusedApplication, so the element
    is built from the frontmost process id instead."""
    if AXUIElementCreateSystemWide is None or not pid:
        return None
    try:
        app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, AX_TIMEOUT)
    except Exception:
        return None
    window = ax_attr(app, "AXFocusedWindow")
    title = ax_attr(window, "AXTitle") if window is not None else None
    if title is None:
        return None
    return str(title).strip() or None


def main() -> int:
    out_dir = Path(sys.argv[1])
    name = sys.argv[2]
    minutes = float(sys.argv[3])

    out_dir.mkdir(parents=True, exist_ok=True)
    screens_dir = out_dir / "screens"
    screens_dir.mkdir(exist_ok=True)
    stop_file = out_dir / "STOP"
    events_path = out_dir / "desktop-events.jsonl"

    t0 = time.time()
    lock = threading.Lock()
    fh = open(events_path, "a", encoding="utf-8")
    seq = 0

    def emit(evt: dict) -> int:
        """Writes the event and returns its sequence number so the worker can reference it."""
        nonlocal seq
        with lock:
            seq += 1
            n = seq
            fh.write(json.dumps({"seq": n, "t": round((time.time() - t0) * 1000), **evt},
                                ensure_ascii=False) + "\n")
            fh.flush()
        return n

    # --- heavy-work queue: screenshot + AX query NEVER run on the tap thread ---
    jobs: queue.Queue = queue.Queue(maxsize=SHOT_QUEUE_MAX)
    dropped = [0]

    def capture_worker() -> None:
        sct = None
        ax_root = make_ax_element()
        # Without the screenshot dependencies we still collect AX target info.
        try:
            try:
                from mss import MSS as mss_factory
            except ImportError:
                from mss import mss as mss_factory
            from PIL import Image
        except Exception as e:
            mss_factory = Image = None
            emit({"kind": "session", "type": "screenshot_unavailable", "message": str(e)[:200]})

        def monitor_for(x, y):
            for mon in sct.monitors[1:]:
                if (mon["left"] <= x < mon["left"] + mon["width"]
                        and mon["top"] <= y < mon["top"] + mon["height"]):
                    return mon
            return sct.monitors[1]

        def handle(job):
            nonlocal sct
            info = {"kind": "target", "forSeq": job["seq"]}
            target = ax_describe(ax_root, job["x"], job["y"])
            if target:
                info.update(target)
            if job["shot"] and mss_factory is not None:
                try:
                    if sct is None:
                        sct = mss_factory()
                    raw = sct.grab(monitor_for(job["x"], job["y"]))
                    img = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")
                    img = img.resize((img.width // 2, img.height // 2), Image.BILINEAR)
                    img.save(screens_dir / job["shot"], "JPEG", quality=60)
                    info["screenshot"] = job["shot"]
                except Exception as e:
                    info["screenshotError"] = str(e)[:200]
            if len(info) > 2:
                emit(info)

        while True:
            job = jobs.get()
            if job is None:
                break
            try:
                handle(job)
            except Exception as e:
                # A dying worker would silently stop annotating every later click.
                emit({"kind": "session", "type": "capture_error", "message": str(e)[:200]})

    worker = threading.Thread(target=capture_worker, daemon=True)
    worker.start()

    # --- active window polling (1 s) — cheapest path per platform -------------
    finishing = threading.Event()

    def window_poller() -> None:
        get_title = None
        if IS_MAC:
            try:
                from AppKit import NSWorkspace
            except ImportError:
                NSWorkspace = None

            def get_title():
                if NSWorkspace is None:
                    return None
                app = NSWorkspace.sharedWorkspace().frontmostApplication()
                if app is None:
                    return None
                app_name = app.localizedName()
                win = ax_window_title(app.processIdentifier())
                if app_name and win and win != app_name:
                    return f"{app_name} — {win}"
                return win or app_name
        elif IS_WIN:
            import ctypes

            def get_title():
                user32 = ctypes.windll.user32
                hwnd = user32.GetForegroundWindow()
                length = user32.GetWindowTextLengthW(hwnd)
                buf = ctypes.create_unicode_buffer(length + 1)
                user32.GetWindowTextW(hwnd, buf, length + 1)
                return buf.value or None
        else:
            import shutil
            import subprocess
            if shutil.which("xdotool"):
                def get_title():
                    r = subprocess.run(["xdotool", "getactivewindow", "getwindowname"],
                                       capture_output=True, text=True, timeout=2)
                    return r.stdout.strip() or None
            else:
                emit({"kind": "session", "type": "window_tracking_unavailable",
                      "hint": "install xdotool for window titles on Linux"})

        if get_title is None:
            return
        last = None
        while not finishing.is_set():
            try:
                title = get_title()
            except Exception:
                title = None
            if title and title != last:
                last = title
                emit({"kind": "window", "title": title[:200]})
            finishing.wait(1.0)

    # --- input listeners (pynput; threads — NO multiprocessing) ---------------
    from pynput import keyboard, mouse

    last_shot = [0.0]

    def on_click(x, y, button, pressed):
        # On macOS this callback runs on the event tap thread: only enqueue here.
        if not pressed:
            return
        now = time.time()
        want_shot = now - last_shot[0] >= SHOT_MIN_INTERVAL
        if want_shot:
            last_shot[0] = now
        n = emit({"kind": "input", "type": "click", "x": int(x), "y": int(y),
                  "button": str(button).replace("Button.", "")})
        try:
            jobs.put_nowait({"seq": n, "x": int(x), "y": int(y),
                             "shot": f"click-{round(now * 1000)}.jpg" if want_shot else None})
        except queue.Full:
            dropped[0] += 1

    scroll_last = [0.0]

    def on_scroll(x, y, dx, dy):
        now = time.time()
        if now - scroll_last[0] < 1.0:
            return
        scroll_last[0] = now
        emit({"kind": "input", "type": "scroll", "x": int(x), "y": int(y)})

    def on_press(key):
        try:
            ch = key.char
        except AttributeError:
            ch = None
        kname = getattr(key, "name", None)
        emit({"kind": "input", "type": "press",
              **({"char": ch} if ch else {}), **({"key": kname} if kname else {})})

    perms = check_permissions()
    mouse_listener = mouse.Listener(on_click=on_click, on_scroll=on_scroll)
    kb_listener = keyboard.Listener(on_press=on_press)
    mouse_listener.start()
    kb_listener.start()
    # wait(): block until the tap is actually installed — no blind window before READY.
    mouse_listener.wait()
    kb_listener.wait()
    threading.Thread(target=window_poller, daemon=True).start()

    emit({"kind": "session", "type": "started", "name": name,
          "platform": sys.platform, "timeLimitMinutes": minutes,
          **({"permissions": perms} if perms else {})})
    # The driver waits for this line; permission state travels machine-readable here.
    print("READY " + json.dumps(perms), flush=True)

    deadline = t0 + minutes * 60
    reason = "time_limit"
    while time.time() < deadline:
        if stop_file.exists():
            reason = "stop_file"
            break
        time.sleep(0.25)

    finishing.set()
    mouse_listener.stop()
    kb_listener.stop()
    # Let the last queued screenshot/AX jobs reach disk (bounded wait). A blocking
    # put would hang forever here if the worker had already died with a full queue.
    try:
        jobs.put(None, timeout=5)
    except queue.Full:
        pass
    worker.join(timeout=10)
    emit({"kind": "session", "type": "stopping", "reason": reason,
          **({"droppedCaptures": dropped[0]} if dropped[0] else {})})
    fh.close()
    print("DONE", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
