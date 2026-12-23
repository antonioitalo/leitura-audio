"""Alinhador local texto-audio via faster-whisper + Programacao Dinamica monotonica.

Mapeia a fala real do audio (mesmo quando ha comentarios ou parafrases do NotebookLM)
para os blocos literais de chapters/<bookId>/text/<code>.json usando:
  - Tokenizacao PT-BR sem acentos com ponderacao IDF (ancora nomes proprios e termos raros).
  - Similaridade hibrida (recall ponderado + bigramas + cobertura).
  - DP monotonica de 2 estados: 'text' (leitura/parafrase do bloco) e 'commentary'
    (introducao, pausa ou comentario fora do texto, mantendo ancora suave no bloco atual).

Uso:
  python3 scripts/alinhar_audio_texto.py --book ivan-ilitch --chapter cap-01
  python3 scripts/alinhar_audio_texto.py --book cisne-negro --chapter cap-01 --model base --update-library
  python3 scripts/alinhar_audio_texto.py --book cisne-negro --chapter cap-01 --transcript-cache /tmp/cn-cap01.json
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import pathlib
import re
import sys
import unicodedata
from collections import Counter

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

ROOT = pathlib.Path(__file__).resolve().parent.parent
LIBRARY_PATH = ROOT / "data" / "library.json"

PT_STOPWORDS = {
    "a", "as", "o", "os", "um", "uma", "uns", "umas", "de", "do", "da", "dos", "das",
    "em", "no", "na", "nos", "nas", "por", "pelo", "pela", "pelos", "pelas", "para",
    "com", "sem", "sob", "sobre", "entre", "ate", "apos", "ante", "contra", "desde",
    "e", "ou", "mas", "porem", "contudo", "todavia", "nem", "que", "se", "como",
    "quando", "onde", "porque", "pois", "ja", "ainda", "tambem", "so", "somente",
    "muito", "muita", "muitos", "muitas", "pouco", "pouca", "mais", "menos", "tao",
    "nao", "sim", "ser", "estar", "ter", "haver", "ir", "vir", "fazer", "dizer",
    "foi", "era", "eram", "sao", "esta", "estava", "tem", "tinha", "had", "ele",
    "ela", "eles", "elas", "isso", "isto", "aquilo", "esse", "essa", "este", "esta",
    "seu", "sua", "seus", "suas", "meu", "minha", "nosso", "nossa", "voce", "ao",
    "aos", "num", "numa", "pro", "pra", "qual", "quais", "quem", "cujo", "cuja",
    "todo", "toda", "todos", "todas", "outro", "outra", "outros", "outras", "mesmo",
    "bem", "mal", "aqui", "ali", "la", "entao", "depois", "antes", "agora", "sempre",
    "nunca", "apenas", "ate", "cada", "disso", "desse", "dessa", "nesse", "nessa",
    "pelo", "pela", "pude", "pode", "podem", "vai", "vamos", "vou", "aqui", "gente",
}


def strip_accents(text: str) -> str:
    nfd = unicodedata.normalize("NFD", text)
    return "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn")


def tokenize(text: str, keep_stopwords: bool = False) -> list[str]:
    clean = strip_accents(str(text or "").lower())
    raw = re.findall(r"[a-z0-9]{2,}", clean)
    if keep_stopwords:
        return raw
    filtered = [t for t in raw if t not in PT_STOPWORDS and len(t) >= 3]
    return filtered if filtered else [t for t in raw if len(t) >= 3]


def bigrams(tokens: list[str]) -> set[tuple[str, str]]:
    if len(tokens) < 2:
        return set()
    return {(tokens[i], tokens[i + 1]) for i in range(len(tokens) - 1)}


def load_text_blocks(text_path: pathlib.Path) -> list[dict]:
    data = json.loads(text_path.read_text(encoding="utf-8"))
    blocks = []
    for idx, b in enumerate(data.get("blocks") or []):
        btype = b.get("type", "paragraph")
        if btype == "table":
            parts = [b.get("caption", "")]
            parts.extend(b.get("headers") or [])
            for row in b.get("rows") or []:
                parts.extend(str(c) for c in row)
            raw_text = " ".join(parts)
        else:
            raw_text = str(b.get("text") or "")
        blocks.append({"index": idx, "type": btype, "text": raw_text.strip()})
    return blocks


def compute_idf_weights(block_tokens: list[list[str]]) -> dict[str, float]:
    n = max(1, len(block_tokens))
    df: Counter[str] = Counter()
    for toks in block_tokens:
        for t in set(toks):
            df[t] += 1
    idf: dict[str, float] = {}
    for term, count in df.items():
        idf[term] = math.log((n + 1.5) / (count + 0.5)) + 0.6
    return idf


def similarity_score(
    seg_toks: list[str],
    seg_bi: set[tuple[str, str]],
    blk_tok_set: set[str],
    blk_bi: set[tuple[str, str]],
    idf: dict[str, float],
    default_idf: float,
) -> float:
    if not seg_toks or not blk_tok_set:
        return 0.0
    seg_unique = set(seg_toks)
    inter = seg_unique & blk_tok_set
    if not inter:
        return 0.0
    inter_w = sum(idf.get(t, default_idf) for t in inter)
    seg_w = sum(idf.get(t, default_idf) for t in seg_unique)
    blk_w = sum(idf.get(t, default_idf) for t in blk_tok_set)

    # Recall ponderado privilegia falas que batem com um trecho do bloco longo
    recall = inter_w / max(seg_w, 1e-6)
    precision = inter_w / max(blk_w, 1e-6)
    f_like = (recall * 0.78) + (precision * 0.22)

    bi_bonus = 0.0
    if seg_bi and blk_bi:
        bi_inter = len(seg_bi & blk_bi)
        if bi_inter:
            bi_recall = bi_inter / len(seg_bi)
            bi_bonus = min(0.32, bi_recall * 0.45)

    # Penaliza matching acidental de apenas 1 palavra comum
    if len(inter) == 1 and inter_w < 2.2:
        return f_like * 0.35
    return min(1.0, f_like * 0.85 + bi_bonus)


def merge_raw_segments(raw_segs: list[dict], target_words: int = 24, max_dur_s: float = 14.0) -> list[dict]:
    """Agrupa micro-segmentos curtos do Whisper em janelas estaveis para alinhamento."""
    merged: list[dict] = []
    cur: dict | None = None
    for s in raw_segs:
        txt = re.sub(r"\s+", " ", str(s.get("text") or "")).strip()
        if not txt:
            continue
        start = float(s["start"])
        end = float(s["end"])
        if cur is None:
            cur = {"start": start, "end": end, "text": txt}
            continue
        words_now = len(cur["text"].split())
        dur_now = end - cur["start"]
        gap = start - cur["end"]
        if words_now < target_words and dur_now <= max_dur_s and gap < 1.8:
            cur["text"] = f"{cur['text']} {txt}"
            cur["end"] = end
        else:
            merged.append(cur)
            cur = {"start": start, "end": end, "text": txt}
    if cur is not None:
        merged.append(cur)
    return merged


def align_segments_to_blocks(
    blocks: list[dict],
    raw_segments: list[dict],
    duration_s: float = 0.0,
    text_threshold: float = 0.24,
) -> dict:
    """Executa DP monotonica de 2 estados ('text' e 'commentary') sobre os blocos."""
    content_blocks = [b for b in blocks if len(tokenize(b["text"])) >= 2 and b["type"] != "synopsis"]
    if not content_blocks:
        content_blocks = [b for b in blocks if b["text"].strip()]
    segs = merge_raw_segments(raw_segments)
    if not content_blocks or not segs:
        return {
            "version": 1,
            "duration": round(duration_s, 2),
            "segments": [],
            "blockStart": {},
            "stats": {
                "confidence": 0.0,
                "coverage": 0.0,
                "commentaryRatio": 1.0,
                "anchoredBlocks": 0,
                "totalBlocks": len(content_blocks),
            },
        }

    blk_tokens = [tokenize(b["text"]) for b in content_blocks]
    blk_raw_tokens = [tokenize(b["text"], keep_stopwords=True) for b in content_blocks]
    blk_sets = [set(t) for t in blk_tokens]
    blk_bis = [bigrams(t) for t in blk_raw_tokens]
    idf = compute_idf_weights(blk_tokens)
    default_idf = math.log(len(content_blocks) + 1.5) + 0.6

    # Matriz de similaridade S x B
    n_s = len(segs)
    n_b = len(content_blocks)
    sim: list[list[float]] = []
    for s in segs:
        st = tokenize(s["text"])
        st_raw = tokenize(s["text"], keep_stopwords=True)
        sb = bigrams(st_raw)
        row = [
            similarity_score(st, sb, blk_sets[j], blk_bis[j], idf, default_idf)
            for j in range(n_b)
        ]
        sim.append(row)

    # DP de 2 estados: state 0 = 'text', state 1 = 'commentary'
    # dp[i][j*2 + state]
    neg_inf = -1e9
    dp_text = [[neg_inf] * n_b for _ in range(n_s)]
    dp_comm = [[neg_inf] * n_b for _ in range(n_s)]
    bp_text: list[list[tuple[int, int] | None]] = [[None] * n_b for _ in range(n_s)]
    bp_comm: list[list[tuple[int, int] | None]] = [[None] * n_b for _ in range(n_s)]

    comm_base = text_threshold * 0.72
    # Inicializacao: permite comecar em qualquer bloco inicial (mas favorece inicio do capitulo)
    for j in range(n_b):
        start_pen = 0.0 if j <= 2 else min(0.45, j * 0.028)
        dp_text[0][j] = sim[0][j] - text_threshold - start_pen
        dp_comm[0][j] = (comm_base - text_threshold) - start_pen

    max_forward = 8
    for i in range(1, n_s):
        for j in range(n_b):
            emit_t = sim[i][j] - text_threshold
            best_t = neg_inf
            best_t_prev: tuple[int, int] | None = None

            best_c = neg_inf
            best_c_prev: tuple[int, int] | None = None

            # Estado comentario fica ancorado no mesmo bloco j (nao salta a toa)
            if dp_text[i - 1][j] > dp_comm[i - 1][j]:
                cand_c = dp_text[i - 1][j] - 0.06
                prev_c = (j, 0)
            else:
                cand_c = dp_comm[i - 1][j] - 0.01
                prev_c = (j, 1)
            if cand_c > best_c:
                best_c = cand_c + (comm_base - text_threshold)
                best_c_prev = prev_c

            # Janela local monotônica com pequena tolerancia para voltar 1 bloco (citacao/recap)
            lo = max(0, j - 1)
            hi = j
            for pj in range(max(0, j - max_forward), j + 2):
                if pj >= n_b:
                    continue
                delta = j - pj
                if delta == 0:
                    trans = 0.03
                elif delta == 1:
                    trans = 0.01
                elif delta > 1:
                    trans = -0.045 * (delta - 1)
                else:  # delta == -1 (recap)
                    trans = -0.22

                for st_prev, prev_val in ((0, dp_text[i - 1][pj]), (1, dp_comm[i - 1][pj])):
                    if prev_val <= neg_inf / 2:
                        continue
                    extra = 0.0 if st_prev == 0 else -0.02
                    val = prev_val + trans + extra + emit_t
                    if val > best_t:
                        best_t = val
                        best_t_prev = (pj, st_prev)

            # Permite salto grande caso audio pule secao inteira (penalidade moderada)
            if best_t < emit_t + max(max(dp_text[i - 1]), max(dp_comm[i - 1])) - 0.55:
                for pj in range(n_b):
                    if pj >= j:
                        continue
                    val_t = dp_text[i - 1][pj] - 0.55 + emit_t
                    if val_t > best_t:
                        best_t = val_t
                        best_t_prev = (pj, 0)
                    val_c = dp_comm[i - 1][pj] - 0.55 + emit_t
                    if val_c > best_t:
                        best_t = val_c
                        best_t_prev = (pj, 1)

            dp_text[i][j] = best_t
            bp_text[i][j] = best_t_prev
            dp_comm[i][j] = best_c
            bp_comm[i][j] = best_c_prev

    # Backtracking
    end_j, end_st = 0, 0
    best_end = neg_inf
    for j in range(n_b):
        if dp_text[n_s - 1][j] > best_end:
            best_end = dp_text[n_s - 1][j]
            end_j, end_st = j, 0
        if dp_comm[n_s - 1][j] > best_end:
            best_end = dp_comm[n_s - 1][j]
            end_j, end_st = j, 1

    path: list[tuple[int, int]] = [(end_j, end_st)]
    cur_j, cur_st = end_j, end_st
    for i in range(n_s - 1, 0, -1):
        prev = bp_text[i][cur_j] if cur_st == 0 else bp_comm[i][cur_j]
        if prev is None:
            prev = (cur_j, cur_st)
        path.append(prev)
        cur_j, cur_st = prev
    path.reverse()

    # Converte em segmentos limpos e agrupa contiguos de mesmo (blockIndex, kind)
    aligned_raw = []
    for i, (j, st) in enumerate(path):
        raw_score = sim[i][j]
        kind = "text" if st == 0 and raw_score >= text_threshold * 0.85 else "commentary"
        aligned_raw.append({
            "start": round(segs[i]["start"], 2),
            "end": round(segs[i]["end"], 2),
            "blockIndex": content_blocks[j]["index"],
            "kind": kind,
            "score": round(raw_score, 3),
        })

    grouped: list[dict] = []
    for item in aligned_raw:
        if (
            grouped
            and grouped[-1]["blockIndex"] == item["blockIndex"]
            and grouped[-1]["kind"] == item["kind"]
            and item["start"] - grouped[-1]["end"] <= 3.0
        ):
            prev = grouped[-1]
            prev_dur = max(0.1, prev["end"] - prev["start"])
            it_dur = max(0.1, item["end"] - item["start"])
            prev["score"] = round((prev["score"] * prev_dur + item["score"] * it_dur) / (prev_dur + it_dur), 3)
            prev["end"] = item["end"]
        else:
            grouped.append(dict(item))

    # Calcula blockStart usando a primeira ocorrencia 'text' de cada bloco (mais confiavel)
    block_start: dict[str, float] = {}
    text_scores: list[float] = []
    comm_dur = 0.0
    tot_dur = 0.0
    for g in grouped:
        dur = max(0.0, g["end"] - g["start"])
        tot_dur += dur
        if g["kind"] == "text":
            key = str(g["blockIndex"])
            if key not in block_start:
                block_start[key] = g["start"]
            text_scores.append(g["score"])
        else:
            comm_dur += dur

    # Se nenhum bloco recebeu 'text', usa fallback de segmentos nao-nulos
    anchored_blocks = len(block_start)
    coverage = round(anchored_blocks / max(1, n_b), 3)
    mean_text_score = (sum(text_scores) / len(text_scores)) if text_scores else 0.0
    comm_ratio = round(comm_dur / max(tot_dur, 0.1), 3)
    # Confidence combina qualidade media dos matches textuais e proporcao util
    confidence = round(min(1.0, mean_text_score * 1.15 * (0.55 + 0.45 * (1.0 - min(0.85, comm_ratio)))), 3)
    final_dur = round(duration_s or (grouped[-1]["end"] if grouped else 0.0), 2)

    return {
        "version": 1,
        "duration": final_dur,
        "segments": grouped,
        "blockStart": block_start,
        "stats": {
            "confidence": confidence,
            "meanTextScore": round(mean_text_score, 3),
            "coverage": coverage,
            "commentaryRatio": comm_ratio,
            "anchoredBlocks": anchored_blocks,
            "totalBlocks": n_b,
        },
    }


def decode_audio_ffmpeg_16k(audio_path: pathlib.Path):
    import shutil
    import subprocess
    import numpy as np

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise FileNotFoundError("Binario 'ffmpeg' nao encontrado no PATH.")
    proc = subprocess.run(
        [
            ffmpeg, "-hide_banner", "-v", "error", "-i", str(audio_path),
            "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-",
        ],
        capture_output=True,
    )
    if proc.returncode != 0 or not proc.stdout:
        raise RuntimeError(f"Falha ao decodificar audio para Whisper: {proc.stderr.decode(errors='replace')[-400:]}")
    return np.frombuffer(proc.stdout, dtype=np.float32)


def transcribe_audio(
    audio_path: pathlib.Path,
    model_name: str = "base",
    transcript_cache: pathlib.Path | None = None,
) -> list[dict]:
    if transcript_cache and transcript_cache.exists():
        cached = json.loads(transcript_cache.read_text(encoding="utf-8"))
        if isinstance(cached, list) and cached:
            print(f"[CACHE] Transcricao reutilizada de {transcript_cache} ({len(cached)} trechos)")
            return cached

    from faster_whisper import WhisperModel

    print(f"[WHISPER] Carregando modelo '{model_name}' (int8 CPU) para {audio_path.name}...")
    audio_arr = decode_audio_ffmpeg_16k(audio_path)
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    segments_gen, info = model.transcribe(
        audio_arr,
        language="pt",
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 400},
        beam_size=1,
    )
    out = []
    for seg in segments_gen:
        out.append({"start": round(float(seg.start), 2), "end": round(float(seg.end), 2), "text": seg.text.strip()})
    print(f"[WHISPER] Concluido: {len(out)} trechos | duracao={info.duration:.1f}s")

    if transcript_cache:
        transcript_cache.parent.mkdir(parents=True, exist_ok=True)
        transcript_cache.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return out


def probe_duration(audio_path: pathlib.Path) -> float:
    import shutil
    import subprocess
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return 0.0
    p = subprocess.run(
        [ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(audio_path)],
        capture_output=True, text=True,
    )
    if p.returncode == 0 and p.stdout.strip():
        try:
            return float(p.stdout.strip())
        except ValueError:
            return 0.0
    return 0.0


def main() -> int:
    ap = argparse.ArgumentParser(description="Alinhador local texto-audio via faster-whisper e DP.")
    ap.add_argument("--book", required=True)
    ap.add_argument("--chapter", required=True)
    ap.add_argument("--audio", help="Override do caminho do arquivo de audio.")
    ap.add_argument("--model", default="base", help="Modelo faster-whisper (tiny|base|small|medium).")
    ap.add_argument("--transcript-cache", help="Arquivo JSON para salvar/reusar transcricao Whisper.")
    ap.add_argument("--threshold", type=float, default=0.24, help="Limiar de similaridade para estado 'text'.")
    ap.add_argument("--update-library", action="store_true", help="Atualiza syncUrl e duration em data/library.json.")
    args = ap.parse_args()

    library = json.loads(LIBRARY_PATH.read_text(encoding="utf-8"))
    book = next((b for b in library["books"] if b["id"] == args.book), None)
    if not book:
        raise ValueError(f"Livro '{args.book}' nao encontrado.")
    chapter = next((c for c in book["chapters"] if c["code"] == args.chapter), None)
    if not chapter:
        raise ValueError(f"Capitulo '{args.chapter}' nao encontrado em '{args.book}'.")

    text_path = ROOT / chapter["textUrl"].lstrip("./")
    audio_path = pathlib.Path(args.audio) if args.audio else ROOT / chapter["audioUrl"].lstrip("./")
    cache_path = pathlib.Path(args.transcript_cache) if args.transcript_cache else None

    blocks = load_text_blocks(text_path)
    raw_segs = transcribe_audio(audio_path, model_name=args.model, transcript_cache=cache_path)
    dur = probe_duration(audio_path) or (raw_segs[-1]["end"] if raw_segs else 0.0)

    result = align_segments_to_blocks(blocks, raw_segs, duration_s=dur, text_threshold=args.threshold)
    result["bookId"] = args.book
    result["chapterCode"] = args.chapter
    result["model"] = args.model
    result["generatedAt"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    out_path = ROOT / "chapters" / args.book / "sync" / f"{args.chapter}.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    st = result["stats"]
    print(
        f"[OK] Sync salvo em {out_path.relative_to(ROOT)} | "
        f"segs={len(result['segments'])} | blocos={st['anchoredBlocks']}/{st['totalBlocks']} ({st['coverage']*100:.1f}%) | "
        f"conf={st['confidence']} | comentario={st['commentaryRatio']*100:.1f}%"
    )

    if args.update_library:
        chapter["syncUrl"] = f"./chapters/{args.book}/sync/{args.chapter}.json"
        if dur > 0:
            chapter["duration"] = int(round(dur))
        library["updatedAt"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        LIBRARY_PATH.write_text(json.dumps(library, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"[OK] library.json atualizado com syncUrl e duration={chapter['duration']}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
