"""Diretor IA de Cinema Sonoro v2 para Higgs TTS 3 (multi-personagem + 43 tags oficiais).

Gera e valida:
  - chapters/<bookId>/cast.json (elenco fixo, vozes de referencia e ambiente sonoro)
  - chapters/<bookId>/audio-script/<code>.screenplay.json (roteiro literal bloco a bloco
    com tags oficiais <|emotion:...>, <|style:...>, <|prosody:...>, <|sfx:...>)

Uso:
  python3 scripts/cinema_diretor.py cast-init --book ivan-ilitch --mode drama
  python3 scripts/cinema_diretor.py direct --book ivan-ilitch --chapter cap-05 --style drama
  python3 scripts/cinema_diretor.py validate --screenplay chapters/ivan-ilitch/audio-script/cap-05.screenplay.json
"""

from __future__ import annotations

import argparse
import json
import pathlib
import re
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

ROOT = pathlib.Path(__file__).resolve().parent.parent

# Catalogo oficial de 43 control tokens de bosonai/higgs-tts-3-4b (PROMPTING.md)
SENTENCE_EMOTION_TAGS = frozenset({
    "affection", "amusement", "anger", "arousal", "awe", "bitterness", "confusion",
    "contemplation", "contentment", "determination", "disgust", "elation", "enthusiasm",
    "fear", "helplessness", "longing", "pride", "relief", "sadness", "shame", "surprise",
})
SENTENCE_STYLE_TAGS = frozenset({"singing", "shouting", "whispering"})
SENTENCE_PROSODY_TAGS = frozenset({
    "speed_very_slow", "speed_slow", "speed_fast", "speed_very_fast",
    "pitch_low", "pitch_high", "expressive_high", "expressive_low",
})
INLINE_PROSODY_TAGS = frozenset({"pause", "long_pause"})
INLINE_SFX_TAGS = frozenset({
    "cough", "laughter", "crying", "screaming", "burping", "humming", "sigh", "sniff", "sneeze",
})

ALL_ALLOWED_TAGS: dict[str, frozenset[str]] = {
    "emotion": SENTENCE_EMOTION_TAGS,
    "style": SENTENCE_STYLE_TAGS,
    "prosody": SENTENCE_PROSODY_TAGS | INLINE_PROSODY_TAGS,
    "sfx": INLINE_SFX_TAGS,
}

AMBIENCE_MODES = ("none", "room_tone", "fireplace", "rain", "library", "night_pad")

TAG_RE = re.compile(r"<\|([a-z_]+):([a-z_]+)\|>")
SFX_SPACE_ERR_RE = re.compile(r"<\|sfx:([a-z_]+)\|>\s+")
SFX_CHECK_RE = re.compile(r"<\|sfx:([a-z_]+)\|>([^\s<]*)")
DASH_DIALOGUE_RE = re.compile(r"^\s*[\u2014\u2013-]\s+")
QUOTE_DIALOGUE_RE = re.compile(r"^\s*[\"\u201c](.+?)[\"\u201d]")
SPEAKER_ATTR_RE = re.compile(
    r"\b(?:disse|respondeu|perguntou|murmurou|gritou|exclamou|sussurrou|pensou|falou|acrescentou)\s+"
    r"([A-Z\u00c0-\u00dd][\w\u00c0-\u00ff]+(?:\s+[A-Z\u00c0-\u00dd][\w\u00c0-\u00ff]+)?)"
)


def clean_no_dashes(text: str) -> str:
    return str(text or "").replace("\u2014", ", ").replace("\u2013", ", ")


def strip_higgs_tags(text: str) -> str:
    return re.sub(r"\s{2,}", " ", TAG_RE.sub("", str(text or ""))).strip()


