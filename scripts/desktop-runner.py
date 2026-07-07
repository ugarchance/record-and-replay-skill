#!/usr/bin/env python
"""record-and-replay — OpenAdapt kayıt runner'ı (desktop-record.mjs tarafından çalıştırılır).

OpenAdapt CLI'ının Ctrl+C tabanlı durdurması arka plan süreçlerinde güvenilir
değil. Bu runner Recorder API'sini doğrudan kullanır ve DOSYA ile durur:
<outDir>/STOP belirdiğinde recorder.stop() çağrılır, with-bloğu çıkışı tüm
writer'ları join edip kaydı düzgün finalize eder. Sinyal yok → Windows'ta da
aynı mekanizma birebir çalışır.

KRİTİK: Tüm iş `if __name__ == "__main__"` altındadır. OpenAdapt multiprocessing
(spawn) kullanır; korumasız modül-seviyesi kod her worker child'da yeniden
çalışıp süreç patlaması yaratır (Recorder'ın Recorder'ı...).

Usage: desktop-runner.py <outDir> <name> <minutes> <video|images>
"""

import sys


def main() -> int:
    import os
    import time
    from pathlib import Path

    out_dir = Path(sys.argv[1])
    name = sys.argv[2]
    minutes = float(sys.argv[3])
    mode = sys.argv[4] if len(sys.argv) > 4 else "images"

    stop_file = out_dir / "STOP"
    # Recorder("./<name>") kayıt dizinini CWD altına yazar → recordings kökünden çalış.
    os.chdir(out_dir.parent)

    from openadapt_capture import Recorder

    with Recorder(
        f"./{name}",
        task_description=name,
        capture_video=(mode == "video"),
        capture_audio=False,
    ) as recorder:
        if not recorder.wait_for_ready(timeout=90):
            print("ERROR: recorder not ready", flush=True)
            recorder.stop()
            return 1
        print("READY", flush=True)
        deadline = time.time() + minutes * 60
        while recorder.is_recording and time.time() < deadline:
            if stop_file.exists():
                break
            time.sleep(1)
        recorder.stop()
        # with-bloğu çıkışı: writer kuyrukları drain edilir, kayıt finalize olur.

    print("DONE", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
