"""Diretor de audio pre-geracao e montador de cenas para o NotebookLM Immersive Audio.

Subcomandos:
  show-init    --book <bookId> [--mode ficcao|nao-ficcao-fiel|podcast-comentado]
  prepare      --book <bookId> --chapter <code> [--mode auto|ficcao|nao-ficcao-fiel|podcast-comentado] [--target-words 750]
  stitch       --inputs c1.m4a c2.m4a ... --output out.m4a [--gap 0.65] [--master --preset estudo|drama]
  plan-summary --book <bookId> --chapter <code>
"""

from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

ROOT = pathlib.Path(__file__).resolve().parent.parent
LIBRARY_PATH = ROOT / "data" / "library.json"

PROSODIC_ARCS = [
    ("abertura-instigante", "Keep the pace brisk and energetic.", "Keep the tone curious and inquisitive.", "ataque firme logo na primeira frase, desperte curiosidade sem exageros"),
    ("narrativa-viva", "Speak at a natural, steady pace.", "Keep the tone clear and engaging.", "fluidez cinematografica, enfase nitida em verbos de acao e imagens concretas"),
    ("confronto-dialogado", "Keep the pace brisk and energetic.", "Keep the tone warm and conversational.", "alternancia agil entre vozes, marcando contraste de temperamento e respiracao real"),
    ("ironia-seca", "Speak at a natural, steady pace.", "Keep the tone analytical and measured.", "inflexao contida, humor seco nas entrelinhas e pausas curtas antes da virada"),
    ("tensao-crescente", "Speak at a natural, steady pace.", "Keep the tone calm and authoritative.", "projecao controlada que cresce nos detalhes importantes, sem gritar"),
    ("reflexao-intima", "Keep the pace measured and unhurried.", "Keep the tone warm and conversational.", "voz mais proxima e calma, pausas breves para deixar a ideia assentar"),
    ("sintese-energica", "Keep the pace brisk and energetic.", "Keep the tone clear and engaging.", "encerramento objetivo e vibrante, deixando a ideia central gravada"),
]

ANTI_CLICHE_GUARDRAIL = (
    "Evite entusiasmo forcado, risadinhas artificiais, melodrama, repeticao de bordoes "
    "e cliches como 'virada de chave', 'divisor de aguas', 'de cair o queixo', 'mergulho profundo' "
    "ou 'momento eureka'. Varie entonacao, ritmo, volume e respiracao de forma humana e natural "
    "a cada paragrafo para nunca soar monotonico ou robotico."
)


def clean_dashes(text: str) -> str:
    return re.sub(r"\s*[—–]\s*", ", ", str(text or "")).strip()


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


def load_library() -> dict:
    return json.loads(LIBRARY_PATH.read_text(encoding="utf-8"))


def find_book_and_chapter(library: dict, book_id: str, chapter_code: str | None = None):
    book = next((b for b in library.get("books", []) if b["id"] == book_id), None)
    if not book:
        raise ValueError(f"Livro '{book_id}' nao encontrado em data/library.json.")
    if chapter_code is None:
        return book, None
    chapter = next((c for c in book.get("chapters", []) if c["code"] == chapter_code), None)
    if not chapter:
        raise ValueError(f"Capitulo '{chapter_code}' nao encontrado em '{book_id}'.")
    return book, chapter


def detect_mode(book: dict, requested: str) -> str:
    if requested != "auto":
        return requested
    genres = " ".join(book.get("genres", [])).lower()
    if any(k in genres for k in ("ficcao", "ficção", "romance", "literatura", "conto", "drama")):
        return "ficcao"
    return "nao-ficcao-fiel"


