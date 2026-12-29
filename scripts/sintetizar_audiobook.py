"""Renderizador multi-backend open-source para roteiros screenplay.json (Cinema Sonoro v2).

Backends suportados (zero APIs pagas obrigatorias):
  - higgs-cpp: binaro local HiggsTTS.cpp + GGUF (roda em CPU ou Vulkan/CUDA 4+ GB VRAM).
  - higgs-api: endpoint OpenAI-compatible /v1/audio/speech (SGLang-Omni, vLLM-Omni ou Boson API).
  - piper: fallback CPU ultraleve (remove tags Higgs antes de sintetizar).

Cada turno e salvo com hash de cache (texto + voz + temperatura + backend), permitindo
retomar renderizacoes interrompidas ou regenerar apenas uma fala de um personagem.

Uso:
  python3 scripts/sintetizar_audiobook.py --screenplay chapters/ivan-ilitch/audio-script/cap-05.screenplay.json --backend auto
  python3 scripts/sintetizar_audiobook.py --screenplay sp.json --backend higgs-api --api-url http://127.0.0.1:8000/v1/audio/speech
"""

from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import time
import urllib.request
import wave

import numpy as np

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

ROOT = pathlib.Path(__file__).resolve().parent.parent
SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from cinema_diretor import strip_higgs_tags  # noqa: E402
from masterizar_audio import find_bin  # noqa: E402

DEFAULT_HIGGS_CLI_PATHS = (
    os.environ.get("HIGGS_CLI_BIN", ""),
    str(pathlib.Path.home() / "models" / "HiggsTTS.cpp" / "build" / "bin" / "higgs_cli"),
    str(pathlib.Path.home() / "models" / "HiggsTTS.cpp" / "build" / "bin" / "higgs_cli.exe"),
    str(pathlib.Path.home() / "models" / "HiggsTTS.cpp" / "build-vk" / "bin" / "Release" / "higgs_cli.exe"),
)

DEFAULT_HIGGS_MODEL_PATHS = (
    os.environ.get("HIGGS_MODEL_PATH", ""),
    str(pathlib.Path.home() / "models" / "higgs-tts-3-gguf" / "higgs-v3-tts-q4_k.gguf"),
    str(pathlib.Path.home() / "models" / "higgs-tts-3-gguf" / "higgs-v3-tts-q6_k.gguf"),
    str(pathlib.Path.home() / "models" / "higgs-tts-3-gguf" / "higgs-v3-tts-q8_0.gguf"),
)

DEFAULT_HIGGS_TOK_PATHS = (
    os.environ.get("HIGGS_TOKENIZER_PATH", ""),
    str(pathlib.Path.home() / "models" / "higgs-tts-3-gguf" / "higgs_tts_v3_tokenizer.json"),
    str(pathlib.Path.home() / "models" / "higgs-tts-3-ref" / "tokenizer.json"),
)


def find_higgs_cpp_assets() -> tuple[str | None, str | None, str | None]:
    cli = next((p for p in DEFAULT_HIGGS_CLI_PATHS if p and pathlib.Path(p).is_file()), None)
    model = next((p for p in DEFAULT_HIGGS_MODEL_PATHS if p and pathlib.Path(p).is_file()), None)
    tok = next((p for p in DEFAULT_HIGGS_TOK_PATHS if p and pathlib.Path(p).is_file()), None)
    return cli, model, tok


def build_higgs_api_payload(
    tagged_text: str,
    character: dict,
    *,
    temperature: float = 0.8,
    top_k: int = 50,
    max_new_tokens: int = 1024,
) -> dict:
    payload: dict = {
        "input": tagged_text,
        "temperature": float(character.get("temperature", temperature)),
        "top_k": int(top_k),
        "max_new_tokens": int(max_new_tokens),
    }
    ref_wav = str(character.get("refWav") or "").strip()
    if ref_wav:
        ref_item: dict = {"audio_path": ref_wav}
        ref_text = str(character.get("refText") or "").strip()
        if ref_text:
            ref_item["text"] = ref_text
        payload["references"] = [ref_item]
    return payload


