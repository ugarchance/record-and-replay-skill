#!/usr/bin/env python3
"""record-and-replay — masaüstü kaydı (OpenAdapt recording.db) özetleyici.

Ham action_event akışını skill üretimine uygun kompakt bir markdown zaman
çizelgesine indirger: pencere değişimleri başlık olur, ardışık tuş vuruşları
yazı bloklarına birleştirilir, tıklar pencere bağlamıyla verilir.

Bir oturum dizini verildiğinde duraklatma bölümlerini (recording-partN.db,
desktop-record.sh pause/resume üretir) sırasıyla tek çizelgede birleştirir.

Kullanım:
    desktop-summarize.py <sessionDir|recording.db> [--full] [--dump-screens <dir> [--every N]]

--dump-screens: screenshot blob'larını PNG olarak diske yazar (her N'incisi,
varsayılan 10) — ajan bunları görsel bağlam için okuyabilir.

Sadece stdlib kullanır (sqlite3); herhangi bir python3 ile çalışır.
"""

import json
import re
import sqlite3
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


def fmt_ts(seconds: float) -> str:
    s = int(seconds)
    return f"[{s // 60:02d}:{s % 60:02d}]"


def summarize_db(db_path: Path, out: list, full: bool, dump_dir, every: int, seg: str):
    """Tek bir recording.db'yi out listesine ekler; (task, sayımlar) döner."""
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row

    rec = con.execute("SELECT * FROM recording ORDER BY id LIMIT 1").fetchone()
    t0 = float(rec["timestamp"]) if rec else 0.0

    windows = {
        row["timestamp"]: (row["title"] or "(başlıksız pencere)")
        for row in con.execute("SELECT timestamp, title FROM window_event")
    }

    actions = con.execute(
        "SELECT * FROM action_event WHERE disabled IS NOT 1 ORDER BY timestamp"
    ).fetchall()

    current_window = None
    text_buf: list[str] = []
    text_start = None

    def flush_text():
        nonlocal text_buf, text_start
        if text_buf:
            typed = "".join(text_buf)
            out.append(f"- {fmt_ts(text_start - t0)} type → \"{typed}\"")
            text_buf = []
            text_start = None

    def set_window(ts):
        nonlocal current_window
        title = windows.get(ts)
        if title and title != current_window:
            flush_text()
            current_window = title
            out.append("")
            out.append(f"## {title}")

    for a in actions:
        name = a["name"] or ""
        ts = float(a["timestamp"])
        set_window(a["window_event_timestamp"])

        if name in ("press", "release"):
            if name == "release":
                continue
            ch = a["key_char"]
            key = (a["key_name"] or a["canonical_key_name"] or "").lower()
            if ch:
                if text_start is None:
                    text_start = ts
                text_buf.append(ch)
            elif key in ("space",):
                if text_start is None:
                    text_start = ts
                text_buf.append(" ")
            elif key:
                if key in ("shift", "ctrl", "alt", "cmd", "caps_lock"):
                    continue
                flush_text()
                out.append(f"- {fmt_ts(ts - t0)} press {SPECIAL_KEYS.get(key, key)}")
        elif name in ("click", "doubleclick", "singleclick"):
            if a["mouse_pressed"] in (0, False):
                continue
            flush_text()
            btn = a["mouse_button_name"] or "left"
            x, y = a["mouse_x"], a["mouse_y"]
            seg_desc = a["active_segment_description"]
            label = f' "{seg_desc}"' if seg_desc else ""
            out.append(
                f"- {fmt_ts(ts - t0)} {name} ({btn}) @ "
                f"({int(x or 0)},{int(y or 0)}){label}"
            )
        elif name == "scroll":
            if full:
                out.append(f"- {fmt_ts(ts - t0)} scroll")
        elif name == "type":
            flush_text()
            chars = a["key_char"] or ""
            out.append(f"- {fmt_ts(ts - t0)} type → \"{chars}\"")
        elif full:
            out.append(f"- {fmt_ts(ts - t0)} {name}")

    flush_text()

    n_screens = con.execute("SELECT count(*) FROM screenshot").fetchone()[0]

    if dump_dir:
        dump_dir.mkdir(parents=True, exist_ok=True)
        rows = con.execute(
            "SELECT id, timestamp, png_data FROM screenshot ORDER BY timestamp"
        ).fetchall()
        dumped = 0
        for idx, row in enumerate(rows):
            if idx % every != 0 or not row["png_data"]:
                continue
            ts_rel = int(float(row["timestamp"]) - t0)
            (dump_dir / f"{seg}screen-{ts_rel:05d}s-id{row['id']}.png").write_bytes(
                row["png_data"]
            )
            dumped += 1
        if dumped:
            out.append("")
            out.append(f"_{dumped} ekran görüntüsü yazıldı → {dump_dir}_")

    task = rec["task_description"] if rec else "?"
    con.close()
    return task, len(actions), len(windows), n_screens


