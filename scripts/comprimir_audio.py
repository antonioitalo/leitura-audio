"""Comprime ou masteriza audiobooks (.m4a/.mp3/.wav) com alta clareza para celular.

Padrao atualizado: AAC mono 56 kbps / 44.1 kHz (+faststart) sem artefatos metalicos.
Use --master para acionar a cadeia completa de estudio (scripts/masterizar_audio.py).

Uso:
  python scripts/comprimir_audio.py audio/cisne-negro
  python scripts/comprimir_audio.py audio/cisne-negro/cap-02.m4a --bitrate 56k --rate 44100
  python scripts/comprimir_audio.py audio/ivan-ilitch/cap-01.m4a --master --preset drama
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
    bitrate: str = "56k",
    sample_rate: int = 44100,
    codec: str = "aac",
    force: bool = False,
) -> tuple[int, int, bool]:
    before = src.stat().st_size
    cur_br, _ = probe_audio(ffprobe, src)
    target_bps = parse_kbps(bitrate)
    if not force and cur_br and cur_br <= int(target_bps * 1.2):
        return before, before, True

    out_codec = codec.lower()
    if out_codec == "opus":
        dst = src.with_suffix(".opus")
        tmp = src.with_name(src.stem + ".tmp.opus")
        enc_args = ["-c:a", "libopus", "-b:a", bitrate, "-vbr", "on", "-application", "voip"]
    else:
        out_codec = "aac"
        dst = src.with_suffix(".m4a")
        tmp = src.with_name(src.stem + ".tmp.m4a")
        enc_args = ["-c:a", "aac", "-b:a", bitrate, "-movflags", "+faststart"]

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
        *enc_args,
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
    ap = argparse.ArgumentParser(description="Comprime ou masteriza audiobooks para voz clara e leve.")
    ap.add_argument("target", help="Arquivo de audio ou diretorio com audios.")
    ap.add_argument("--codec", choices=["aac", "opus"], default="aac", help="Codec (padrao: aac).")
    ap.add_argument("--bitrate", default=None, help="Bitrate mono (padrao: 56k aac / 40k opus).")
    ap.add_argument("--rate", type=int, default=None, help="Sample rate em Hz (padrao: 44100 aac / 48000 opus).")
    ap.add_argument("--master", action="store_true", help="Roda masterizacao completa via masterizar_audio.py.")
    ap.add_argument("--preset", choices=["estudo", "drama", "claro"], default="estudo", help="Preset para --master.")
    ap.add_argument("--tempo", type=float, default=None, help="Override de velocidade para --master.")
    ap.add_argument("--force", action="store_true", help="Recomprime mesmo se ja estiver na faixa alvo.")
    args = ap.parse_args()

    bitrate = args.bitrate or ("40k" if args.codec == "opus" else "56k")
    rate = args.rate or (48000 if args.codec == "opus" else 44100)

    if args.master:
        script = pathlib.Path(__file__).resolve().parent / "masterizar_audio.py"
        cmd = [
            sys.executable,
            str(script),
            args.target,
            "--in-place",
            "--preset",
            args.preset,
            "--codec",
            args.codec,
            "--bitrate",
            bitrate,
            "--rate",
            str(rate),
        ]
        if args.tempo is not None:
            cmd += ["--tempo", str(args.tempo)]
        return subprocess.run(cmd).returncode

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
        before, after, skipped = compress_file(ffmpeg, ffprobe, f, bitrate, rate, args.codec, args.force)
        tot_before += before
        tot_after += after
        pct = (1 - after / before) * 100 if before else 0.0
        tag = "ja otimizado" if skipped else f"-{pct:.0f}%"
        print(f"  {f.name:16s} {before/1e6:6.2f} MB -> {after/1e6:5.2f} MB ({tag})")

    tot_pct = (1 - tot_after / tot_before) * 100 if tot_before else 0.0
    print(f"Total: {tot_before/1e6:.2f} MB -> {tot_after/1e6:.2f} MB (-{tot_pct:.1f}%)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
