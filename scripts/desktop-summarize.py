#!/usr/bin/env python3
"""record-and-replay — masaüstü kaydı (desktop-events.jsonl) özetleyici.

Lite kaydedicinin ham event akışını skill üretimine uygun kompakt bir markdown
zaman çizelgesine indirger: pencere değişimleri başlık olur, ardışık tuş
vuruşları yazı bloklarına birleştirilir, tıklar screenshot referanslarıyla
verilir. Duraklatma bölümlerini (desktop-events-partN.jsonl) sırayla birleştirir.

Kullanım:
    desktop-summarize.py <sessionDir|desktop-events.jsonl> [--full]

Sadece stdlib kullanır; herhangi bir python3 ile çalışır.
"""

import json
import re
import sys
from pathlib import Path

SENSITIVE_HINT = (
    "UYARI: masaüstü kaydında MASKELEME YOKTUR — her tuş vuruşu ve ekran "
    "görüntüsü hamdır. Şifre/OTP/kart verisi görürsen özet ve skill'lerde "
    "asla aynen kullanma; placeholder yaz."
)

SPECIAL_KEYS = {
    "enter": "⏎", "tab": "⇥", "backspace": "⌫", "esc": "⎋",
    "space": " ", "delete": "⌦",
}

MODIFIERS = {"shift", "shift_r", "ctrl", "ctrl_r", "alt", "alt_r", "alt_gr",
             "cmd", "cmd_r", "caps_lock"}


def fmt_ts(ms: float) -> str:
    s = int(ms / 1000)
    return f"[{s // 60:02d}:{s % 60:02d}]"


def summarize_jsonl(file: Path, out: list, full: bool):
    """Tek bir desktop-events.jsonl bölümünü out listesine ekler."""
    n_actions = n_windows = 0
    task = "?"
    text_buf: list[str] = []
    text_start = None

    def flush_text():
        nonlocal text_buf, text_start
        if text_buf:
            out.append(f"- {fmt_ts(text_start)} type → \"{''.join(text_buf)}\"")
            text_buf = []
            text_start = None

    with open(file, encoding="utf-8") as fh:
        for line in fh:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            kind = e.get("kind")
            t = e.get("t", 0)
            if kind == "session":
                if e.get("type") == "started":
                    task = e.get("name", "?")
                    out.append(f"- {fmt_ts(t)} ▶ session started (limit: {e.get('timeLimitMinutes')}m)")
                elif e.get("type") == "stopping":
                    flush_text()
                    out.append(f"- {fmt_ts(t)} ■ session stopped ({e.get('reason')})")
                elif full:
                    out.append(f"- {fmt_ts(t)} {e.get('type')}")
            elif kind == "window":
                flush_text()
                n_windows += 1
                out.append("")
                out.append(f"## {e.get('title')}")
            elif kind == "input":
                n_actions += 1
                typ = e.get("type")
                if typ == "press":
                    ch = e.get("char")
                    key = (e.get("key") or "").lower()
                    if ch:
                        if text_start is None:
                            text_start = t
                        text_buf.append(ch)
                    elif key == "space":
                        if text_start is None:
                            text_start = t
                        text_buf.append(" ")
                    elif key and key not in MODIFIERS:
                        flush_text()
                        out.append(f"- {fmt_ts(t)} press {SPECIAL_KEYS.get(key, key)}")
                elif typ == "click":
                    flush_text()
                    shot = f" [screens/{e['screenshot']}]" if e.get("screenshot") else ""
                    out.append(f"- {fmt_ts(t)} click ({e.get('button')}) @ ({e.get('x')},{e.get('y')}){shot}")
                elif typ == "scroll" and full:
                    out.append(f"- {fmt_ts(t)} scroll @ ({e.get('x')},{e.get('y')})")
    flush_text()
    return task, n_actions, n_windows


def part_number(p: Path) -> int:
    m = re.search(r"-part(\d+)\.jsonl$", p.name)
    return int(m.group(1)) if m else 10**9  # güncel bölüm en sona


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    full = "--full" in sys.argv

    if not args:
        print(__doc__, file=sys.stderr)
        return 2

    target = Path(args[0]).expanduser()
    if target.is_dir():
        files = sorted(target.glob("desktop-events-part*.jsonl"), key=part_number)
        if (target / "desktop-events.jsonl").exists():
            files.append(target / "desktop-events.jsonl")
    else:
        files = [target]

    files = [f for f in files if f.exists()]
    if not files:
        print(f"kayıt bulunamadı: {target}", file=sys.stderr)
        return 1

    out: list = []
    total_actions = total_windows = 0
    task = "?"
    for i, f in enumerate(files):
        if len(files) > 1:
            out.append("")
            if i > 0:
                out.append(f"--- ⏸ kayıt duraklatıldı / ▶ bölüm {i + 1} ---")
            else:
                out.append(f"--- bölüm {i + 1} ---")
        t, a, w = summarize_jsonl(f, out, full)
        task = t
        total_actions += a
        total_windows += w

    screens = (target if target.is_dir() else target.parent) / "screens"
    n_screens = len(list(screens.glob("*.jpg"))) if screens.exists() else 0

    MAX_LINES = 500
    if not full and len(out) > MAX_LINES:
        dropped = len(out) - MAX_LINES
        out = out[:MAX_LINES]
        out.append("")
        out.append(f"… {dropped} satır kırpıldı — --full ile tekrar çalıştır.")

    parts_note = f", {len(files)} bölüm" if len(files) > 1 else ""
    print(f"# Masaüstü kayıt özeti — görev: {task}")
    print(f"_{total_actions} input event, {total_windows} pencere değişimi, {n_screens} screenshot{parts_note}._")
    print(f"_{SENSITIVE_HINT}_")
    print("\n".join(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
