"""Auditor de qualidade de audio (DSP + opcionalmente fidelidade via faster-whisper).

Avalia 4 eixos e gera nota de 0 a 100 com veredito:
  - APROVADO: pronto para uso no app.
  - CORRIGIR_NO_POS: boa fala, mas com clipping, volume errado, bitrate baixo ou excesso de pausas.
  - REGENERAR_CENA: problemas graves de fidelidade, ordem quebrada ou ausencia de fala coerente.

Uso:
  python3 scripts/auditar_audio.py audio/ivan-ilitch/cap-01.m4a
  python3 scripts/auditar_audio.py audio/cisne-negro/cap-01.m4a --text chapters/cisne-negro/text/cap-01.json --transcribe
  python3 scripts/auditar_audio.py audio/ivan-ilitch/cap-01.m4a --json-out logs/audit.json
"""

from __future__ import annotations

import argparse
import json
import pathlib
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from masterizar_audio import analyze_audio, find_bin  # noqa: E402


def score_technical(m: dict) -> tuple[float, list[str]]:
    score = 100.0
    notes: list[str] = []
    lufs = m.get("integrated_lufs")
    tp = m.get("true_peak_dbfs")
    br = m.get("bitrate_kbps") or 0.0
    sr = m.get("sample_rate") or 0
    codec = (m.get("codec") or "").lower()

    if tp is not None:
        if tp > 0.0:
            score -= 35.0
            notes.append(f"clipping digital severo (true peak {tp:+.1f} dBFS)")
        elif tp > -0.8:
            score -= 15.0
            notes.append(f"margem de pico baixa ({tp:+.1f} dBFS; meta <= -1.5 dBFS)")
    if lufs is not None:
        diff = abs(lufs - (-16.0))
        if diff > 3.0:
            score -= 22.0
            notes.append(f"volume integrado fora do alvo ({lufs:.1f} LUFS; meta -16.0 LUFS)")
        elif diff > 1.2:
            score -= 10.0
            notes.append(f"volume integrado levemente fora ({lufs:.1f} LUFS; meta -16.0 LUFS)")
    if codec == "aac" and br < 44.0:
        score -= 25.0
        notes.append(f"bitrate AAC baixo ({br:.0f} kbps; gera timbre metalico, meta >= 56 kbps)")
    elif codec == "opus" and br < 28.0:
        score -= 20.0
        notes.append(f"bitrate Opus baixo ({br:.0f} kbps; meta >= 40 kbps)")
    if sr and sr < 32000:
        score -= 18.0
        notes.append(f"sample rate reduzido ({sr} Hz; corta ar e textura humana, meta >= 44100 Hz)")
    return max(0.0, round(score, 1)), notes


def score_pacing(m: dict) -> tuple[float, list[str]]:
    score = 100.0
    notes: list[str] = []
    sil_pct = m.get("silence_pct") or 0.0
    sil_max = m.get("silence_max_s") or 0.0
    sil_cnt = m.get("silence_count") or 0
    dur = max(1.0, m.get("duration_s") or 1.0)
    per_min = sil_cnt / (dur / 60.0)

    if sil_pct > 12.0:
        score -= 30.0
        notes.append(f"excesso de silencio ({sil_pct:.1f}%)")
    elif sil_pct > 6.5:
        score -= 15.0
        notes.append(f"pausas longas demais ({sil_pct:.1f}% acima de 0.6s)")
    if sil_max > 2.0:
        score -= 18.0
        notes.append(f"pausa morta maxima elevada ({sil_max:.2f}s)")
    elif sil_max > 1.35:
        score -= 8.0
        notes.append(f"pausa longa de {sil_max:.2f}s detectada")
    if per_min > 5.0:
        score -= 12.0
        notes.append(f"ritmo picotado ({per_min:.1f} pausas longas por minuto)")
    return max(0.0, round(score, 1)), notes


def score_dynamism(m: dict) -> tuple[float, list[str]]:
    notes: list[str] = []
    dyn = float(m.get("dynamism_index") or 0.0)
    rolloff = float(m.get("spectral_rolloff_hz") or 0.0)
    score = dyn
    if dyn < 45.0:
        notes.append(f"energia vocal muito uniforme/monotona (indice {dyn:.0f})")
    if rolloff and rolloff < 1700.0:
        score -= 12.0
        notes.append(f"espectro abafado (rolloff {rolloff:.0f} Hz)")
    return max(0.0, min(100.0, round(score, 1))), notes