def build_show_spec(book: dict, mode: str, existing: dict | None = None) -> dict:
    anti_mono = (
        " Variacao prosodica obrigatoria: mude sutilmente altura, velocidade e intensidade conforme "
        "a intencao da frase (pergunta, ironia, revelacao, dialogo), com micro-pausas e respiracao "
        "natural entre frases, sem cadencia repetitiva."
    )
    if existing:
        spec = dict(existing)
        spk = clean_dashes(spec.get("speaker_summary", ""))
        if "Variacao prosodica" not in spk:
            spk = (spk + anti_mono).strip()
        snd = clean_dashes(spec.get("sound_summary", ""))
        spec["speaker_summary"] = spk
        spec["sound_summary"] = snd
        spec["title"] = clean_dashes(spec.get("title", book["title"]))
        spec["premise"] = clean_dashes(spec.get("premise", ""))
        spec["preview_spec"] = [None, spk, snd]
        return spec

    if mode == "ficcao":
        spk = (
            "Narrador adulto de voz baritono quente, diccao limpa e cadencia viva que varia "
            "entre intimidade e urgencia; vozes distintas para cada personagem respeitando idade, "
            "temperamento e intencao dramatica em cada dialogo." + anti_mono
        )
        snd = (
            "Paisagem sonora discreta e organica fiel a epoca do livro: silencio de sala realista, "
            "transicoes curtas e suaves de cordas graves ou piano em volume muito baixo, e efeitos "
            "pontuais sutis (passos, papel, porta, ambiente) sempre bem abaixo da voz principal."
        )
        archetype = "dramatized_audiobook"
        premise = (
            f"Audiolivro dramatizado de elenco completo em portugues do Brasil, fiel ao texto "
            f"de {book['author']} na ordem exata dos paragrafos."
        )
        title = f"{book['title']}: Audio-Drama Integral"
    elif mode == "podcast-comentado":
        spk = (
            "Host 1 (Expositor): voz firme, clara e curiosa que conduz os argumentos do autor na ordem "
            "do texto. Host 2 (Analista Cetico): voz contrastante, agil e direta que faz perguntas reais, "
            "traz exemplos concretos e desafia exageros sem entusiasmo forcado." + anti_mono
        )
        snd = (
            "Estudio seco e limpo de radio documental, zero musica de fundo constante, apenas vinheta "
            "instrumental minimalista de 2 segundos nas transicoes de bloco."
        )
        archetype = "analytical_podcast"
        premise = (
            f"Discussao analitica e fiel sobre {book['title']} ({book['author']}), "
            "aprofundando os mecanismos do capitulo com ritmo vivo."
        )
        title = f"{book['title']}: Estudo Comentado"
    else:
        spk = (
            "Narrador principal (voz baritono clara, segura, dinamica e proxima ao microfone) que le "
            "o texto integral em ritmo natural e envolvente; segunda voz sutil (timbre mais leve e agudo) "
            "reservada apenas para citacoes literais destacadas, tabelas comparativas ou interrupcoes "
            "curtas de esclarecimento." + anti_mono
        )
        snd = (
            "Estudio intimo de madeira com acustica quente e limpa, sem musica alta durante a leitura, "
            "usando apenas transicoes sonoras minimas de 1 a 2 segundos nas mudancas de secao."
        )
        archetype = "narrated_nonfiction"
        premise = (
            f"Narracao fiel e envolvente de {book['title']} ({book['author']}) em portugues do Brasil, "
            "seguindo a ordem exata dos blocos para leitura acompanhada."
        )
        title = f"{book['title']}: Narracao Integral"

    return {
        "title": clean_dashes(title),
        "premise": clean_dashes(premise),
        "archetype_id": archetype,
        "speaker_summary": clean_dashes(spk),
        "sound_summary": clean_dashes(snd),
        "preview_spec": [None, clean_dashes(spk), clean_dashes(snd)],
    }