def build_higgs_cpp_cmd(
    cli_bin: str,
    model_path: str,
    tagged_text: str,
    ref_wav: str,
    out_wav: pathlib.Path,
    *,
    ref_text: str = "",
    tokenizer_path: str = "",
    temperature: float = 0.8,
    seed: int = 42,
) -> list[str]:
    cmd = [
        cli_bin,
        "--model", model_path,
        "--ref-wav", ref_wav,
        "--text", tagged_text,
        "--temperature", f"{float(temperature):.2f}",
        "--seed", str(int(seed)),
        "--out", str(out_wav),
    ]
    if ref_text.strip():
        cmd.extend(["--ref-text", ref_text.strip()])
    if tokenizer_path and pathlib.Path(tokenizer_path).is_file():
        cmd.extend(["--tokenizer", tokenizer_path])
    return cmd


def turn_cache_key(turn: dict, character: dict, backend: str, seed: int) -> str:
    raw = json.dumps({
        "backend": backend,
        "taggedText": turn.get("taggedText") or turn.get("text"),
        "speaker": turn.get("speaker"),
        "refWav": character.get("refWav", ""),
        "refText": character.get("refText", ""),
        "temp": character.get("temperature", 0.8),
        "seed": seed,
    }, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def trim_wav_silence(wav_path: pathlib.Path, threshold_db: float = -42.0, pad_ms: float = 45.0) -> float:
    """Apara silencio morto inicial e final preservando margem natural curta."""
    with wave.open(str(wav_path), "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        raw = wf.readframes(wf.getnframes())
    if sampwidth != 2 or not raw:
        return 0.0
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if nch > 1:
        arr = arr.reshape(-1, nch).mean(axis=1)
    if arr.size == 0:
        return 0.0

    thresh = 10.0 ** (threshold_db / 20.0)
    idx = np.flatnonzero(np.abs(arr) >= thresh)
    if idx.size == 0:
        return round(arr.size / sr, 4)

    pad = int(sr * (pad_ms / 1000.0))
    start = max(0, int(idx[0]) - pad)
    end = min(arr.size, int(idx[-1]) + pad + 1)
    trimmed = arr[start:end]

    pcm = np.clip(trimmed * 32767.0, -32768, 32767).astype(np.int16)
    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())
    return round(trimmed.size / sr, 4)


def render_turn_higgs_api(api_url: str, payload: dict, out_wav: pathlib.Path, timeout_s: int = 300) -> None:
    headers = {"Content-Type": "application/json"}
    api_key = os.environ.get("BOSON_API_KEY", "").strip()
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(api_url, data=data, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        audio_bytes = resp.read()
    out_wav.write_bytes(audio_bytes)


def render_turn_piper(text: str, model_path: str, out_wav: pathlib.Path, length_scale: float = 0.96) -> None:
    piper_bin = shutil.which("piper")
    if not piper_bin:
        raise RuntimeError("Binario 'piper' nao encontrado no PATH.")
    clean = strip_higgs_tags(text)
    subprocess.run(
        [piper_bin, "--model", model_path, "--length-scale", f"{length_scale:.2f}", "--output_file", str(out_wav)],
        input=clean.encode("utf-8"),
        check=True,
    )


def choose_backend(requested: str, api_url: str) -> str:
    if requested != "auto":
        return requested
    cli, model, _ = find_higgs_cpp_assets()
    if cli and model:
        return "higgs-cpp"
    if os.environ.get("HIGGS_API_URL") or os.environ.get("BOSON_API_KEY"):
        return "higgs-api"
    if shutil.which("piper") and os.environ.get("PIPER_MODEL_PATH"):
        return "piper"
    raise RuntimeError(
        "Nenhum backend disponivel. Instale HiggsTTS.cpp + GGUF, defina HIGGS_API_URL, ou use --backend piper."
    )


def _save_manifest_atomic(manifest_path: pathlib.Path, manifest: dict) -> None:
    tmp_path = manifest_path.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_path, manifest_path)


def _norm_audit_words(text: str) -> list[str]:
    clean = strip_higgs_tags(text).lower()
    return re.findall(r"[a-z0-9\u00c0-\u024f]+", clean)


def _wav_stats(wav_path: pathlib.Path) -> tuple[float, float]:
    with wave.open(str(wav_path), "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        sw = wf.getsampwidth()
        raw = wf.readframes(wf.getnframes())
    if sw != 2 or not raw or sr <= 0:
        return 0.0, -96.0
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if nch > 1:
        arr = arr.reshape(-1, nch).mean(axis=1)
    peak = float(np.max(np.abs(arr))) if arr.size else 0.0
    peak_db = round(20.0 * float(np.log10(max(1e-6, peak))), 2)
    return round(arr.size / sr, 4), peak_db


def audit_turn_wav(
    wav_path: pathlib.Path,
    expected_text: str,
    *,
    whisper_model_obj,
    language: str = "en",
) -> dict:
    """Audita fidelidade textual, WPM, pico e timestamps de palavras de um turno WAV."""
    dur_s, peak_db = _wav_stats(wav_path)
    segments, _ = whisper_model_obj.transcribe(
        str(wav_path),
        language=language or None,
        beam_size=2,
        word_timestamps=True,
        vad_filter=False,
    )
    words_out: list[list] = []
    parts: list[str] = []
    for seg in segments:
        if getattr(seg, "text", None):
            parts.append(seg.text.strip())
        for w in (getattr(seg, "words", None) or []):
            wt = str(getattr(w, "word", "") or "").strip()
            if not wt:
                continue
            ws = round(max(0.0, float(getattr(w, "start", 0.0) or 0.0)), 3)
            we = round(max(ws, float(getattr(w, "end", ws) or ws)), 3)
            words_out.append([wt, ws, we])
    transcript = " ".join(parts).strip()
    exp_norm = _norm_audit_words(expected_text)
    got_norm = _norm_audit_words(transcript)
    sim = 1.0 if (not exp_norm and not got_norm) else difflib.SequenceMatcher(None, exp_norm, got_norm).ratio()
    wpm = round((len(exp_norm) / max(0.05, dur_s)) * 60.0, 1) if exp_norm else 0.0
    return {
        "similarity": round(float(sim), 4),
        "wpm": wpm,
        "peakDb": peak_db,
        "durationSec": dur_s,
        "transcript": transcript,
        "words": words_out,
    }


def synthesize_screenplay(
    screenplay_path: pathlib.Path,
    cast_path: pathlib.Path,
    out_dir: pathlib.Path,
    *,
    backend: str = "auto",
    api_url: str = "",
    piper_model: str = "",
    seed: int = 42,
    force: bool = False,
    limit: int = 0,
    dry_run: bool = False,
    self_audit: bool = False,
    whisper_model: str = "base.en",
    max_retries: int = 2,
    min_similarity: float = 0.80,
) -> dict:
    sp = json.loads(screenplay_path.read_text(encoding="utf-8"))
    cast = json.loads(cast_path.read_text(encoding="utf-8"))
    characters = cast.get("characters", {})
    eff_api = api_url or os.environ.get("HIGGS_API_URL") or "http://127.0.0.1:8000/v1/audio/speech"
    eff_backend = backend if dry_run else choose_backend(backend, eff_api)
    lang = str(sp.get("language") or "pt").lower()[:2]

    cli_bin, model_path, tok_path = find_higgs_cpp_assets()
    out_dir.mkdir(parents=True, exist_ok=True)
    turns_dir = out_dir / "turns"
    turns_dir.mkdir(parents=True, exist_ok=True)

    manifest_path = out_dir / "manifest.json"
    prev_turns: dict[str, dict] = {}
    if manifest_path.exists():
        try:
            prev_data = json.loads(manifest_path.read_text(encoding="utf-8"))
            for item in prev_data.get("turns", []):
                prev_turns[item["id"]] = item
        except Exception:
            pass

    turns = sp.get("turns", [])
    if limit > 0:
        turns = turns[:limit]

    results: list[dict] = []
    t_total_start = time.perf_counter()
    whisper_obj = None

    def _build_manifest() -> dict:
        return {
            "schemaVersion": 2,
            "backend": eff_backend,
            "bookId": sp.get("bookId"),
            "chapterCode": sp.get("chapterCode"),
            "chapterTitle": sp.get("chapterTitle"),
            "language": sp.get("language", "pt"),
            "style": sp.get("style", "drama"),
            "ambience": sp.get("ambience", "room_tone"),
            "ambienceDb": sp.get("ambienceDb", -30.0),
            "duckDb": sp.get("duckDb", -8.0),
            "masterPreset": sp.get("masterPreset", "drama"),
            "credit": sp.get("credit", ""),
            "renderElapsedSec": round(time.perf_counter() - t_total_start, 2),
            "turns": results,
        }

    def _render_once(target_wav: pathlib.Path, spk: str, char: dict, tagged: str, eff_seed: int) -> None:
        if eff_backend == "higgs-cpp":
            ref_wav = str(char.get("refWav") or "").strip()
            if not ref_wav or not pathlib.Path(ref_wav).is_file():
                raise FileNotFoundError(
                    f"Voz de referencia ausente para '{spk}'. Rode scripts/preparar_voz_ref.py e preencha refWav em {cast_path}."
                )
            cmd = build_higgs_cpp_cmd(
                cli_bin or "",
                model_path or "",
                tagged,
                ref_wav,
                target_wav,
                ref_text=str(char.get("refText") or ""),
                tokenizer_path=tok_path or "",
                temperature=float(char.get("temperature", 0.8)),
                seed=eff_seed,
            )
            subprocess.run(cmd, check=True)
        elif eff_backend == "higgs-api":
            payload = build_higgs_api_payload(tagged, char)
            render_turn_higgs_api(eff_api, payload, target_wav)
        elif eff_backend == "piper":
            p_model = piper_model or os.environ.get("PIPER_MODEL_PATH", "")
            if not p_model:
                raise ValueError("Informe --piper-model ou PIPER_MODEL_PATH para o backend piper.")
            render_turn_piper(tagged, p_model, target_wav)
        else:
            raise ValueError(f"Backend desconhecido: {eff_backend}")

    for idx, turn in enumerate(turns, start=1):
        spk = turn.get("speaker", "narrador")
        char = characters.get(spk) or characters.get("narrador") or {}
        cache_hash = turn_cache_key(turn, char, eff_backend, seed + idx)
        wav_path = turns_dir / f"{turn['id']}.wav"

        prev_rec = prev_turns.get(turn["id"], {})
        if (
            not force
            and not dry_run
            and wav_path.exists()
            and prev_rec.get("hash") == cache_hash
            and prev_rec.get("durationSec", 0) > 0
            and (not self_audit or prev_rec.get("audit"))
        ):
            rec = dict(prev_rec)
            if "charStart" in turn:
                rec["charStart"] = turn["charStart"]
            if "charEnd" in turn:
                rec["charEnd"] = turn["charEnd"]
            results.append(rec)
            print(f"[CACHE] {turn['id']} ({spk}) {rec['durationSec']:.2f}s")
            continue

        tagged = str(turn.get("taggedText") or turn.get("text") or "").strip()
        if dry_run:
            rec = {
                "id": turn["id"],
                "blockIndex": turn["blockIndex"],
                "blockType": turn.get("blockType", "paragraph"),
                "speaker": spk,
                "text": turn["text"],
                "taggedText": tagged,
                "pauseAfterMs": int(turn.get("pauseAfterMs", 650)),
                "foleyCue": turn.get("foleyCue"),
                "wav": str(wav_path),
                "durationSec": 0.0,
                "hash": cache_hash,
            }
            if "charStart" in turn:
                rec["charStart"] = turn["charStart"]
            if "charEnd" in turn:
                rec["charEnd"] = turn["charEnd"]
            results.append(rec)
            continue

        t0 = time.perf_counter()
        best_audit = None
        best_words: list[list] = []
        best_score = -1.0
        best_dur = 0.0
        attempts = (max_retries + 1) if self_audit else 1

        if self_audit and whisper_obj is None:
            from faster_whisper import WhisperModel  # noqa: PLC0415
            whisper_obj = WhisperModel(whisper_model, device="auto", compute_type="default")

        for attempt in range(attempts):
            cand_wav = wav_path if attempts == 1 else turns_dir / f"{turn['id']}.try{attempt}.wav"
            eff_seed = seed + idx + attempt * 1000
            _render_once(cand_wav, spk, char, tagged, eff_seed)
            dur_s = trim_wav_silence(cand_wav)

            if not self_audit:
                best_dur = dur_s
                break

            info = audit_turn_wav(cand_wav, str(turn.get("text") or ""), whisper_model_obj=whisper_obj, language=lang)
            words = info.pop("words", [])
            ok = (
                info["similarity"] >= min_similarity
                and dur_s >= 0.25
                and (65.0 <= info["wpm"] <= 260.0 or len(_norm_audit_words(turn.get("text", ""))) <= 3)
            )
            score = info["similarity"] - (0.2 if (dur_s < 0.25 or info["wpm"] < 65.0 or info["wpm"] > 260.0) else 0.0)
            if score > best_score:
                best_score = score
                best_audit = info
                best_words = words
                best_dur = dur_s
                shutil.copyfile(cand_wav, wav_path)
            if cand_wav != wav_path and cand_wav.exists():
                cand_wav.unlink()
            if ok:
                break
            print(f"[RETRY] {turn['id']} tentativa {attempt + 1}/{attempts} sim={info['similarity']:.2f} wpm={info['wpm']:.0f}")

        dur_s = best_dur
        elapsed_s = round(time.perf_counter() - t0, 2)
        audit_tag = f" sim={best_audit['similarity']:.2f} wpm={best_audit['wpm']:.0f}" if best_audit else ""
        print(f"[OK] {turn['id']} ({spk}) -> {dur_s:.2f}s audio em {elapsed_s:.2f}s (RTF={elapsed_s / max(0.01, dur_s):.2f}x){audit_tag}")

        rec = {
            "id": turn["id"],
            "blockIndex": turn["blockIndex"],
            "blockType": turn.get("blockType", "paragraph"),
            "speaker": spk,
            "text": turn["text"],
            "taggedText": tagged,
            "pauseAfterMs": int(turn.get("pauseAfterMs", 650)),
            "foleyCue": turn.get("foleyCue"),
            "wav": str(wav_path.resolve()),
            "durationSec": dur_s,
            "hash": cache_hash,
        }
        if "charStart" in turn:
            rec["charStart"] = turn["charStart"]
        if "charEnd" in turn:
            rec["charEnd"] = turn["charEnd"]
        if best_audit is not None:
            rec["audit"] = best_audit
            rec["words"] = best_words
        results.append(rec)
        _save_manifest_atomic(manifest_path, _build_manifest())

    manifest = _build_manifest()
    _save_manifest_atomic(manifest_path, manifest)
    return manifest


def main() -> int:
    ap = argparse.ArgumentParser(description="Sintetiza turnos de screenplay.json com cache retomavel.")
    ap.add_argument("--screenplay", required=True)
    ap.add_argument("--cast", default="")
    ap.add_argument("--out-dir", default="")
    ap.add_argument("--backend", choices=["auto", "higgs-cpp", "higgs-api", "piper"], default="auto")
    ap.add_argument("--api-url", default="")
    ap.add_argument("--piper-model", default="")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--limit", type=int, default=0, help="Limita numero de turnos (para teste rapido).")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--self-audit", action="store_true", help="Audita cada turno com faster-whisper e retenta se necessario.")
    ap.add_argument("--whisper-model", default="base.en")
    ap.add_argument("--max-retries", type=int, default=2)
    ap.add_argument("--min-similarity", type=float, default=0.80)
    args = ap.parse_args()

    sp_path = pathlib.Path(args.screenplay)
    sp = json.loads(sp_path.read_text(encoding="utf-8"))
    cast_path = pathlib.Path(args.cast) if args.cast else (ROOT / "chapters" / str(sp["bookId"]) / "cast.json")
    out_dir = pathlib.Path(args.out_dir) if args.out_dir else (ROOT / "tmp_audio" / str(sp["bookId"]) / str(sp["chapterCode"]))

    manifest = synthesize_screenplay(
        sp_path,
        cast_path,
        out_dir,
        backend=args.backend,
        api_url=args.api_url,
        piper_model=args.piper_model,
        seed=args.seed,
        force=args.force,
        limit=args.limit,
        dry_run=args.dry_run,
        self_audit=args.self_audit,
        whisper_model=args.whisper_model,
        max_retries=args.max_retries,
        min_similarity=args.min_similarity,
    )
    total_audio = sum(t.get("durationSec", 0.0) for t in manifest["turns"])
    print(f"[DONE] Manifest salvo em {out_dir / 'manifest.json'} ({len(manifest['turns'])} turnos, {total_audio:.1f}s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
