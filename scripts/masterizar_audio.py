"""Motor de masterizacao de estudio para audiobooks do ecossistema Leitura.

Pipeline (100% local, zero APIs pagas):
  1. Analise pre-master (codec, bitrate, sample rate, EBU R128 Summary, pausas e dinamica).
  2. Escultura nao-linear de pausas em float32 (preserva respiracoes < 0.42s e comprime
     silencios mortos longos com crossfade cosseno elevado de 30 ms, sem cliques).
  3. Calibracao sutil de ritmo anti-sono via rubberband (formant preserved) ou atempo.
  4. Cadeia vocal analogica (highpass, calor, corte nasal, presenca, de-esser,
     EQ dinamico anti-metalico, exciter harmonico suave, compressor vocal) +
     convolucao de sala de madeira intima (afir) + room tone organico discreto.
  5. Normalizacao EBU R128 em 2 passos (-16 LUFS / -1.5 dBTP) + limiter true-peak.
  6. Codificacao limpa (padrao AAC 56 kbps / 44.1 kHz +faststart ou Opus 40 kbps / 48 kHz).

Uso:
  python3 scripts/masterizar_audio.py audio/ivan-ilitch/cap-01.m4a --preset drama --in-place
  python3 scripts/masterizar_audio.py audio/cisne-negro/cap-01.m4a --preset estudo --output out.m4a
  python3 scripts/masterizar_audio.py audio/ivan-ilitch --preset drama --in-place --report logs/master.json
"""

from __future__ import annotations

import argparse
import glob
import json
import math
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import wave

import numpy as np
from scipy.signal import butter, sosfilt

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

PRESETS: dict[str, dict] = {
    "estudo": {
        "tempo": 1.06,
        "pause_keep": 0.42,
        "pause_slope": 0.45,
        "pause_mid_max": 1.20,
        "pause_cap": 0.85,
        "warmth_db": 1.8,
        "mud_db": -1.8,
        "presence_db": 1.6,
        "deesser_i": 0.35,
        "dyn_eq_range": 1.55,
        "exciter_amount": 1.1,
        "exciter_drive": 1.6,
        "comp_ratio": 2.2,
        "comp_makeup": 1.5,
        "room_wet": 0.05,
        "room_tone_db": -47.0,
        "target_lufs": -16.0,
        "target_tp": -1.5,
        "target_lra": 7.0,
    },
    "drama": {
        "tempo": 1.05,
        "pause_keep": 0.42,
        "pause_slope": 0.45,
        "pause_mid_max": 1.20,
        "pause_cap": 1.05,
        "warmth_db": 2.1,
        "mud_db": -1.6,
        "presence_db": 1.5,
        "deesser_i": 0.33,
        "dyn_eq_range": 1.50,
        "exciter_amount": 1.0,
        "exciter_drive": 1.5,
        "comp_ratio": 2.0,
        "comp_makeup": 1.4,
        "room_wet": 0.07,
        "room_tone_db": -46.0,
        "target_lufs": -16.0,
        "target_tp": -1.5,
        "target_lra": 7.5,
    },
    "claro": {
        "tempo": 1.04,
        "pause_keep": 0.42,
        "pause_slope": 0.45,
        "pause_mid_max": 1.20,
        "pause_cap": 0.80,
        "warmth_db": 1.2,
        "mud_db": -2.0,
        "presence_db": 2.0,
        "deesser_i": 0.38,
        "dyn_eq_range": 1.60,
        "exciter_amount": 1.15,
        "exciter_drive": 1.5,
        "comp_ratio": 2.4,
        "comp_makeup": 1.6,
        "room_wet": 0.0,
        "room_tone_db": None,
        "target_lufs": -16.0,
        "target_tp": -1.5,
        "target_lra": 6.5,
    },
}

_HAS_FILTER_CACHE: dict[str, bool] = {}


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


def ffmpeg_has_filter(ffmpeg: str, filter_name: str) -> bool:
    key = f"{ffmpeg}:{filter_name}"
    if key in _HAS_FILTER_CACHE:
        return _HAS_FILTER_CACHE[key]
    proc = subprocess.run([ffmpeg, "-hide_banner", "-filters"], capture_output=True, text=True)
    ok = bool(re.search(rf"\b{re.escape(filter_name)}\b", proc.stdout))
    _HAS_FILTER_CACHE[key] = ok
    return ok