def block_to_spoken_text(block: dict) -> str:
    btype = block.get("type", "paragraph")
    if btype == "table":
        cap = clean_dashes(block.get("caption", "Tabela comparativa"))
        headers = [clean_dashes(h) for h in block.get("headers", [])]
        rows = block.get("rows", [])
        lines = [f"{cap}."]
        for row in rows:
            pairs = []
            for idx, val in enumerate(row):
                h = headers[idx] if idx < len(headers) else f"Coluna {idx + 1}"
                pairs.append(f"{h}: {clean_dashes(val)}")
            lines.append("; ".join(pairs) + ".")
        if block.get("note"):
            lines.append(f"Nota: {clean_dashes(block['note'])}")
        return " ".join(lines)
    return str(block.get("text", "")).strip()


def block_word_count(block: dict) -> int:
    return len(block_to_spoken_text(block).split())


def detect_sfx_cues(text: str, mode: str) -> list[str]:
    low = text.lower()
    cues: list[str] = []
    if mode == "ficcao":
        rules = [
            (r"\b(jornal|papel|carta|folha|processo|envelope)\b", "folha de papel discreta"),
            (r"\b(relogio|relógio|hora|tique)\b", "relogio de parede distante"),
            (r"\b(porta|bateu|campainha|sineta)\b", "porta de madeira ou sineta suave"),
            (r"\b(passos|corredor|escada|salao|salão)\b", "passos leves em piso de madeira"),
            (r"\b(carruagem|trem|cavalo|rua)\b", "ambiente externo abafado"),
            (r"\b(sino|igreja|velorio|velório|cortejo)\b", "sino distante muito baixo"),
            (r"\b(chuva|vento|tempestade|neve)\b", "vento ou chuva leve ao longe"),
        ]
    else:
        rules = [
            (r"\b(tabela|compar|coluna|quadro)\b", "transicao curta marcando comparacao"),
            (r"\b(capitulo|capítulo|secao|seção|parte)\b", "vinheta curta de 1s de abertura"),
        ]
    for pattern, label in rules:
        if re.search(pattern, low) and label not in cues:
            cues.append(label)
    return cues[:3]


def infer_block_tag(block: dict, prev_tag: str, scene_arc: str) -> tuple[str, str, str]:
    btype = block.get("type", "paragraph")
    txt = block_to_spoken_text(block)
    if btype == "heading":
        return "abertura de secao", "medio-firme", "0.7s"
    if btype == "quote":
        return "citacao destacada", "pausado-intimo", "0.6s"
    if btype == "table":
        return "comparacao clara", "cadenciado", "0.6s"
    if btype == "synopsis":
        return "pre-ativacao curta", "vivo-claro", "0.6s"
    if re.search(r"^\s*[-—–«\"]", txt) or txt.count("«") > 0 or txt.count('"') >= 2:
        return "dialogo vivo", "natural-agil", "0.4s"
    if "?" in txt and len(txt) < 280:
        return "pergunta provocadora", "suspenso-curioso", "0.5s"
    if "!" in txt and len(txt) < 240:
        return "enfase direta", "energico-contido", "0.4s"
    if scene_arc == "ironia-seca" and prev_tag != "ironia contida":
        return "ironia contida", "natural-seco", "0.4s"
    if scene_arc == "reflexao-intima":
        return "reflexao proxima", "calmo-vivo", "0.5s"
    return "narrativa fluida", "natural-vivo", "0.35s"


