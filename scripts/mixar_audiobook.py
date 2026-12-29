"""Mixer Cinema Sonoro v2: une turnos, aplica trilha/ambiente com sidechain ducking,
insercao de foley cues, gera sync.json 100% exato por construcao e masteriza em -16 LUFS.

Uso:
  python3 scripts/mixar_audiobook.py --manifest tmp_audio/ivan-ilitch/cap-05/manifest.json --update-library
  python3 scripts/mixar_audiobook.py --manifest manifest.json --ambience fireplace --bed-file trilha.wav --out audio/ivan-ilitch/cap-05.m4a
"""

from __future__ import annotations

import argparse
import json
import pathlib
import subprocess
import sys
import tempfile
import wave

import numpy as np
from scipy.signal import butter, sosfilt

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

ROOT = pathlib.Path(__file__).resolve().parent.parent
SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from auditar_audio import audit_audio  # noqa: E402
from masterizar_audio import find_bin, master_file  # noqa: E402

SAMPLE_RATE = 44100


def read_audio_mono_float(ffmpeg: str, path: pathlib.Path, sr: int = SAMPLE_RATE) -> np.ndarray:
    proc = subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", str(path), "-f", "f32le", "-ac", "1", "-ar", str(sr), "-"],
        capture_output=True,
        check=True,
    )
    if not proc.stdout:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def write_wav_mono_16(path: pathlib.Path, arr: np.ndarray, sr: int = SAMPLE_RATE) -> None:
    clipped = np.clip(arr, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def apply_edge_fade(arr: np.ndarray, sr: int = SAMPLE_RATE, fade_ms: float = 8.0) -> np.ndarray:
    n = min(int(sr * fade_ms / 1000.0), arr.size // 4)
    if n <= 1:
        return arr
    out = arr.copy()
    ramp = np.linspace(0.0, 1.0, n, dtype=np.float32)
    out[:n] *= ramp
    out[-n:] *= ramp[::-1]
    return out


def generate_procedural_ambience(mode: str, n_samples: int, sr: int = SAMPLE_RATE, seed: int = 17) -> np.ndarray:
    """Sintetiza cama sonora organica leve (sem APIs externas nem direitos autorais)."""
    if mode == "none" or n_samples <= 0:
        return np.zeros(n_samples, dtype=np.float32)
    rng = np.random.default_rng(seed)
    white = rng.standard_normal(n_samples).astype(np.float32)

    if mode == "room_tone":
        sos = butter(2, [80, 900], btype="bandpass", fs=sr, output="sos")
        bed = sosfilt(sos, white)
    elif mode == "library":
        sos = butter(2, [120, 1400], btype="bandpass", fs=sr, output="sos")
        bed = sosfilt(sos, white) * 0.85
    elif mode == "rain":
        sos = butter(3, [400, 3800], btype="bandpass", fs=sr, output="sos")
        t = np.arange(n_samples, dtype=np.float32) / sr
        swell = 0.82 + 0.18 * np.sin(2.0 * np.pi * 0.07 * t)
        bed = sosfilt(sos, white) * swell
    elif mode == "fireplace":
        sos_rumble = butter(2, [60, 420], btype="bandpass", fs=sr, output="sos")
        rumble = sosfilt(sos_rumble, white)
        crackles = np.zeros(n_samples, dtype=np.float32)
        n_pops = max(1, int((n_samples / sr) * 1.4))
        pop_pos = rng.integers(0, max(1, n_samples - 400), size=n_pops)
        for p in pop_pos:
            plen = int(rng.integers(40, 220))
            env = np.exp(-np.linspace(0, 5.0, plen, dtype=np.float32))
            crackles[p:p + plen] += rng.standard_normal(plen).astype(np.float32) * env * 0.55
        sos_pop = butter(2, 1600, btype="highpass", fs=sr, output="sos")
        bed = rumble * 0.7 + sosfilt(sos_pop, crackles) * 0.45
    else:  # night_pad
        t = np.arange(n_samples, dtype=np.float32) / sr
        drone = (
            0.50 * np.sin(2.0 * np.pi * 98.0 * t)
            + 0.30 * np.sin(2.0 * np.pi * 146.83 * t)
            + 0.20 * np.sin(2.0 * np.pi * 196.0 * t)
        ).astype(np.float32)
        breath = 0.75 + 0.25 * np.sin(2.0 * np.pi * 0.05 * t)
        sos_air = butter(2, [100, 600], btype="bandpass", fs=sr, output="sos")
        bed = drone * breath * 0.5 + sosfilt(sos_air, white) * 0.15

    rms = float(np.sqrt(np.mean(bed ** 2))) + 1e-9
    return (bed / rms * 0.1).astype(np.float32)


def generate_foley_cue(cue: str | None, sr: int = SAMPLE_RATE) -> np.ndarray:
    if not cue:
        return np.zeros(0, dtype=np.float32)
    rng = np.random.default_rng(101)
    if cue == "door_knock":
        out = np.zeros(int(sr * 0.65), dtype=np.float32)
        for offset_s in (0.04, 0.22, 0.40):
            st = int(offset_s * sr)
            plen = int(sr * 0.07)
            t = np.arange(plen, dtype=np.float32) / sr
            thump = np.sin(2.0 * np.pi * 125.0 * t) * np.exp(-t * 48.0)
            click = rng.standard_normal(plen).astype(np.float32) * np.exp(-t * 90.0) * 0.25
            out[st:st + plen] += (thump + click) * 0.22
        return out
    if cue in ("rain_swell", "fire_crackle"):
        n = int(sr * 1.4)
        arr = generate_procedural_ambience("rain" if cue == "rain_swell" else "fireplace", n, sr=sr, seed=7)
        env = np.sin(np.linspace(0, np.pi, n, dtype=np.float32))
        return (arr * env * 0.9).astype(np.float32)
    return np.zeros(0, dtype=np.float32)


def compute_duck_envelope(
    voice: np.ndarray,
    sr: int = SAMPLE_RATE,
    *,
    base_db: float = -28.0,
    duck_db: float = -8.0,
    threshold_db: float = -36.0,
    smooth_ms: float = 160.0,
) -> np.ndarray:
    """Calcula curva de ganho suave para abaixar a trilha enquanto ha voz ativa."""
    win = max(1, int(sr * 0.04))
    padded = np.pad(voice ** 2, (0, (win - len(voice) % win) % win))
    blocks = padded.reshape(-1, win).mean(axis=1)
    rms = np.sqrt(blocks)
    thresh = 10.0 ** (threshold_db / 20.0)
    active = (rms >= thresh).astype(np.float32)

    # Suaviza ataque e liberacao em janelas de 40 ms
    alpha_frames = max(1, int(round(smooth_ms / 40.0)))
    kernel = np.ones(alpha_frames, dtype=np.float32) / float(alpha_frames)
    smooth_active = np.convolve(active, kernel, mode="same")
    gain_db = base_db + duck_db * smooth_active
    gain_lin_blocks = (10.0 ** (gain_db / 20.0)).astype(np.float32)
    return np.repeat(gain_lin_blocks, win)[:len(voice)]


def build_exact_sync_payload(timeline_items: list[dict], duration_s: float, *, book_id: str, chapter_code: str, audio_rel: str) -> dict:
    """Constroi sync.json com precisao de amostra (cobertura 100%, confianca 1.0)."""
    segments: list[dict] = []
    block_start: dict[str, float] = {}
    for item in timeline_items:
        bi = int(item["blockIndex"])
        start = round(float(item["start"]), 3)
        end = round(float(item["end"]), 3)
        if str(bi) not in block_start:
            block_start[str(bi)] = start
        segments.append({
            "start": start,
            "end": end,
            "blockIndex": bi,
            "kind": "text",
            "score": 1.0,
            "speaker": item.get("speaker", "narrador"),
        })

    distinct = len(block_start)
    return {
        "schemaVersion": 2,
        "source": "cinema-sonoro-exact",
        "bookId": book_id,
        "chapterCode": chapter_code,
        "audioUrl": audio_rel,
        "duration": round(float(duration_s), 3),
        "blockStart": block_start,
        "segments": segments,
        "stats": {
            "totalSegments": len(segments),
            "anchoredBlocks": distinct,
            "totalBlocks": distinct,
            "coverage": 1.0 if distinct else 0.0,
            "confidence": 1.0 if distinct else 0.0,
            "commentaryPct": 0.0,
        },
    }


def update_library_entry(book_id: str, chapter_code: str, *, audio_rel: str, sync_rel: str, duration_s: float) -> None:
    lib_path = ROOT / "data" / "library.json"
    lib = json.loads(lib_path.read_text(encoding="utf-8"))
    found = False
    for book in lib.get("books", []):
        if book.get("id") != book_id:
            continue
        for ch in book.get("chapters", []):
            if ch.get("code") != chapter_code:
                continue
            ch["status"] = "ready"
            ch["audioUrl"] = audio_rel
            ch["syncUrl"] = sync_rel
            ch["duration"] = round(float(duration_s), 1)
            found = True
            break
    if not found:
        raise KeyError(f"Capitulo {book_id}/{chapter_code} nao encontrado em data/library.json")
    lib_path.write_text(json.dumps(lib, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def mix_manifest(
    manifest_path: pathlib.Path,
    out_path: pathlib.Path,
    *,
    ambience_override: str = "",
    bed_file: pathlib.Path | None = None,
    sync_out: pathlib.Path | None = None,
    update_library: bool = False,
    preset_override: str = "",
    skip_master: bool = False,
) -> dict:
    ffmpeg = find_bin("ffmpeg")
    ffprobe = find_bin("ffprobe")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    turns = manifest.get("turns", [])
    if not turns:
        raise ValueError("Manifest sem turnos para mixar.")

    voice_chunks: list[np.ndarray] = []
    timeline: list[dict] = []
    foley_events: list[tuple[int, np.ndarray]] = []
    cursor_samples = 0

    for idx, turn in enumerate(turns):
        wav_p = pathlib.Path(turn["wav"])
        if not wav_p.is_file():
            raise FileNotFoundError(f"WAV do turno ausente: {wav_p}")
        pcm = apply_edge_fade(read_audio_mono_float(ffmpeg, wav_p, SAMPLE_RATE), SAMPLE_RATE, fade_ms=8.0)
        start_s = cursor_samples / SAMPLE_RATE
        end_s = (cursor_samples + pcm.size) / SAMPLE_RATE
        timeline.append({
            "id": turn["id"],
            "blockIndex": turn["blockIndex"],
            "speaker": turn.get("speaker", "narrador"),
            "start": start_s,
            "end": end_s,
        })
        if turn.get("foleyCue"):
            fx = generate_foley_cue(turn["foleyCue"], SAMPLE_RATE)
            if fx.size:
                foley_events.append((max(0, cursor_samples - int(SAMPLE_RATE * 0.15)), fx))
        voice_chunks.append(pcm)
        cursor_samples += pcm.size

        if idx < len(turns) - 1:
            pause_ms = max(120, int(turn.get("pauseAfterMs", 650)))
            silence = np.zeros(int(SAMPLE_RATE * pause_ms / 1000.0), dtype=np.float32)
            voice_chunks.append(silence)
            cursor_samples += silence.size

    voice = np.concatenate(voice_chunks) if voice_chunks else np.zeros(0, dtype=np.float32)
    n_total = voice.size

    ambience_mode = ambience_override or manifest.get("ambience", "room_tone")
    if bed_file and bed_file.is_file():
        bed_raw = read_audio_mono_float(ffmpeg, bed_file, SAMPLE_RATE)
        if bed_raw.size > 0:
            reps = (n_total // bed_raw.size) + 1
            bed = np.tile(bed_raw, reps)[:n_total]
            rms = float(np.sqrt(np.mean(bed ** 2))) + 1e-9
            bed = (bed / rms * 0.1).astype(np.float32)
        else:
            bed = np.zeros(n_total, dtype=np.float32)
    else:
        bed = generate_procedural_ambience(ambience_mode, n_total, SAMPLE_RATE)

    duck_env = compute_duck_envelope(
        voice,
        SAMPLE_RATE,
        base_db=float(manifest.get("ambienceDb", -28.0)),
        duck_db=float(manifest.get("duckDb", -8.0)),
    )
    mix = voice + bed * duck_env

    for offset, fx in foley_events:
        end_pos = min(n_total, offset + fx.size)
        mix[offset:end_pos] += fx[:end_pos - offset]

    peak = float(np.max(np.abs(mix))) if mix.size else 0.0
    if peak > 0.96:
        mix = mix * (0.96 / peak)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    preset = preset_override or manifest.get("masterPreset", "drama")
    with tempfile.TemporaryDirectory(prefix="leitura_mix_") as tmp:
        raw_wav = pathlib.Path(tmp) / "mix_raw.wav"
        write_wav_mono_16(raw_wav, mix, SAMPLE_RATE)
        if skip_master:
            out_path.write_bytes(raw_wav.read_bytes())
            duration_s = round(n_total / SAMPLE_RATE, 3)
            master_report = None
        else:
            # tempo=1.0 preserva o sync exato por construcao
            master_report = master_file(
                ffmpeg,
                ffprobe,
                raw_wav,
                out_path,
                preset=preset,
                tempo_override=1.0,
                codec="aac",
                bitrate="56k",
                sample_rate=44100,
            )
            duration_s = float(master_report["after"]["duration_s"] or (n_total / SAMPLE_RATE))

    book_id = str(manifest.get("bookId") or "")
    ch_code = str(manifest.get("chapterCode") or "")
    audio_rel = f"./audio/{book_id}/{ch_code}.m4a"
    sync_rel = f"./chapters/{book_id}/sync/{ch_code}.json"
    eff_sync_out = sync_out or (ROOT / "chapters" / book_id / "sync" / f"{ch_code}.json")
    sync_payload = build_exact_sync_payload(timeline, duration_s, book_id=book_id, chapter_code=ch_code, audio_rel=audio_rel)
    eff_sync_out.parent.mkdir(parents=True, exist_ok=True)
    eff_sync_out.write_text(json.dumps(sync_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if update_library and book_id and ch_code:
        update_library_entry(book_id, ch_code, audio_rel=audio_rel, sync_rel=sync_rel, duration_s=duration_s)

    audit = None if skip_master else audit_audio(out_path, transcribe=False)
    return {
        "output": str(out_path),
        "syncOutput": str(eff_sync_out),
        "durationSec": duration_s,
        "ambience": ambience_mode,
        "turns": len(turns),
        "master": master_report,
        "audit": audit,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="Mixer Cinema Sonoro v2 com ducking, sync exato e masterizacao.")
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--out", default="")
    ap.add_argument("--sync-out", default="")
    ap.add_argument("--ambience", choices=["", "none", "room_tone", "fireplace", "rain", "library", "night_pad"], default="")
    ap.add_argument("--bed-file", default="", help="Arquivo WAV/MP3 opcional de trilha sonora de fundo.")
    ap.add_argument("--preset", choices=["", "drama", "estudo", "claro"], default="")
    ap.add_argument("--update-library", action="store_true")
    ap.add_argument("--skip-master", action="store_true")
    args = ap.parse_args()

    m_path = pathlib.Path(args.manifest)
    manifest = json.loads(m_path.read_text(encoding="utf-8"))
    out_path = pathlib.Path(args.out) if args.out else (ROOT / "audio" / str(manifest["bookId"]) / f"{manifest['chapterCode']}.m4a")
    sync_out = pathlib.Path(args.sync_out) if args.sync_out else None
    bed_file = pathlib.Path(args.bed_file) if args.bed_file else None

    res = mix_manifest(
        m_path,
        out_path,
        ambience_override=args.ambience,
        bed_file=bed_file,
        sync_out=sync_out,
        update_library=args.update_library,
        preset_override=args.preset,
        skip_master=args.skip_master,
    )
    print(f"[OK] Mix final: {res['output']} ({res['durationSec']:.2f}s, {res['turns']} turnos, ambiente={res['ambience']})")
    print(f"[OK] Sync 100% exato salvo em: {res['syncOutput']}")
    if res.get("audit"):
        print(f"[AUDIT] Score={res['audit'].get('score')} | Veredito={res['audit'].get('verdict')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
