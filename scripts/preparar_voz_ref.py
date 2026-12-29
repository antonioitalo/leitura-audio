"""Prepara audios de referencia para clonagem zero-shot no Higgs TTS 3.

Converte qualquer clipe (wav/mp3/m4a/ogg) para WAV mono 24 kHz PCM 16-bit,
apara silencios longos nas pontas, normaliza para -18 LUFS e gera transcricao
literal automatica via faster-whisper (ou usa --text) para maxima fidelidade
de clonagem no Higgs TTS 3.

Uso:
  python3 scripts/preparar_voz_ref.py audio/ivan-ilitch/cap-01.m4a --voice-id narrador_drama --lang pt --start 0 --duration 9 --out-dir voices/ivan-ilitch
  python3 scripts/preparar_voz_ref.py sample.mp3 --voice-id gandalf_ref --lang en --text "Literal transcript here." --out-dir voices/custom
"""

from __future__ import annotations

import argparse
import json
import pathlib
import subprocess
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from masterizar_audio import find_bin  # noqa: E402


def build_ref_ffmpeg_cmd(
    ffmpeg: str,
    src: pathlib.Path,
    dst: pathlib.Path,
    *,
    start_s: float = 0.0,
    duration_s: float | None = 10.0,
    sample_rate: int = 24000,
    target_lufs: float = -18.0,
) -> list[str]:
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error"]
    if start_s > 0:
        cmd.extend(["-ss", f"{start_s:.3f}"])
    cmd.extend(["-i", str(src)])
    if duration_s is not None and duration_s > 0:
        cmd.extend(["-t", f"{duration_s:.3f}"])
    af_chain = (
        "highpass=f=70,"
        "silenceremove=start_periods=1:start_silence=0.12:start_threshold=-40dB:"
        "stop_periods=-1:stop_silence=0.20:stop_threshold=-42dB,"
        f"loudnorm=I={target_lufs:.1f}:TP=-2.0:LRA=7.0"
    )
    cmd.extend([
        "-af", af_chain,
        "-ac", "1",
        "-ar", str(sample_rate),
        "-c:a", "pcm_s16le",
        str(dst),
    ])
    return cmd


def probe_duration_s(ffprobe: str, path: pathlib.Path) -> float:
    proc = subprocess.run(
        [ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
    )
    return round(float((proc.stdout or "0").strip()), 3)


def transcribe_reference_wav(wav_path: pathlib.Path, lang: str = "pt", model_name: str = "base") -> str:
    import numpy as np
    from faster_whisper import WhisperModel

    ffmpeg = find_bin("ffmpeg")
    proc = subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", str(wav_path), "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
        capture_output=True,
        check=True,
    )
    audio = np.frombuffer(proc.stdout, dtype=np.float32)
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    segments, _ = model.transcribe(audio, language=lang or None, beam_size=3, vad_filter=True)
    text = " ".join(seg.text.strip() for seg in segments if seg.text.strip())
    return " ".join(text.split())


def prepare_voice_reference(
    src: pathlib.Path,
    out_dir: pathlib.Path,
    voice_id: str,
    *,
    lang: str = "pt",
    style: str = "narrador",
    display_name: str = "",
    start_s: float = 0.0,
    duration_s: float = 10.0,
    ref_text: str | None = None,
    whisper_model: str = "base",
    skip_transcribe: bool = False,
) -> dict:
    ffmpeg = find_bin("ffmpeg")
    ffprobe = find_bin("ffprobe")
    out_dir.mkdir(parents=True, exist_ok=True)

    safe_id = "".join(ch if ch.isalnum() or ch in ("_", "-") else "_" for ch in voice_id.strip().lower()).strip("_-")
    if not safe_id:
        raise ValueError("voice_id invalido.")

    wav_path = out_dir / f"{safe_id}.wav"
    meta_path = out_dir / f"{safe_id}.json"
    cmd = build_ref_ffmpeg_cmd(ffmpeg, src, wav_path, start_s=start_s, duration_s=duration_s)
    subprocess.run(cmd, check=True)

    dur_s = probe_duration_s(ffprobe, wav_path)
    if dur_s < 1.5:
        raise RuntimeError(f"Clipe de referencia muito curto apos corte de silencio ({dur_s:.2f}s). Ajuste --start/--duration.")

    transcript = (ref_text or "").strip()
    if not transcript and not skip_transcribe:
        transcript = transcribe_reference_wav(wav_path, lang=lang, model_name=whisper_model)

    meta = {
        "voiceId": safe_id,
        "name": display_name.strip() or safe_id,
        "lang": lang,
        "style": style,
        "refWav": str(wav_path.resolve()),
        "refText": transcript,
        "sampleRate": 24000,
        "channels": 1,
        "durationSec": dur_s,
        "source": str(src),
    }
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return meta


def main() -> int:
    ap = argparse.ArgumentParser(description="Prepara audio de referencia (24 kHz mono + transcricao) para Higgs TTS 3.")
    ap.add_argument("input", help="Arquivo de audio de origem.")
    ap.add_argument("--voice-id", required=True, help="Identificador da voz (ex.: narrador_drama).")
    ap.add_argument("--name", default="", help="Nome amigavel da voz.")
    ap.add_argument("--lang", default="pt", help="Idioma do clipe (pt, en, etc.).")
    ap.add_argument("--style", choices=["narrador", "personagem", "estudo", "noturno"], default="narrador")
    ap.add_argument("--start", type=float, default=0.0, help="Inicio do recorte em segundos.")
    ap.add_argument("--duration", type=float, default=10.0, help="Duracao maxima do recorte em segundos (recomendado: 5 a 15s).")
    ap.add_argument("--text", default="", help="Transcricao literal do trecho (se omitida, usa faster-whisper).")
    ap.add_argument("--whisper-model", default="base", help="Modelo faster-whisper (tiny, base, small).")
    ap.add_argument("--skip-transcribe", action="store_true", help="Nao executar transcricao automatica.")
    ap.add_argument("--out-dir", default="voices", help="Diretorio de saida (recomendado manter fora do Git se usar vozes privadas).")
    args = ap.parse_args()

    meta = prepare_voice_reference(
        pathlib.Path(args.input),
        pathlib.Path(args.out_dir),
        args.voice_id,
        lang=args.lang,
        style=args.style,
        display_name=args.name,
        start_s=args.start,
        duration_s=args.duration,
        ref_text=args.text or None,
        whisper_model=args.whisper_model,
        skip_transcribe=args.skip_transcribe,
    )
    print(json.dumps(meta, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