def segment_blocks_into_scenes(
    blocks: list[dict],
    target_words: int = 750,
    min_words: int = 420,
    max_words: int = 980,
) -> list[dict]:
    """Divide blocks[] em cenas focadas de 550 a 950 palavras respeitando headings."""
    usable = [(i, b, block_word_count(b)) for i, b in enumerate(blocks) if block_word_count(b) > 0]
    if not usable:
        return []

    scenes: list[dict] = []
    cur_items: list[tuple[int, dict, int]] = []
    cur_words = 0

    def flush():
        nonlocal cur_items, cur_words
        if not cur_items:
            return
        start_idx = cur_items[0][0]
        end_idx = cur_items[-1][0]
        scenes.append({
            "sceneNumber": len(scenes) + 1,
            "blockStart": start_idx,
            "blockEnd": end_idx,
            "wordCount": cur_words,
            "blocks": [(idx, b) for idx, b, _ in cur_items],
        })
        cur_items = []
        cur_words = 0

    for pos, (idx, b, wc) in enumerate(usable):
        is_heading = b.get("type") == "heading"
        if cur_items and is_heading and cur_words >= min_words:
            flush()
        elif cur_items and cur_words + wc > max_words and cur_words >= min_words // 2:
            flush()
        elif cur_items and cur_words >= target_words and b.get("type") not in ("list-item",):
            # Evita deixar um rabicho minusculo na ultima cena
            remaining = sum(w for _, _, w in usable[pos:])
            if remaining >= min_words * 0.6:
                flush()
        cur_items.append((idx, b, wc))
        cur_words += wc

    flush()

    # Se a ultima cena ficou curta demais e cabe na anterior, mescla
    if len(scenes) >= 2 and scenes[-1]["wordCount"] < 220 and (scenes[-2]["wordCount"] + scenes[-1]["wordCount"]) <= max_words + 200:
        last = scenes.pop()
        scenes[-1]["blocks"].extend(last["blocks"])
        scenes[-1]["blockEnd"] = last["blockEnd"]
        scenes[-1]["wordCount"] += last["wordCount"]

    return scenes


def choose_scene_arc(scene_idx: int, total_scenes: int, text_sample: str, prev_arc: str, mode: str) -> tuple[str, str, str, str]:
    """Escolhe arco prosodico garantindo contraste entre cenas consecutivas."""
    if scene_idx == 0:
        preferred = "abertura-instigante"
    elif scene_idx == total_scenes - 1:
        preferred = "sintese-energica"
    elif mode == "ficcao" and (text_sample.count("?") >= 3 or re.search(r"^\s*[-«\"]", text_sample, re.M)):
        preferred = "confronto-dialogado"
    elif re.search(r"\b(iron|ridicul|troux|absurd|comico|cômico|hipocris|fars)\b", text_sample.lower()):
        preferred = "ironia-seca"
    elif re.search(r"\b(morte|dor|solidao|solidão|medo|silencio|silêncio|angusti)\b", text_sample.lower()):
        preferred = "reflexao-intima"
    elif re.search(r"\b(crise|colapso|choque|perigo|risco|guerra|queda|crash)\b", text_sample.lower()):
        preferred = "tensao-crescente"
    else:
        preferred = "narrativa-viva"

    if preferred == prev_arc:
        for arc in PROSODIC_ARCS:
            if arc[0] != prev_arc and arc[0] not in ("abertura-instigante", "sintese-energica"):
                return arc
    for arc in PROSODIC_ARCS:
        if arc[0] == preferred:
            return arc
    return PROSODIC_ARCS[1]


def recommended_minutes(word_count: int, mode: str) -> int:
    # ~150 palavras/min em leitura viva; NotebookLM aceita 5, 10, 20, 30, 40
    target_wpm = 145 if mode == "ficcao" else 155 if mode == "nao-ficcao-fiel" else 120
    est = word_count / target_wpm
    if est <= 6.8:
        return 5
    if est <= 13.5:
        return 10
    if est <= 24.0:
        return 20
    if est <= 34.0:
        return 30
    return 40


