"""Comprime audiobooks (.m4a/.mp3/.wav) para voz mono leve otimizada para celular.

Reduz cerca de 80% a 85% do tamanho (128 kbps estereo -> 20 kbps mono AAC 22 kHz)
mantendo voz nitida, seek instantaneo (+faststart) e compatibilidade total em
Android WebView, Windows Tauri e navegadores.

Uso:
  python scripts/comprimir_audio.py audio/cisne-negro
  python scripts/comprimir_audio.py audio/cisne-negro/cap-02.m4a --bitrate 20k
  python scripts/comprimir_audio.py audio/cisne-negro --force
"""

from __future__ import annotations

import argparse
import glob
import os
import pathlib
import shutil
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def find_bin(name: str) -> str:
    found = shutil.which(name)
    if found:
        return found
    if os.name == "nt":
        pattern = os.path.expandvars(
            rf"%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg*\*\bin\{name}.exe"
        )
        matches = glob.glob(pattern)
        if matches:
            return matches[0]
    raise FileNotFoundError(f"Binario '{name}' nao encontrado no PATH.")


def probe_audio(ffprobe: str, path: pathlib.Path) -> tuple[int, float]:
    out = subprocess.check_output(
        [
            ffprobe,
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=bit_rate:format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        text=True,
    ).strip().splitlines()
    bitrate = int(out[0]) if out and out[0].isdigit() else 0
    duration = float(out[1]) if len(out) > 1 else 0.0
    return bitrate, duration


def parse_kbps(spec: str) -> int:
    s = spec.strip().lower().rstrip("k")
    return int(float(s) * 1000)


def compress_file(
    ffmpeg: str,
    ffprobe: str,
    src: pathlib.Path,
    bitrate: str = "20k",
    sample_rate: int = 22050,
    force: bool = False,
) -> tuple[int, int, bool]:
    before = src.stat().st_size
    cur_br, _ = probe_audio(ffprobe, src)
    target_bps = parse_kbps(bitrate)
    if not force and cur_br and cur_br <= int(target_bps * 1.35):
        return before, before, True

    dst = src.with_suffix(".m4a")
    tmp = src.with_name(src.stem + ".tmp.m4a")
    cmd = [
        ffmpeg,
        "-y",
        "-i",
        str(src),
        "-vn",
        "-ac",
        "1",
        "-ar",
        str(sample_rate),
        "-c:a",
        "aac",
        "-b:a",
        bitrate,
        "-movflags",
        "+faststart",
        str(tmp),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0 or not tmp.exists() or tmp.stat().st_size == 0:
        if tmp.exists():
            tmp.unlink()
        raise RuntimeError(f"ffmpeg falhou em {src.name}: {proc.stderr[-300:]}")

    after = tmp.stat().st_size
    shutil.move(str(tmp), str(dst))
    if dst != src and src.exists():
        src.unlink()
    return before, after, False


def main() -> int:
    ap = argparse.ArgumentParser(description="Comprime audiobooks para voz mono leve (.m4a).")
    ap.add_argument("target", help="Arquivo de audio ou diretorio com audios.")
    ap.add_argument("--bitrate", default="20k", help="Bitrate AAC mono (padrao: 20k).")
    ap.add_argument("--rate", type=int, default=22050, help="Sample rate em Hz (padrao: 22050).")
    ap.add_argument("--force", action="store_true", help="Recomprime mesmo se ja estiver leve.")
    args = ap.parse_args()

    ffmpeg = find_bin("ffmpeg")
    ffprobe = find_bin("ffprobe")
    p = pathlib.Path(args.target)
    exts = {".m4a", ".mp3", ".wav", ".ogg", ".opus", ".aac"}
    files = [p] if p.is_file() else sorted(f for f in p.rglob("*") if f.suffix.lower() in exts)
    if not files:
        print("Nenhum arquivo de audio encontrado.")
        return 0

    tot_before = 0
    tot_after = 0
    for f in files:
        before, after, skipped = compress_file(ffmpeg, ffprobe, f, args.bitrate, args.rate, args.force)
        tot_before += before
        tot_after += after
        pct = (1 - after / before) * 100 if before else 0.0
        tag = "ja leve" if skipped else f"-{pct:.0f}%"
        print(f"  {f.name:16s} {before/1e6:6.2f} MB -> {after/1e6:5.2f} MB ({tag})")

    tot_pct = (1 - tot_after / tot_before) * 100 if tot_before else 0.0
    print(f"Total: {tot_before/1e6:.2f} MB -> {tot_after/1e6:.2f} MB (-{tot_pct:.1f}%)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