def summarize_jsonl(file: Path, out: list, full: bool):
    """Lite motorun desktop-events.jsonl formatını özetler."""
    n_actions = n_windows = n_screens = 0
    task = "?"
    text_buf: list[str] = []
    text_start = None

    def fmt(ms):
        return fmt_ts(ms / 1000.0)

    def flush_text():
        nonlocal text_buf, text_start
        if text_buf:
            out.append(f"- {fmt(text_start)} type → \"{''.join(text_buf)}\"")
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
                    out.append(f"- {fmt(t)} ▶ session started (limit: {e.get('timeLimitMinutes')}m)")
                elif e.get("type") == "stopping":
                    flush_text()
                    out.append(f"- {fmt(t)} ■ session stopped ({e.get('reason')})")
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
                    elif key and key not in ("shift", "shift_r", "ctrl", "alt", "cmd", "caps_lock"):
                        flush_text()
                        out.append(f"- {fmt(t)} press {SPECIAL_KEYS.get(key, key)}")
                elif typ == "click":
                    flush_text()
                    shot = f" [screens/{e['screenshot']}]" if e.get("screenshot") else ""
                    out.append(f"- {fmt(t)} click ({e.get('button')}) @ ({e.get('x')},{e.get('y')}){shot}")
                elif typ == "scroll" and full:
                    out.append(f"- {fmt(t)} scroll @ ({e.get('x')},{e.get('y')})")
    flush_text()
    return task, n_actions, n_windows, n_screens


def part_number(p: Path) -> int:
    m = re.search(r"-part(\d+)\.(?:db|jsonl)$", p.name)
    return int(m.group(1)) if m else 10**9  # güncel bölüm en sona


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    full = "--full" in sys.argv
    dump_dir = None
    if "--dump-screens" in sys.argv:
        i = sys.argv.index("--dump-screens")
        if i + 1 < len(sys.argv):
            dump_dir = Path(sys.argv[i + 1])
            if str(dump_dir) in args:
                args.remove(str(dump_dir))
    every = 10
    if "--every" in sys.argv:
        i = sys.argv.index("--every")
        if i + 1 < len(sys.argv):
            every = max(1, int(sys.argv[i + 1]))
            if sys.argv[i + 1] in args:
                args.remove(sys.argv[i + 1])

    if not args:
        print(__doc__, file=sys.stderr)
        return 2

    target = Path(args[0]).expanduser()
    if target.is_dir():
        # Duraklatma bölümleri sırayla, güncel bölüm en sonda. Her iki motorun
        # formatı da desteklenir (lite: desktop-events.jsonl, openadapt: recording.db).
        dbs = sorted(
            list(target.glob("recording-part*.db")) + list(target.glob("desktop-events-part*.jsonl")),
            key=part_number,
        )
        for current in ("recording.db", "desktop-events.jsonl"):
            if (target / current).exists():
                dbs.append(target / current)
    else:
        dbs = [target]

    dbs = [d for d in dbs if d.exists()]
    if not dbs:
        print(f"kayıt bulunamadı: {target}", file=sys.stderr)
        return 1

    out: list = []
    totals = [0, 0, 0]
    task = "?"
    for i, db in enumerate(dbs):
        if len(dbs) > 1:
            out.append("")
            if i > 0:
                out.append(f"--- ⏸ kayıt duraklatıldı / ▶ bölüm {i + 1} ---")
            else:
                out.append(f"--- bölüm {i + 1} ---")
        seg = f"part{i + 1}-" if len(dbs) > 1 else ""
        if db.suffix == ".jsonl":
            t, a, w, s = summarize_jsonl(db, out, full)
        else:
            t, a, w, s = summarize_db(db, out, full, dump_dir, every, seg)
        task = t
        totals[0] += a
        totals[1] += w
        totals[2] += s
    # Lite motorun screenshot'ları dosya olarak durur (JPEG); saydır.
    screens = target / "screens" if target.is_dir() else None
    if screens and screens.exists():
        totals[2] += len(list(screens.glob("*.jpg")))

    MAX_LINES = 500
    if not full and len(out) > MAX_LINES:
        dropped = len(out) - MAX_LINES
        out = out[:MAX_LINES]
        out.append("")
        out.append(f"… {dropped} satır kırpıldı — --full ile tekrar çalıştır.")

    parts_note = f", {len(dbs)} bölüm" if len(dbs) > 1 else ""
    print(f"# Masaüstü kayıt özeti — görev: {task}")
    print(f"_{totals[0]} action event, {totals[1]} pencere olayı, {totals[2]} screenshot{parts_note}._")
    print(f"_{SENSITIVE_HINT}_")
    print("\n".join(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