def build_scene_prompt(
    book: dict,
    chapter: dict,
    scene: dict,
    total_scenes: int,
    mode: str,
    arc_tuple: tuple[str, str, str, str],
    sfx_cues: list[str],
    show_spec: dict,
) -> str:
    arc_name, speed_dir, tone_dir, acting_hint = arc_tuple
    ch_label = (
        f"Prologo: {chapter['title']}"
        if chapter["code"] == "prologo"
        else f"Epilogo: {chapter['title']}"
        if chapter["code"] == "epilogo"
        else f"Capitulo {chapter['number']}: {chapter['title']}"
    )
    scene_tag = f"Cena {scene['sceneNumber']} de {total_scenes} (blocos {scene['blockStart']} a {scene['blockEnd']})"

    # Camada 1: Formato e Premissa + contrato cronologico
    if mode == "ficcao":
        layer1 = (
            f"Make this a chaptered documentary and dramatized reading in pt-BR of ONLY {scene_tag} "
            f"from {ch_label} of \"{book['title']}\" ({book['author']}). "
            "Siga rigorosamente a ordem cronologica de [BLOCO 01] ate o ultimo bloco da fonte, "
            "sem resumir, sem pular dialogos e sem antecipa-los. NAO leia em voz alta as tags entre colchetes."
        )
    elif mode == "podcast-comentado":
        layer1 = (
            f"Make this a clear, straightforward analysis in pt-BR of ONLY {scene_tag} "
            f"from {ch_label} of \"{book['title']}\" ({book['author']}). "
            "Percorra os blocos na ordem da fonte, alternando exposicao fiel e analise curta."
        )
    else:
        layer1 = (
            f"Make this a step-by-step explainer and faithful narrated reading in pt-BR of ONLY {scene_tag} "
            f"from {ch_label} of \"{book['title']}\" ({book['author']}). "
            "Percorra rigorosamente na ordem de [BLOCO 01] ate o ultimo bloco, mantendo cada argumento, "
            "exemplo e citacao sem inverter a ordem nem omitir pontos. NAO leia em voz alta as tags entre colchetes."
        )

    # Camada 2: Elenco e direcao vocal
    layer2 = f"Cast and voice direction: {clean_dashes(show_spec.get('speaker_summary', ''))}"

    # Camada 3: Musica e paisagem sonora
    if sfx_cues:
        sfx_line = ", ".join(sfx_cues)
        layer3 = (
            f"Feature music sparingly at transitions only (very low volume under voice). "
            f"Ambience and subtle cues for this scene: {sfx_line}. "
            "Open directly on speech or at most 1 second of transition."
        )
    else:
        layer3 = (
            "Do not include constant music in the show. Clean warm studio acoustics with zero "
            "distracting background effects; open directly on speech."
        )

    # Camada 4: Velocidade, tom e anti-monotonia
    layer4 = f"{speed_dir} {tone_dir} Arco desta cena ({arc_name}): {acting_hint}. {ANTI_CLICHE_GUARDRAIL}"

    # Camada 5: Beats / pilares reais desta cena
    beat_lines = []
    for rel_i, (b_idx, b) in enumerate(scene["blocks"], start=1):
        snippet = re.sub(r"\s+", " ", block_to_spoken_text(b))[:95].strip()
        beat_lines.append(f"- [BLOCO {rel_i:02d}] ({b.get('type', 'paragraph')}, idx {b_idx}): {snippet}...")
    layer5 = "Beats obrigatorios em ordem:\n" + "\n".join(beat_lines[:10])
    if len(beat_lines) > 10:
        layer5 += f"\n- ... ate [BLOCO {len(beat_lines):02d}], sem pular o encerramento da cena."

    # Camada 6: Grounding anchor estrito
    layer6 = "Use ONLY facts, figures, quotes, dialogue, and details from the uploaded scene source; do not invent outside claims."

    prompt = "\n\n".join([layer1, layer2, layer3, layer4, layer5, layer6])
    return clean_dashes(prompt)[:4800]


