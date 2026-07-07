#!/usr/bin/env python
"""record-and-replay — LITE masaüstü kaydedici (varsayılan motor).

Codex'in Record & Replay felsefesi: video YOK, sürekli ekran okuma YOK.
Sadece:
  - global mouse/klavye event'leri (pynput — macOS/Windows/Linux)
  - aktif pencere değişimleri (1 sn'de bir yoklanır, değişince yazılır)
  - TIK ANINDA tek screenshot (yarı çözünürlük JPEG; 700 ms'de en fazla 1)

Tek süreç, thread tabanlı → multiprocessing yok, CPU yükü ~%1-3.
Çıktı: <outDir>/desktop-events.jsonl + <outDir>/screens/*.jpg
Durdurma: <outDir>/STOP dosyası (sinyalsiz — Windows'ta da birebir çalışır)
veya süre limiti.

Usage: desktop-lite-recorder.py <outDir> <name> <minutes>

İzinler: macOS → Input Monitoring + Screen Recording (+ pencere başlığı için
Accessibility önerilir); Windows → yönetici gerekmez; Linux → X11 oturumu.
"""

import json
import sys
import threading
import time
from pathlib import Path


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

    def emit(evt: dict) -> None:
        nonlocal seq
        with lock:
            seq += 1
            fh.write(json.dumps({"seq": seq, "t": round((time.time() - t0) * 1000), **evt},
                                ensure_ascii=False) + "\n")
            fh.flush()

    # --- aktif pencere yoklaması (1 sn) — platforma göre en ucuz yol ---------
    def get_window():
        try:
            if sys.platform == "darwin":
                from AppKit import NSWorkspace
                app = NSWorkspace.sharedWorkspace().frontmostApplication()
                return app.localizedName() if app else None
            if sys.platform == "win32":
                import ctypes
                hwnd = ctypes.windll.user32.GetForegroundWindow()
                length = ctypes.windll.user32.GetWindowTextLengthW(hwnd)
                buf = ctypes.create_unicode_buffer(length + 1)
                ctypes.windll.user32.GetWindowTextW(hwnd, buf, length + 1)
                return buf.value or None
            # Linux (X11): xdotool varsa
            import subprocess
            r = subprocess.run(["xdotool", "getactivewindow", "getwindowname"],
                               capture_output=True, text=True, timeout=2)
            return r.stdout.strip() or None
        except Exception:
            return None

    running = threading.Event()
    running.set()

    def window_poller() -> None:
        last = None
        while running.is_set():
            title = get_window()
            if title and title != last:
                last = title
                emit({"kind": "window", "title": title[:200]})
            time.sleep(1.0)

    # --- tık anında screenshot (yarı çözünürlük JPEG, 700 ms'de en fazla 1) ---
    last_shot = [0.0]

    def take_screenshot(tag: str) -> str | None:
        now = time.time()
        if now - last_shot[0] < 0.7:
            return None
        last_shot[0] = now
        try:
            import mss
            from PIL import Image
            with mss.mss() as sct:
                mon = sct.monitors[1]
                raw = sct.grab(mon)
                img = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")
                img = img.resize((img.width // 2, img.height // 2))
                # Epoch-ms adı: pause/resume bölümleri arasında çakışma olmaz.
                fname = f"{tag}-{round(now * 1000)}.jpg"
                img.save(screens_dir / fname, "JPEG", quality=60)
                return fname
        except Exception as e:
            emit({"kind": "session", "type": "screenshot_error", "message": str(e)[:200]})
            return None

    # --- input dinleyicileri (pynput; thread — multiprocessing YOK) -----------
    from pynput import keyboard, mouse

    def on_click(x, y, button, pressed):
        if not pressed:
            return
        shot = take_screenshot("click")
        emit({"kind": "input", "type": "click", "x": int(x), "y": int(y),
              "button": str(button).replace("Button.", ""), "screenshot": shot})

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

    mouse_listener = mouse.Listener(on_click=on_click, on_scroll=on_scroll)
    kb_listener = keyboard.Listener(on_press=on_press)
    mouse_listener.start()
    kb_listener.start()
    threading.Thread(target=window_poller, daemon=True).start()

    emit({"kind": "session", "type": "started", "name": name,
          "platform": sys.platform, "timeLimitMinutes": minutes})
    print("READY", flush=True)

    deadline = t0 + minutes * 60
    reason = "time_limit"
    while time.time() < deadline:
        if stop_file.exists():
            reason = "stop_file"
            break
        time.sleep(1)

    running.clear()
    mouse_listener.stop()
    kb_listener.stop()
    emit({"kind": "session", "type": "stopping", "reason": reason})
    fh.close()
    print("DONE", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