def validate_higgs_tags(tagged_text: str) -> list[str]:
    """Valida todas as tags inline segundo PROMPTING.md de bosonai/higgs-tts-3-4b."""
    errors: list[str] = []
    txt = str(tagged_text or "")
    for m in TAG_RE.finditer(txt):
        cat, val = m.group(1), m.group(2)
        allowed = ALL_ALLOWED_TAGS.get(cat)
        if not allowed or val not in allowed:
            errors.append(f"Tag invalida: <|{cat}:{val}|>")
            continue
        is_sentence_level = (
            cat in ("emotion", "style")
            or (cat == "prosody" and val in SENTENCE_PROSODY_TAGS)
        )
        if is_sentence_level:
            prefix = txt[:m.start()]
            # Permite apenas outras tags sentence-level ou espacos antes da tag
            if TAG_RE.sub("", prefix).strip():
                errors.append(f"Tag de frase <|{cat}:{val}|> deve ficar no inicio da frase.")
    for m in SFX_SPACE_ERR_RE.finditer(txt):
        errors.append(f"Tag <|sfx:{m.group(1)}|> nao deve ter espaco antes da onomatopeia.")
    for m in SFX_CHECK_RE.finditer(txt):
        if not m.group(2):
            errors.append(f"Tag <|sfx:{m.group(1)}|> precisa de onomatopeia imediata (ex.: Haha, Ahem, Ah).")
    return errors


def load_library_book(book_id: str) -> dict:
    lib_path = ROOT / "data" / "library.json"
    lib = json.loads(lib_path.read_text(encoding="utf-8"))
    for book in lib.get("books", []):
        if book.get("id") == book_id:
            return book
    raise KeyError(f"Livro nao encontrado em data/library.json: {book_id}")


def build_default_cast(book: dict, mode: str = "drama") -> dict:
    lang_raw = str(book.get("language") or "pt-BR").lower()
    lang = "en" if lang_raw.startswith("en") else "pt"
    ambience = {
        "drama": "fireplace",
        "estudo": "library",
        "noturno": "night_pad",
    }.get(mode, "room_tone")

    cast = {
        "bookId": book.get("id"),
        "title": book.get("title"),
        "language": lang,
        "mode": mode,
        "ambience": ambience,
        "ambienceDb": -28.0 if mode != "estudo" else -34.0,
        "duckDb": -8.0,
        "masterPreset": "drama" if mode in ("drama", "noturno") else "estudo",
        "credit": "This audio was created with Boson AI's Higgs Audio - https://www.boson.ai/higgs-audio",
        "characters": {
            "narrador": {
                "voiceId": "narrador_drama" if mode == "drama" else ("narrador_noturno" if mode == "noturno" else "narrador_estudo"),
                "name": "Narrador principal",
                "refWav": "",
                "refText": "",
                "defaultEmotion": "contemplation" if mode != "estudo" else "contentment",
                "defaultProsody": "speed_slow" if mode == "noturno" else "expressive_high",
                "temperature": 0.78 if mode == "drama" else 0.65,
            },
        },
    }
    if mode == "drama":
        cast["characters"]["personagem_1"] = {
            "voiceId": "voz_masc_grave",
            "name": "Interlocutor grave",
            "refWav": "",
            "refText": "",
            "defaultEmotion": "determination",
            "defaultProsody": "expressive_high",
            "temperature": 0.85,
        }
        cast["characters"]["personagem_2"] = {
            "voiceId": "voz_fem_expressiva",
            "name": "Interlocutora expressiva",
            "refWav": "",
            "refText": "",
            "defaultEmotion": "affection",
            "defaultProsody": "expressive_high",
            "temperature": 0.85,
        }
    return cast