def write_scene_markdown(
    out_path: pathlib.Path,
    book: dict,
    chapter: dict,
    scene: dict,
    total_scenes: int,
    arc_tuple: tuple[str, str, str, str],
    sfx_cues: list[str],
    mode: str,
) -> None:
    arc_name, speed_dir, tone_dir, acting_hint = arc_tuple
    lines = [
        f"# {book['title']} - {chapter['code']} - Cena {scene['sceneNumber']:02d}/{total_scenes:02d}",
        "",
        "[DIRECAO DE CENA - NAO LER EM VOZ ALTA]",
        f"Modo: {mode}",
        f"Arco: {arc_name} ({acting_hint})",
        f"Ritmo: {speed_dir}",
        f"Tom: {tone_dir}",
        f"Blocos do livro: {scene['blockStart']} a {scene['blockEnd']} ({scene['wordCount']} palavras)",
        f"Sinais sonoros sutis: {', '.join(sfx_cues) if sfx_cues else 'estudio limpo sem efeitos'}",
        "Regra critica: leia o conteudo em ordem exata de [BLOCO 01] ao ultimo, ignorando todas as tags entre colchetes.",
        "[/DIRECAO DE CENA]",
        "",
    ]
    prev_tag = ""
    for rel_i, (b_idx, b) in enumerate(scene["blocks"], start=1):
        tag, pace, pause = infer_block_tag(b, prev_tag, arc_name)
        prev_tag = tag
        lines.append(f"[BLOCO {rel_i:02d} | ORIGEM: {b_idx} | TOM: {tag} | RITMO: {pace} | PAUSA: {pause}]")
        lines.append(block_to_spoken_text(b))
        lines.append("")
    out_path.write_text("\n".join(lines).strip() + "\n", encoding="utf-8")