def evaluate_transcript_fidelity(audio_path: pathlib.Path, text_path: pathlib.Path, model_name: str = "base") -> tuple[dict, float, list[str]]:
    try:
        from alinhar_audio_texto import align_segments_to_blocks, load_text_blocks, transcribe_audio
    except Exception as exc:
        return {"available": False, "error": str(exc)}, 100.0, ["modulo de alinhamento indisponivel"]

    blocks = load_text_blocks(text_path)
    segments = transcribe_audio(audio_path, model_name=model_name)
    spoken_words = sum(len(s["text"].split()) for s in segments)
    dur_min = max(0.1, (segments[-1]["end"] if segments else 1.0) / 60.0)
    wpm = spoken_words / dur_min

    aligned = align_segments_to_blocks(blocks, segments, duration_s=segments[-1]["end"] if segments else 0.0)
    cov = aligned["stats"]["coverage"]
    conf = aligned["stats"]["confidence"]
    comm_ratio = aligned["stats"]["commentaryRatio"]

    notes: list[str] = []
    fid = round((conf * 0.55 + cov * 0.45) * 100.0, 1)
    if wpm < 120:
        fid -= 12.0
        notes.append(f"fala muito lenta ({wpm:.0f} WPM)")
    elif wpm > 195:
        fid -= 8.0
        notes.append(f"fala acelerada demais ({wpm:.0f} WPM)")
    if cov < 0.25:
        notes.append(f"baixa cobertura textual ({cov * 100:.0f}% dos blocos ancorados)")
    if comm_ratio > 0.55:
        notes.append(f"alto volume de comentario/desvio ({comm_ratio * 100:.0f}%)")

    info = {
        "available": True,
        "spoken_wpm": round(wpm, 1),
        "spoken_words": spoken_words,
        "coverage": cov,
        "confidence": conf,
        "commentary_ratio": comm_ratio,
        "anchored_blocks": aligned["stats"]["anchoredBlocks"],
        "total_blocks": aligned["stats"]["totalBlocks"],
    }
    return info, max(0.0, min(100.0, round(fid, 1))), notes


def audit_audio(
    audio_path: pathlib.Path,
    text_path: pathlib.Path | None = None,
    transcribe: bool = False,
    model_name: str = "base",
) -> dict:
    ffmpeg = find_bin("ffmpeg")
    ffprobe = find_bin("ffprobe")
    metrics = analyze_audio(ffmpeg, ffprobe, audio_path)

    t_score, t_notes = score_technical(metrics)
    p_score, p_notes = score_pacing(metrics)
    d_score, d_notes = score_dynamism(metrics)

    fid_info = None
    f_score = None
    f_notes: list[str] = []
    if text_path and text_path.exists():
        text_words = sum(len(b.get("text", "").split()) for b in __import__("json").loads(text_path.read_text(encoding="utf-8")).get("blocks", []))
        metrics["text_words"] = text_words
        metrics["implied_wpm"] = round(text_words / max(0.1, metrics["duration_s"] / 60.0), 1)
        if transcribe:
            fid_info, f_score, f_notes = evaluate_transcript_fidelity(audio_path, text_path, model_name=model_name)

    if f_score is not None:
        overall = round(t_score * 0.30 + p_score * 0.25 + d_score * 0.20 + f_score * 0.25, 1)
    else:
        overall = round(t_score * 0.42 + p_score * 0.33 + d_score * 0.25, 1)

    if f_score is not None and f_score < 28.0:
        verdict = "REGENERAR_CENA"
    elif t_score < 70.0 or p_score < 70.0 or overall < 72.0:
        verdict = "CORRIGIR_NO_POS"
    else:
        verdict = "APROVADO"

    return {
        "file": str(audio_path),
        "verdict": verdict,
        "score": overall,
        "axes": {
            "qualidadeTecnica": t_score,
            "ritmoPausas": p_score,
            "dinamicaVocal": d_score,
            "fidelidadeTexto": f_score,
        },
        "metrics": metrics,
        "fidelity": fid_info,
        "recommendations": t_notes + p_notes + d_notes + f_notes,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="Auditor automatico de qualidade vocal e tecnica.")
    ap.add_argument("audio", help="Arquivo de audio (.m4a/.mp3/.wav/.opus).")
    ap.add_argument("--text", help="JSON de texto do capitulo (chapters/<book>/text/<code>.json).")
    ap.add_argument("--transcribe", action="store_true", help="Roda faster-whisper local para auditar fidelidade.")
    ap.add_argument("--model", default="base", help="Modelo faster-whisper (padrao: base).")
    ap.add_argument("--json-out", help="Salva relatorio JSON.")
    args = ap.parse_args()

    audio_path = pathlib.Path(args.audio)
    if not audio_path.exists():
        raise FileNotFoundError(f"Audio nao encontrado: {audio_path}")
    text_path = pathlib.Path(args.text) if args.text else None
    report = audit_audio(audio_path, text_path=text_path, transcribe=args.transcribe, model_name=args.model)

    m = report["metrics"]
    ax = report["axes"]
    print(f"=== AUDITORIA: {audio_path.name} ===")
    print(f"Veredito: {report['verdict']} | Score: {report['score']}/100")
    print(
        f"Eixos: tecnica={ax['qualidadeTecnica']} | ritmo={ax['ritmoPausas']} | "
        f"dinamica={ax['dinamicaVocal']} | fidelidade={ax['fidelidadeTexto']}"
    )
    print(
        f"DSP: {m['codec']} {m['sample_rate']}Hz {m['bitrate_kbps']}k | dur={m['duration_s']}s | "
        f"I={m['integrated_lufs']} LUFS | TP={m['true_peak_dbfs']} dBFS | sil={m['silence_pct']}% (max {m['silence_max_s']}s)"
    )
    if report["recommendations"]:
        print("Apontamentos:")
        for rec in report["recommendations"]:
            print(f"  - {rec}")
    else:
        print("Sem apontamentos criticos.")

    if args.json_out:
        out = pathlib.Path(args.json_out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