def infer_emotion_and_prosody(text: str, style: str, is_dialogue: bool) -> tuple[list[str], str, str | None]:
    """Escolhe tags oficiais sutis de atuacao e foley cue opcional a partir do texto literal."""
    low = text.lower()
    prefix_tags: list[str] = []
    foley_cue: str | None = None

    if style == "noturno":
        prefix_tags.append("<|prosody:speed_slow|>")
        prefix_tags.append("<|prosody:pitch_low|>")

    if any(w in low for w in ("morreu", "morte", "enterro", "caixao", "caixão", "dor", "lagrima", "lágrima", "triste", "sofre", "agonia", "dead", "funeral", "grief", "tears")):
        prefix_tags.append("<|emotion:sadness|>")
        if style == "drama" and "suspir" in low:
            foley_cue = "sigh_soft"
    elif any(w in low for w in ("sussurr", "segredo", "baixinho", "whisper", "secretly")):
        prefix_tags.append("<|style:whispering|>")
    elif any(w in low for w in ("grit", "berr", "furios", "raiva", "odiei", "maldito", "shout", "scream", "angry", "fury")):
        prefix_tags.append("<|emotion:anger|>")
    elif any(w in low for w in ("medo", "terror", "receio", "assust", "panico", "pânico", "fear", "afraid", "panic")):
        prefix_tags.append("<|emotion:fear|>")
    elif any(w in low for w in ("riso", "rir", "riu", "gargalh", "engrac", "engraç", "divertid", "ironia", "laugh", "haha", "funny")):
        prefix_tags.append("<|emotion:amusement|>")
    elif any(w in low for w in ("surpres", "espant", "de repente", "subitamente", "suddenly", "surpris")):
        prefix_tags.append("<|emotion:surprise|>")
    elif any(w in low for w in ("pensou", "reflet", "questao", "questão", "exemplo", "conceito", "por que", "porque", "remember", "lesson", "mistake")):
        prefix_tags.append("<|emotion:contemplation|>")
    elif any(w in low for w in ("feliz", "alegri", "radiante", "maravilh", "vitoria", "vitória", "happy", "joy", "excited")):
        prefix_tags.append("<|emotion:enthusiasm|>")
    elif is_dialogue and style == "drama":
        prefix_tags.append("<|prosody:expressive_high|>")
    elif style == "estudo":
        prefix_tags.append("<|emotion:contentment|>")

    if not any("expressive_" in t for t in prefix_tags) and style == "drama":
        prefix_tags.append("<|prosody:expressive_high|>")

    # Evita duplicatas mantendo ordem
    dedup: list[str] = []
    for tag in prefix_tags:
        if tag not in dedup:
            dedup.append(tag)

    # Insercao inline conservadora de pausa dramatica e SFX apenas quando ha gatilho textual claro
    body = text.strip()
    if style == "drama":
        body = re.sub(r"\.\.\.\s+", "... <|prosody:pause|> ", body)
        if re.search(r"\b(haha|hehe)\b", body, flags=re.IGNORECASE):
            body = re.sub(r"\b(haha|hehe)\b", r"<|sfx:laughter|>\1", body, count=1, flags=re.IGNORECASE)
        elif re.search(r"\b(ahem|cof)\b", body, flags=re.IGNORECASE):
            body = re.sub(r"\b(ahem|cof)\b", r"<|sfx:cough|>\1", body, count=1, flags=re.IGNORECASE)

    # Cues de ambiente/foley discretos
    if any(w in low for w in ("chuva", "tempestade", "rain", "storm")):
        foley_cue = "rain_swell"
    elif any(w in low for w in ("lareira", "fogo", "fire", "fireplace")):
        foley_cue = "fire_crackle"
    elif any(w in low for w in ("porta", "bateu", "knock", "door")):
        foley_cue = "door_knock"

    tagged = "".join(dedup[:2]) + body
    return dedup[:2], tagged, foley_cue