def cmd_show_init(args: argparse.Namespace) -> int:
    library = load_library()
    book, _ = find_book_and_chapter(library, args.book)
    mode = detect_mode(book, args.mode)
    show_path = ROOT / "chapters" / book["id"] / "show.json"
    existing = json.loads(show_path.read_text(encoding="utf-8")) if show_path.exists() and not args.overwrite else None
    spec = build_show_spec(book, mode, existing)
    show_path.parent.mkdir(parents=True, exist_ok=True)
    show_path.write_text(json.dumps(spec, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[OK] show.json salvo em {show_path.relative_to(ROOT)} (modo={mode}, archetype={spec['archetype_id']})")
    return 0


def cmd_prepare(args: argparse.Namespace) -> int:
    library = load_library()
    book, chapter = find_book_and_chapter(library, args.book, args.chapter)
    mode = detect_mode(book, args.mode)

    text_rel = chapter.get("textUrl", "")
    if not text_rel:
        raise ValueError(f"Capitulo {book['id']}/{chapter['code']} nao possui textUrl.")
    text_path = ROOT / text_rel.lstrip("./")
    text_data = json.loads(text_path.read_text(encoding="utf-8"))
    blocks = text_data.get("blocks") or []

    show_path = ROOT / "chapters" / book["id"] / "show.json"
    if not show_path.exists():
        spec = build_show_spec(book, mode, None)
        show_path.parent.mkdir(parents=True, exist_ok=True)
        show_path.write_text(json.dumps(spec, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    else:
        spec = json.loads(show_path.read_text(encoding="utf-8"))

    raw_scenes = segment_blocks_into_scenes(blocks, target_words=args.target_words)
    script_dir = ROOT / "chapters" / book["id"] / "audio-script"
    scenes_dir = script_dir / f"{chapter['code']}-cenas"
    scenes_dir.mkdir(parents=True, exist_ok=True)

    # Limpa cenas antigas para nao deixar lixo de execucoes anteriores
    for old_md in scenes_dir.glob("cena-*.md"):
        old_md.unlink()

    notebook_id = book.get("notebookId", "<NOTEBOOK_ID>")
    out_scenes = []
    prev_arc = ""
    for i, sc in enumerate(raw_scenes):
        sample = " ".join(block_to_spoken_text(b) for _, b in sc["blocks"])
        arc_tuple = choose_scene_arc(i, len(raw_scenes), sample, prev_arc, mode)
        prev_arc = arc_tuple[0]
        sfx_cues = detect_sfx_cues(sample, mode)
        minutes = recommended_minutes(sc["wordCount"], mode)
        prompt = build_scene_prompt(book, chapter, sc, len(raw_scenes), mode, arc_tuple, sfx_cues, spec)
        md_path = scenes_dir / f"cena-{sc['sceneNumber']:02d}.md"
        write_scene_markdown(md_path, book, chapter, sc, len(raw_scenes), arc_tuple, sfx_cues, mode)

        md_rel = str(md_path.relative_to(ROOT)).replace("\\", "/")
        show_rel = str(show_path.relative_to(ROOT)).replace("\\", "/")
        nlm_cmd = (
            f'nlm audio create {notebook_id} --format immersive --minutes {minutes} '
            f'--language {book.get("language", "pt-BR")} --show-json @{show_rel} '
            f'--source-ids "<ID_FONTE_CENA_{sc["sceneNumber"]:02d}>" '
            f'--focus "{prompt[:160]}..." --confirm --json'
        )
        out_scenes.append({
            "sceneNumber": sc["sceneNumber"],
            "file": md_rel,
            "blockStart": sc["blockStart"],
            "blockEnd": sc["blockEnd"],
            "blockCount": len(sc["blocks"]),
            "wordCount": sc["wordCount"],
            "recommendedMinutes": minutes,
            "arc": arc_tuple[0],
            "speedDirective": arc_tuple[1],
            "toneDirective": arc_tuple[2],
            "actingHint": arc_tuple[3],
            "sfxCues": sfx_cues,
            "focusPrompt": prompt,
            "nlmCommandTemplate": nlm_cmd,
        })

    plan = {
        "version": 1,
        "generatedAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "bookId": book["id"],
        "chapterCode": chapter["code"],
        "chapterTitle": clean_dashes(chapter["title"]),
        "notebookId": notebook_id,
        "mode": mode,
        "showSpec": str(show_path.relative_to(ROOT)).replace("\\", "/"),
        "totalBlocks": len(blocks),
        "totalWords": sum(s["wordCount"] for s in out_scenes),
        "sceneCount": len(out_scenes),
        "scenes": out_scenes,
    }
    plan_path = script_dir / f"{chapter['code']}.json"
    plan_path.write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(
        f"[OK] Roteiro dirigido gerado: {plan_path.relative_to(ROOT)} | "
        f"{len(out_scenes)} cenas | {plan['totalWords']} palavras | modo={mode}"
    )
    return 0


def cmd_stitch(args: argparse.Namespace) -> int:
    ffmpeg = find_bin("ffmpeg")
    inputs = [pathlib.Path(p) for p in args.inputs]
    for p in inputs:
        if not p.exists():
            raise FileNotFoundError(f"Arquivo de cena nao encontrado: {p}")
    output = pathlib.Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    gap = max(0.0, float(args.gap))

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp = pathlib.Path(tmpdir)
        cmd: list[str] = [ffmpeg, "-y", "-hide_banner"]
        for p in inputs:
            cmd += ["-i", str(p)]

        if len(inputs) == 1:
            fc = "[0:a]aresample=44100,aformat=channel_layouts=mono[out]"
        else:
            parts = []
            concat_refs = []
            for idx in range(len(inputs)):
                parts.append(
                    f"[{idx}:a]aresample=44100,aformat=channel_layouts=mono,"
                    f"afade=t=in:st=0:d=0.04[a{idx}]"
                )
                concat_refs.append(f"[a{idx}]")
                if idx < len(inputs) - 1 and gap > 0:
                    parts.append(
                        f"anoisesrc=c=pink:r=44100:d={gap:.3f}:a=0.5,"
                        "highpass=f=90,lowpass=f=2200,volume=-47dB,"
                        f"aformat=channel_layouts=mono[g{idx}]"
                    )
                    concat_refs.append(f"[g{idx}]")
            n_seg = len(concat_refs)
            parts.append("".join(concat_refs) + f"concat=n={n_seg}:v=0:a=1[out]")
            fc = ";".join(parts)

        stitched_wav = tmp / "stitched.wav"
        cmd += ["-filter_complex", fc, "-map", "[out]", "-c:a", "pcm_f32le", "-ar", "44100", str(stitched_wav)]
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if proc.returncode != 0:
            raise RuntimeError(f"Falha ao concatenar cenas: {proc.stderr[-800:]}")

        if args.master:
            master_script = pathlib.Path(__file__).resolve().parent / "masterizar_audio.py"
            m_cmd = [
                sys.executable, str(master_script), str(stitched_wav),
                "--output", str(output), "--preset", args.preset,
            ]
            if args.tempo is not None:
                m_cmd += ["--tempo", str(args.tempo)]
            rc = subprocess.run(m_cmd).returncode
            if rc != 0:
                raise RuntimeError("Falha na masterizacao pos-stitch.")
        else:
            enc = subprocess.run(
                [ffmpeg, "-y", "-hide_banner", "-i", str(stitched_wav), "-c:a", "aac", "-b:a", "56k", "-ar", "44100", "-movflags", "+faststart", str(output)],
                capture_output=True, text=True, encoding="utf-8", errors="replace",
            )
            if enc.returncode != 0:
                raise RuntimeError(f"Falha ao codificar stitch: {enc.stderr[-600:]}")

    print(f"[OK] {len(inputs)} cenas unidas em {output}")
    return 0


def cmd_plan_summary(args: argparse.Namespace) -> int:
    plan_path = ROOT / "chapters" / args.book / "audio-script" / f"{args.chapter}.json"
    if not plan_path.exists():
        raise FileNotFoundError(f"Plano nao encontrado: {plan_path}")
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    print(f"Plano: {plan['bookId']} / {plan['chapterCode']} ({plan['chapterTitle']})")
    print(f"Modo: {plan['mode']} | Cenas: {plan['sceneCount']} | Palavras: {plan['totalWords']} | Show: {plan['showSpec']}")
    for sc in plan["scenes"]:
        print(
            f"  Cena {sc['sceneNumber']:02d}: blocos {sc['blockStart']}-{sc['blockEnd']} "
            f"({sc['wordCount']}w, {sc['recommendedMinutes']} min) | arco={sc['arc']} | {sc['file']}"
        )
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Diretor de audio pre-geracao para NotebookLM Immersive Audio.")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_show = sub.add_parser("show-init", help="Cria ou refina chapters/<bookId>/show.json.")
    p_show.add_argument("--book", required=True)
    p_show.add_argument("--mode", choices=["auto", "ficcao", "nao-ficcao-fiel", "podcast-comentado"], default="auto")
    p_show.add_argument("--overwrite", action="store_true")

    p_prep = sub.add_parser("prepare", help="Divide capitulo em cenas dirigidas com tags e prompts.")
    p_prep.add_argument("--book", required=True)
    p_prep.add_argument("--chapter", required=True)
    p_prep.add_argument("--mode", choices=["auto", "ficcao", "nao-ficcao-fiel", "podcast-comentado"], default="auto")
    p_prep.add_argument("--target-words", type=int, default=750)

    p_stitch = sub.add_parser("stitch", help="Concatena cenas baixadas do NotebookLM com pausas suaves.")
    p_stitch.add_argument("--inputs", nargs="+", required=True)
    p_stitch.add_argument("--output", required=True)
    p_stitch.add_argument("--gap", type=float, default=0.65)
    p_stitch.add_argument("--master", action="store_true")
    p_stitch.add_argument("--preset", choices=["estudo", "drama", "claro"], default="estudo")
    p_stitch.add_argument("--tempo", type=float, default=None)

    p_sum = sub.add_parser("plan-summary", help="Exibe resumo das cenas de um capitulo.")
    p_sum.add_argument("--book", required=True)
    p_sum.add_argument("--chapter", required=True)

    args = ap.parse_args()
    if args.cmd == "show-init":
        return cmd_show_init(args)
    if args.cmd == "prepare":
        return cmd_prepare(args)
    if args.cmd == "stitch":
        return cmd_stitch(args)
    if args.cmd == "plan-summary":
        return cmd_plan_summary(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