def run_checked(cmd: list[str], label: str) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        raise RuntimeError(f"Falha em {label}: {proc.stderr[-1200:]}")
    return proc


def read_wav_float32(path: pathlib.Path) -> tuple[np.ndarray, int]:
    with wave.open(str(path), "rb") as wf:
        ch = wf.getnchannels()
        sr = wf.getframerate()
        sw = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())
    if sw == 2:
        data = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    elif sw == 4:
        data = np.frombuffer(frames, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        raise ValueError(f"Sample width WAV nao suportado: {sw}")
    if ch > 1:
        data = data.reshape(-1, ch)
    else:
        data = data.reshape(-1, 1)
    return data, sr


def write_wav_pcm16(path: pathlib.Path, data: np.ndarray, sr: int) -> None:
    arr = np.asarray(data, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[:, None]
    clipped = np.clip(arr, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(pcm.shape[1])
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def generate_room_ir(path: pathlib.Path, sr: int = 44100, duration_s: float = 0.16, channels: int = 1, seed: int = 42) -> pathlib.Path:
    """Gera resposta ao impulso de sala de madeira intima com decaimento suave."""
    rng = np.random.default_rng(seed)
    n = max(16, int(sr * duration_s))
    t = np.arange(n, dtype=np.float32) / sr
    decay = np.exp(-t * 28.0)

    ir = np.zeros((n, channels), dtype=np.float32)
    early_ms = [(7.5, 0.52, 0.42), (12.0, 0.34, 0.45), (19.5, 0.28, 0.22), (28.0, 0.17, 0.24)]
    for ms, gl, gr in early_ms:
        idx = int(sr * ms / 1000.0)
        if idx < n:
            if channels == 1:
                ir[idx, 0] += 0.5 * (gl + gr)
            else:
                ir[idx, 0] += gl
                ir[idx, 1] += gr

    sos = butter(3, 3800.0, btype="lowpass", fs=sr, output="sos")
    for ch in range(channels):
        tail = rng.standard_normal(n).astype(np.float32) * decay * 0.18
        ir[:, ch] += sosfilt(sos, tail).astype(np.float32)

    peak = float(np.max(np.abs(ir)))
    if peak > 0:
        ir *= 0.85 / peak
    ir[0, :] = 0.0
    write_wav_pcm16(path, ir, sr)
    return path


def compute_target_pause(
    dur_s: float,
    keep_s: float = 0.42,
    slope: float = 0.45,
    mid_max_s: float = 1.20,
    cap_s: float = 0.85,
) -> float:
    """Curva nao-linear que preserva respiracoes e encurta pausas mortas."""
    if dur_s <= keep_s:
        return dur_s
    if dur_s <= mid_max_s:
        return keep_s + (dur_s - keep_s) * slope
    mid_out = keep_s + (mid_max_s - keep_s) * slope
    extra = min(1.0, (dur_s - mid_max_s) / 1.8)
    return min(cap_s, mid_out + (cap_s - mid_out) * extra)


def sculpt_pauses_array(
    audio: np.ndarray,
    sr: int,
    keep_s: float = 0.42,
    slope: float = 0.45,
    mid_max_s: float = 1.20,
    cap_s: float = 0.85,
    fade_ms: float = 30.0,
) -> tuple[np.ndarray, dict]:
    """Comprime pausas longas preservando respiracoes curtas e aplicando crossfade."""
    arr = np.asarray(audio, dtype=np.float32)
    was_1d = arr.ndim == 1
    if was_1d:
        arr = arr[:, None]
    n_samples, n_ch = arr.shape
    if n_samples < int(sr * 0.2):
        return (arr[:, 0] if was_1d else arr), {"silences_trimmed": 0, "seconds_saved": 0.0, "threshold_db": -36.0}

    win = max(1, int(sr * 0.010))
    n_frames = n_samples // win
    mono = np.mean(arr[: n_frames * win], axis=1).reshape(n_frames, win)
    rms = np.sqrt(np.mean(mono * mono, axis=1) + 1e-12)
    rms_db = 20.0 * np.log10(rms + 1e-9)

    noise_floor_db = float(np.percentile(rms_db, 10))
    thresh_db = max(-42.0, min(-32.0, noise_floor_db + 8.0))
    is_silent = rms_db < thresh_db

    # Localiza trechos continuos de silencio maiores que keep_s
    edits: list[tuple[int, int, float]] = []
    i = 0
    while i < n_frames:
        if not is_silent[i]:
            i += 1
            continue
        j = i
        while j < n_frames and is_silent[j]:
            j += 1
        dur_s = (j - i) * 0.010
        if dur_s > keep_s:
            target_s = compute_target_pause(dur_s, keep_s, slope, mid_max_s, cap_s)
            if target_s + 0.04 < dur_s:
                edits.append((i * win, j * win, target_s))
        i = j

    if not edits:
        return (arr[:, 0] if was_1d else arr), {
            "silences_trimmed": 0,
            "seconds_saved": 0.0,
            "threshold_db": round(thresh_db, 1),
        }

    fade_len = max(16, int(sr * fade_ms / 1000.0))
    chunks: list[np.ndarray] = []
    cursor = 0
    saved_samples = 0

    for start, end, target_s in edits:
        if start > cursor:
            chunks.append(arr[cursor:start])
        target_len = max(fade_len * 2 + 16, int(round(target_s * sr)))
        seg_len = end - start
        if target_len >= seg_len:
            chunks.append(arr[start:end])
        else:
            half_a = target_len // 2
            half_b = target_len - half_a
            eff_fade = min(fade_len, half_a // 2, half_b // 2)
            # Preserva transicao inicial e final da propria pausa (room tone natural)
            part_a = arr[start : start + half_a + eff_fade]
            part_b = arr[end - half_b - eff_fade : end]
            if eff_fade >= 4 and len(part_a) >= eff_fade and len(part_b) >= eff_fade:
                theta = np.linspace(0.0, math.pi, eff_fade, dtype=np.float32)
                fade_out = 0.5 * (1.0 + np.cos(theta))[:, None]
                fade_in = 1.0 - fade_out
                overlap = part_a[-eff_fade:] * fade_out + part_b[:eff_fade] * fade_in
                stitched = np.concatenate([part_a[:-eff_fade], overlap, part_b[eff_fade:]], axis=0)
            else:
                stitched = np.concatenate([part_a, part_b], axis=0)
            chunks.append(stitched)
            saved_samples += seg_len - len(stitched)
        cursor = end

    if cursor < n_samples:
        chunks.append(arr[cursor:])

    out = np.concatenate(chunks, axis=0) if chunks else arr
    stats = {
        "silences_trimmed": len(edits),
        "seconds_saved": round(saved_samples / sr, 2),
        "threshold_db": round(thresh_db, 1),
    }
    return (out[:, 0] if was_1d else out), stats


def parse_ebur128_summary(stderr: str) -> dict:
    """Extrai metricas finais apenas do bloco Summary do filtro ebur128."""
    idx = stderr.rfind("Summary:")
    tail = stderr[idx:] if idx >= 0 else stderr[-1500:]
    m_i = re.search(r"Integrated loudness:\s*\n\s*I:\s*([-\d.]+)\s*LUFS", tail)
    m_lra = re.search(r"Loudness range:\s*\n\s*LRA:\s*([\d.]+)\s*LU", tail)
    m_tp = re.search(r"True peak:\s*\n\s*Peak:\s*([-\d.]+)\s*dBFS", tail)
    return {
        "integrated_lufs": float(m_i.group(1)) if m_i else None,
        "lra_lu": float(m_lra.group(1)) if m_lra else None,
        "true_peak_dbfs": float(m_tp.group(1)) if m_tp else None,
    }


def analyze_audio(ffmpeg: str, ffprobe: str, path: pathlib.Path) -> dict:
    """Analisa metricas tecnicas, loudness, pausas e dinamica prosodica do audio."""
    probe_proc = run_checked(
        [
            ffprobe,
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(path),
        ],
        f"ffprobe {path.name}",
    )
    probe = json.loads(probe_proc.stdout)
    fmt = probe.get("format", {})
    streams = probe.get("streams", [])
    st = next((s for s in streams if s.get("codec_type") == "audio"), streams[0] if streams else {})
    duration = float(fmt.get("duration") or st.get("duration") or 0.0)
    bitrate_bps = int(st.get("bit_rate") or fmt.get("bit_rate") or 0)

    ebur_proc = subprocess.run(
        [
            ffmpeg,
            "-hide_banner",
            "-i",
            str(path),
            "-af",
            "ebur128=peak=true,silencedetect=n=-35dB:d=0.6",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    ebur = parse_ebur128_summary(ebur_proc.stderr)
    sil_durs = [float(x) for x in re.findall(r"silence_duration:\s*([\d.]+)", ebur_proc.stderr)]
    sil_total = sum(sil_durs)

    # Analise prosodica leve (16 kHz mono WAV temporario)
    dyn_stats = {"voiced_rms_std_db": 0.0, "spectral_rolloff_hz": 0.0, "dynamism_index": 0.0}
    with tempfile.TemporaryDirectory() as tmpdir:
        wav_probe = pathlib.Path(tmpdir) / "probe.wav"
        p_wav = subprocess.run(
            [ffmpeg, "-y", "-hide_banner", "-i", str(path), "-vn", "-ac", "1", "-ar", "16000", "-sample_fmt", "s16", str(wav_probe)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        if p_wav.returncode == 0 and wav_probe.exists():
            data, sr = read_wav_float32(wav_probe)
            mono = data[:, 0]
            win = int(sr * 0.25)
            n_frames = len(mono) // win
            if n_frames >= 8:
                frames = mono[: n_frames * win].reshape(n_frames, win)
                rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
                rms_db = 20.0 * np.log10(rms + 1e-9)
                voiced = rms_db[rms_db > -36.0]
                rms_std = float(np.std(voiced)) if len(voiced) >= 4 else 0.0

                # Roll-off espectral medio (85% da magnitude linear) em amostra de ate 120 quadros
                step = max(1, n_frames // 120)
                sampled = frames[::step]
                mag = np.abs(np.fft.rfft(sampled * np.hanning(win), axis=1))
                cum = np.cumsum(mag, axis=1)
                tot = np.maximum(cum[:, -1:], 1e-12)
                idx85 = np.argmax(cum >= 0.85 * tot, axis=1)
                freqs = np.fft.rfftfreq(win, 1.0 / sr)
                rolloff = float(np.median(freqs[idx85])) if len(idx85) else 0.0
                dynamism = round(min(100.0, max(0.0, rms_std * 11.5)), 1)
                dyn_stats = {
                    "voiced_rms_std_db": round(rms_std, 2),
                    "spectral_rolloff_hz": round(rolloff, 1),
                    "dynamism_index": dynamism,
                }

    return {
        "file": str(path),
        "size_bytes": path.stat().st_size,
        "size_mb": round(path.stat().st_size / (1024 * 1024), 2),
        "codec": st.get("codec_name", ""),
        "profile": st.get("profile", ""),
        "sample_rate": int(st.get("sample_rate") or 0),
        "channels": int(st.get("channels") or 0),
        "bitrate_kbps": round(bitrate_bps / 1000.0, 1),
        "duration_s": round(duration, 2),
        "integrated_lufs": ebur["integrated_lufs"],
        "lra_lu": ebur["lra_lu"],
        "true_peak_dbfs": ebur["true_peak_dbfs"],
        "silence_count": len(sil_durs),
        "silence_total_s": round(sil_total, 2),
        "silence_pct": round((100.0 * sil_total / duration) if duration > 0 else 0.0, 1),
        "silence_max_s": round(max(sil_durs), 2) if sil_durs else 0.0,
        **dyn_stats,
    }


def build_dsp_filter_complex(
    ffmpeg: str,
    preset_cfg: dict,
    tempo: float,
    has_ir_input: bool,
    out_channels: int,
) -> tuple[str, str]:
    """Monta filter_complex de masterizacao vocal, sala sutil e room tone."""
    tempo_filter = ""
    if abs(tempo - 1.0) >= 0.01:
        if ffmpeg_has_filter(ffmpeg, "rubberband"):
            tempo_filter = f"rubberband=tempo={tempo:.3f}:formant=preserved:pitchq=consistency,"
        else:
            tempo_filter = f"atempo={tempo:.3f},"

    dyn_eq_mode = _HAS_FILTER_CACHE.get("_dyneq_mode")
    if not dyn_eq_mode:
        try:
            hproc = subprocess.run([ffmpeg, "-hide_banner", "-h", "filter=adynamicequalizer"], capture_output=True, text=True, timeout=5)
            dyn_eq_mode = "cutabove" if "cutabove" in (hproc.stdout + hproc.stderr) else "cut"
        except Exception:
            dyn_eq_mode = "cut"
        _HAS_FILTER_CACHE["_dyneq_mode"] = dyn_eq_mode
    chain = [
        "aresample=44100",
        f"{tempo_filter}highpass=f=75:poles=2",
        f"equalizer=f=155:t=q:w=1.0:g={preset_cfg['warmth_db']}",
        f"equalizer=f=420:t=q:w=1.3:g={preset_cfg['mud_db']}",
        f"equalizer=f=3100:t=q:w=1.2:g={preset_cfg['presence_db']}",
        f"deesser=i={preset_cfg['deesser_i']}:m=0.5:f=0.5:s=o",
        (
            "adynamicequalizer=dfrequency=6500:dqfactor=2.0:tfrequency=6500:tqfactor=2.0:"
            f"threshold=0.055:ratio=2.5:attack=15:release=120:range={preset_cfg['dyn_eq_range']}:"
            f"mode={dyn_eq_mode}:auto=off"
        ),
        (
            f"aexciter=level_in=1:level_out=1:amount={preset_cfg['exciter_amount']}:"
            f"drive={preset_cfg['exciter_drive']}:blend=0:freq=5500:ceil=14500"
        ),
        (
            f"acompressor=threshold=-20dB:ratio={preset_cfg['comp_ratio']}:"
            f"attack=12:release=130:makeup={preset_cfg['comp_makeup']}:knee=4"
        ),
    ]
    dry_str = ",".join(chain)
    room_wet = float(preset_cfg.get("room_wet") or 0.0)
    room_tone_db = preset_cfg.get("room_tone_db")
    layout = "stereo" if out_channels == 2 else "mono"

    if not has_ir_input or room_wet <= 0.0:
        fc = f"[0:a]{dry_str},aformat=channel_layouts={layout}[out]"
        return fc, "[out]"

    dry_gain = round(1.0 - room_wet * 0.4, 3)
    parts = [
        f"[0:a]{dry_str},aformat=channel_layouts={layout}[voice]",
        "[voice]asplit=2[dry][to_ir]",
        "[to_ir][1:a]afir=dry=0:wet=1[wet_raw]",
        f"[dry]volume={dry_gain}[dry_v]",
        f"[wet_raw]volume={room_wet:.3f},highpass=f=180,lowpass=f=4200[wet_v]",
    ]
    if room_tone_db is not None:
        parts.append(
            f"anoisesrc=c=pink:r=44100:a=0.5,highpass=f=90,lowpass=f=2200,"
            f"volume={room_tone_db}dB,aformat=channel_layouts={layout}[rt]"
        )
        parts.append("[dry_v][wet_v][rt]amix=inputs=3:duration=first:normalize=0[mixed]")
    else:
        parts.append("[dry_v][wet_v]amix=inputs=2:duration=first:normalize=0[mixed]")

    parts.append(f"[mixed]aformat=channel_layouts={layout}[out]")
    return ";".join(parts), "[out]"


def parse_loudnorm_json(stderr: str) -> dict:
    matches = re.findall(r"\{[^{}]*\"input_i\"[^{}]*\}", stderr, re.DOTALL)
    if not matches:
        raise RuntimeError(f"Nao foi possivel extrair JSON do loudnorm: {stderr[-800:]}")
    return json.loads(matches[-1])


def master_file(
    ffmpeg: str,
    ffprobe: str,
    src: pathlib.Path,
    dst: pathlib.Path,
    preset: str = "estudo",
    tempo_override: float | None = None,
    codec: str = "aac",
    bitrate: str | None = None,
    sample_rate: int | None = None,
    stereo: bool = False,
    dry_run: bool = False,
    skip_pause_sculpt: bool = False,
) -> dict:
    if preset not in PRESETS:
        raise ValueError(f"Preset desconhecido '{preset}'. Use: {', '.join(PRESETS)}")
    cfg = PRESETS[preset]
    tempo = float(tempo_override if tempo_override is not None else cfg["tempo"])
    out_channels = 2 if stereo else 1
    out_codec = codec.lower()
    if out_codec == "opus":
        out_br = bitrate or ("64k" if stereo else "40k")
        out_sr = sample_rate or 48000
    else:
        out_codec = "aac"
        out_br = bitrate or ("96k" if stereo else "56k")
        out_sr = sample_rate or 44100

    before = analyze_audio(ffmpeg, ffprobe, src)
    if dry_run:
        return {"src": str(src), "dst": str(dst), "preset": preset, "tempo": tempo, "before": before, "dry_run": True}

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp = pathlib.Path(tmpdir)
        decoded_wav = tmp / "decoded.wav"
        sculpted_wav = tmp / "sculpted.wav"
        dsp_wav = tmp / "dsp.wav"
        ir_wav = tmp / "room_ir.wav"

        # Decodifica para WAV PCM16 mono/estereo 44.1 kHz
        run_checked(
            [
                ffmpeg, "-y", "-hide_banner", "-i", str(src),
                "-vn", "-ac", "1", "-ar", "44100", "-sample_fmt", "s16", str(decoded_wav),
            ],
            "decode WAV",
        )

        # Estagio 1: escultura de pausas preservando respiracoes
        if skip_pause_sculpt:
            shutil.copyfile(decoded_wav, sculpted_wav)
            pause_stats = {"silences_trimmed": 0, "seconds_saved": 0.0, "threshold_db": None}
        else:
            raw_audio, sr = read_wav_float32(decoded_wav)
            sculpted, pause_stats = sculpt_pauses_array(
                raw_audio,
                sr,
                keep_s=cfg["pause_keep"],
                slope=cfg["pause_slope"],
                mid_max_s=cfg["pause_mid_max"],
                cap_s=cfg["pause_cap"],
                fade_ms=30.0,
            )
            write_wav_pcm16(sculpted_wav, sculpted, sr)

        # Estagio 2 e 3: ritmo anti-sono + cadeia vocal + sala + room tone
        use_ir = cfg["room_wet"] > 0.0 and ffmpeg_has_filter(ffmpeg, "afir")
        inputs = ["-i", str(sculpted_wav)]
        if use_ir:
            generate_room_ir(ir_wav, sr=44100, duration_s=0.16, channels=out_channels)
            inputs += ["-i", str(ir_wav)]
        fc, out_label = build_dsp_filter_complex(ffmpeg, cfg, tempo, use_ir, out_channels)
        run_checked(
            [
                ffmpeg, "-y", "-hide_banner", *inputs,
                "-filter_complex", fc,
                "-map", out_label,
                "-c:a", "pcm_f32le", "-ar", "44100",
                str(dsp_wav),
            ],
            "DSP chain",
        )

        # Estagio 4 Passo 1: medicao EBU R128
        p1 = run_checked(
            [
                ffmpeg, "-hide_banner", "-i", str(dsp_wav),
                "-af", f"loudnorm=I={cfg['target_lufs']}:TP={cfg['target_tp']}:LRA={cfg['target_lra']}:print_format=json",
                "-f", "null", "-",
            ],
            "loudnorm pass 1",
        )
        ln = parse_loudnorm_json(p1.stderr)

        # Estagio 4 Passo 2 + Estagio 5: normalizacao linear + limiter + codec limpo
        # Usa margem extra de 2.6 dB linear e attack rapido para compensar overshoot do encoder AAC-LC 56k
        lim_lin = min(0.95, max(0.25, 10.0 ** ((cfg["target_tp"] - 2.6) / 20.0)))
        ln_filter = (
            f"loudnorm=I={cfg['target_lufs']}:TP={cfg['target_tp']}:LRA={cfg['target_lra']}:"
            f"measured_I={ln['input_i']}:measured_TP={ln['input_tp']}:"
            f"measured_LRA={ln['input_lra']}:measured_thresh={ln['input_thresh']}:"
            f"offset={ln['target_offset']}:linear=true,"
            f"alimiter=limit={lim_lin:.4f}:attack=2:release=50:level=disabled"
        )

        tmp_out = dst.with_name(dst.stem + ".tmp" + dst.suffix)
        enc_args: list[str]
        if out_codec == "opus":
            enc_args = ["-c:a", "libopus", "-b:a", out_br, "-vbr", "on", "-application", "voip", "-ar", str(out_sr)]
        else:
            enc_args = ["-c:a", "aac", "-b:a", out_br, "-ar", str(out_sr), "-movflags", "+faststart"]

        run_checked(
            [
                ffmpeg, "-y", "-hide_banner", "-i", str(dsp_wav),
                "-af", ln_filter,
                "-ac", str(out_channels),
                *enc_args,
                str(tmp_out),
            ],
            "loudnorm pass 2 + encode",
        )
        if not tmp_out.exists() or tmp_out.stat().st_size == 0:
            raise RuntimeError(f"Arquivo de saida vazio: {tmp_out}")
        shutil.move(str(tmp_out), str(dst))

    after = analyze_audio(ffmpeg, ffprobe, dst)
    return {
        "src": str(src),
        "dst": str(dst),
        "preset": preset,
        "tempo": tempo,
        "codec": out_codec,
        "bitrate": out_br,
        "sample_rate": out_sr,
        "pause_stats": pause_stats,
        "before": before,
        "after": after,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="Masterizador de estudio para audiobooks do Leitura.")
    ap.add_argument("target", help="Arquivo de audio ou diretorio.")
    ap.add_argument("--output", help="Caminho de saida (somente para arquivo unico).")
    ap.add_argument("--in-place", action="store_true", help="Substitui o arquivo original.")
    ap.add_argument("--preset", choices=sorted(PRESETS.keys()), default="estudo", help="Preset vocal.")
    ap.add_argument("--tempo", type=float, help="Override do fator de velocidade (ex.: 1.06).")
    ap.add_argument("--codec", choices=["aac", "opus"], default="aac", help="Codec de saida (padrao: aac).")
    ap.add_argument("--bitrate", help="Bitrate alvo (padrao: 56k para aac mono, 40k para opus mono).")
    ap.add_argument("--rate", type=int, help="Sample rate de saida.")
    ap.add_argument("--stereo", action="store_true", help="Exporta em estereo preservando largura da sala.")
    ap.add_argument("--report", help="Salva relatorio JSON completo antes/depois.")
    ap.add_argument("--dry-run", action="store_true", help="Analisa sem alterar arquivos.")
    ap.add_argument("--skip-pause-sculpt", action="store_true", help="Preserva pausas originais para manter sync exato.")
    args = ap.parse_args()

    ffmpeg = find_bin("ffmpeg")
    ffprobe = find_bin("ffprobe")
    target = pathlib.Path(args.target)
    exts = {".m4a", ".mp3", ".wav", ".ogg", ".opus", ".aac"}
    files = [target] if target.is_file() else sorted(f for f in target.rglob("*") if f.suffix.lower() in exts)
    if not files:
        print("Nenhum arquivo de audio encontrado.")
        return 0

    if len(files) > 1 and args.output:
        raise ValueError("--output so pode ser usado com um unico arquivo.")
    if not args.in_place and not args.output and not args.dry_run:
        raise ValueError("Informe --output, --in-place ou --dry-run.")

    results = []
    for src in files:
        if args.output:
            dst = pathlib.Path(args.output)
            dst.parent.mkdir(parents=True, exist_ok=True)
        elif args.in_place:
            ext = ".opus" if args.codec == "opus" else ".m4a"
            dst = src.with_suffix(ext)
        else:
            dst = src

        res = master_file(
            ffmpeg,
            ffprobe,
            src,
            dst,
            preset=args.preset,
            tempo_override=args.tempo,
            codec=args.codec,
            bitrate=args.bitrate,
            sample_rate=args.rate,
            stereo=args.stereo,
            dry_run=args.dry_run,
            skip_pause_sculpt=args.skip_pause_sculpt,
        )
        results.append(res)
        b = res["before"]
        if args.dry_run:
            print(
                f"[DRY-RUN] {src.name}: {b['duration_s']}s | {b['bitrate_kbps']}k | "
                f"I={b['integrated_lufs']} LUFS | TP={b['true_peak_dbfs']} dBFS | sil={b['silence_pct']}%"
            )
        else:
            a = res["after"]
            ps = res["pause_stats"]
            print(
                f"[OK] {src.name} -> {dst.name} ({args.preset}, {res['tempo']:.2f}x): "
                f"{b['duration_s']}s -> {a['duration_s']}s | "
                f"I {b['integrated_lufs']} -> {a['integrated_lufs']} LUFS | "
                f"TP {b['true_peak_dbfs']} -> {a['true_peak_dbfs']} dBFS | "
                f"sil {b['silence_pct']}% -> {a['silence_pct']}% ({ps['silences_trimmed']} pausas, -{ps['seconds_saved']}s) | "
                f"{b['size_mb']} MB -> {a['size_mb']} MB"
            )

    if args.report:
        rp = pathlib.Path(args.report)
        rp.parent.mkdir(parents=True, exist_ok=True)
        rp.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"Relatorio salvo em {rp}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