def pick_speaker_for_block(text: str, cast: dict, idx: int, last_dialogue_speaker: str) -> tuple[str, bool]:
    chars = list(cast.get("characters", {}).keys())
    if "narrador" not in chars:
        chars.insert(0, "narrador")
    dialogue_chars = [c for c in chars if c != "narrador"]

    is_dialogue = bool(DASH_DIALOGUE_RE.match(text) or QUOTE_DIALOGUE_RE.match(text))
    if not is_dialogue or not dialogue_chars:
        return "narrador", False

    # Tenta identificar personagem explicitamente citado no elenco
    low = text.lower()
    for cid in dialogue_chars:
        info = cast["characters"].get(cid, {})
        name = str(info.get("name") or "").lower()
        if cid.lower() in low or (name and len(name) >= 4 and name.split()[0] in low):
            return cid, True

    m = SPEAKER_ATTR_RE.search(text)
    if m:
        attr_low = m.group(1).lower()
        for cid in dialogue_chars:
            info = cast["characters"].get(cid, {})
            if attr_low in str(info.get("name") or "").lower():
                return cid, True

    # Alterna entre interlocutores apenas em modo drama
    if cast.get("mode") == "drama" and len(dialogue_chars) >= 2:
        next_spk = dialogue_chars[1] if last_dialogue_speaker == dialogue_chars[0] else dialogue_chars[0]
        return next_spk, True
    return dialogue_chars[0], True


def build_screenplay(book: dict, chapter_data: dict, cast: dict, style: str = "drama") -> dict:
    blocks = chapter_data.get("blocks", [])
    turns: list[dict] = []
    last_dialogue_speaker = ""
    turn_id = 1

    for bi, block in enumerate(blocks):
        if not block:
            continue
        btype = block.get("type", "paragraph")
        if btype in ("figure", "table", "divider", "synopsis"):
            continue
        if btype == "list" and isinstance(block.get("items"), list):
            raw_text = ". ".join(
                (it if isinstance(it, str) else str(it.get("text") or "")).strip()
                for it in block["items"]
                if (it if isinstance(it, str) else str(it.get("text") or "")).strip()
            )
        else:
            raw_text = str(block.get("text") or "").strip()

        if not raw_text:
            continue

        speaker, is_dialogue = pick_speaker_for_block(raw_text, cast, bi, last_dialogue_speaker)
        if is_dialogue:
            last_dialogue_speaker = speaker

        # Limpa apenas travessao inicial de fala para nao confundir a sintese mantendo literalidade no campo text
        spoken_base = DASH_DIALOGUE_RE.sub("", raw_text).strip() if is_dialogue else raw_text
        _, tagged_text, foley_cue = infer_emotion_and_prosody(spoken_base, style, is_dialogue)

        pause_after_ms = 650
        if btype == "heading":
            pause_after_ms = 900
        elif btype == "quote":
            pause_after_ms = 800
        elif is_dialogue:
            pause_after_ms = 420
        if style == "noturno":
            pause_after_ms = int(pause_after_ms * 1.25)

        turns.append({
            "id": f"turn-{turn_id:04d}",
            "blockIndex": bi,
            "blockType": btype,
            "speaker": speaker,
            "text": raw_text,
            "taggedText": tagged_text,
            "pauseAfterMs": pause_after_ms,
            "foleyCue": foley_cue,
        })
        turn_id += 1

    return {
        "schemaVersion": 2,
        "engine": "higgs-tts-3",
        "bookId": book.get("id"),
        "chapterCode": chapter_data.get("chapterCode"),
        "chapterTitle": chapter_data.get("title"),
        "language": cast.get("language", "pt"),
        "style": style,
        "ambience": cast.get("ambience", "room_tone"),
        "ambienceDb": cast.get("ambienceDb", -30.0),
        "duckDb": cast.get("duckDb", -8.0),
        "masterPreset": cast.get("masterPreset", "drama"),
        "credit": cast.get("credit", ""),
        "turns": turns,
    }


def validate_screenplay(screenplay: dict, cast: dict | None = None) -> tuple[bool, list[str]]:
    errors: list[str] = []
    turns = screenplay.get("turns")
    if not isinstance(turns, list) or not turns:
        return False, ["Roteiro sem turnos."]

    cast_chars = set((cast or {}).get("characters", {}).keys())
    seen_ids: set[str] = set()
    for i, turn in enumerate(turns):
        tid = turn.get("id") or f"index-{i}"
        if tid in seen_ids:
            errors.append(f"Turno duplicado: {tid}")
        seen_ids.add(tid)
        if cast_chars and turn.get("speaker") not in cast_chars:
            errors.append(f"{tid}: speaker '{turn.get('speaker')}' nao existe em cast.json.")
        if not str(turn.get("text") or "").strip():
            errors.append(f"{tid}: texto literal vazio.")
        tagged = str(turn.get("taggedText") or "")
        for err in validate_higgs_tags(tagged):
            errors.append(f"{tid}: {err}")
        if not isinstance(turn.get("blockIndex"), int) or turn["blockIndex"] < 0:
            errors.append(f"{tid}: blockIndex invalido.")
    return len(errors) == 0, errors


def main() -> int:
    ap = argparse.ArgumentParser(description="Diretor IA Cinema Sonoro v2 para Higgs TTS 3.")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_cast = sub.add_parser("cast-init", help="Cria ou preserva chapters/<bookId>/cast.json.")
    p_cast.add_argument("--book", required=True)
    p_cast.add_argument("--mode", choices=["drama", "estudo", "noturno"], default="drama")
    p_cast.add_argument("--force", action="store_true")

    p_dir = sub.add_parser("direct", help="Gera roteiro literal screenplay.json com tags Higgs TTS 3.")
    p_dir.add_argument("--book", required=True)
    p_dir.add_argument("--chapter", required=True)
    p_dir.add_argument("--style", choices=["drama", "estudo", "noturno"], default="")
    p_dir.add_argument("--output", default="")

    p_val = sub.add_parser("validate", help="Valida tags e elenco de um screenplay.json.")
    p_val.add_argument("--screenplay", required=True)
    p_val.add_argument("--cast", default="")

    args = ap.parse_args()

    if args.cmd == "cast-init":
        book = load_library_book(args.book)
        out = ROOT / "chapters" / args.book / "cast.json"
        if out.exists() and not args.force:
            print(f"[SKIP] {out} ja existe (use --force para recriar).")
            return 0
        cast = build_default_cast(book, mode=args.mode)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(cast, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"[OK] Elenco criado em {out} (modo={args.mode}, ambiente={cast['ambience']})")
        return 0

    if args.cmd == "direct":
        book = load_library_book(args.book)
        cast_path = ROOT / "chapters" / args.book / "cast.json"
        if not cast_path.exists():
            cast = build_default_cast(book, mode=args.style or "drama")
            cast_path.parent.mkdir(parents=True, exist_ok=True)
            cast_path.write_text(json.dumps(cast, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        else:
            cast = json.loads(cast_path.read_text(encoding="utf-8"))

        text_path = ROOT / "chapters" / args.book / "text" / f"{args.chapter}.json"
        if not text_path.exists():
            raise FileNotFoundError(f"Texto do capitulo nao encontrado: {text_path}")
        ch_data = json.loads(text_path.read_text(encoding="utf-8"))
        style = args.style or cast.get("mode") or "drama"
        sp = build_screenplay(book, ch_data, cast, style=style)
        ok, errs = validate_screenplay(sp, cast)
        if not ok:
            for err in errs:
                print(f"[ERRO] {err}", file=sys.stderr)
            return 1

        out = pathlib.Path(args.output) if args.output else (ROOT / "chapters" / args.book / "audio-script" / f"{args.chapter}.screenplay.json")
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(sp, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"[OK] Roteiro salvo em {out} ({len(sp['turns'])} turnos, estilo={style}, 0 erros de tag)")
        return 0

    if args.cmd == "validate":
        sp_path = pathlib.Path(args.screenplay)
        sp = json.loads(sp_path.read_text(encoding="utf-8"))
        cast_path = pathlib.Path(args.cast) if args.cast else (ROOT / "chapters" / str(sp.get("bookId") or "") / "cast.json")
        cast = json.loads(cast_path.read_text(encoding="utf-8")) if cast_path.exists() else None
        ok, errs = validate_screenplay(sp, cast)
        if ok:
            print(f"[OK] {sp_path.name} valido ({len(sp.get('turns', []))} turnos)")
            return 0
        for err in errs:
            print(f"[ERRO] {err}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
