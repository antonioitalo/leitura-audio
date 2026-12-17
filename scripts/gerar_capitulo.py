"""Pipeline automatizado de geração diária de audiobooks comentados e cartões de revisão.

Uso:
  python scripts/gerar_capitulo.py                       # Modo automação (buffer inteligente de 1 capítulo)
  python scripts/gerar_capitulo.py --force               # Gera o próximo capítulo pendente ignorando buffer
  python scripts/gerar_capitulo.py --book cisne-negro --chapter cap-02 --force
  python scripts/gerar_capitulo.py --dry-run             # Apenas mostra o que faria
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import pathlib
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

ROOT = pathlib.Path(__file__).resolve().parent.parent
LIBRARY_PATH = ROOT / "data" / "library.json"
LOG_PATH = ROOT / "logs" / "automacao.log"
NLM_BIN = pathlib.Path(r"C:\Users\Antonio\.local\bin\nlm.exe")
REMNOTE_MCP_URL = "http://127.0.0.1:7788/mcp"
REMNOTE_TOKEN = "rn_mcp_5i_YunA7K7bT5DgiLWvx0EJu5GgGokwPRAspCWC8510"


def log(msg: str) -> None:
    ts = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {msg}"
    print(line, flush=True)
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    with LOG_PATH.open("a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def clean_dashes(text: str) -> str:
    return re.sub(r"\s*[—–]\s*", ", ", str(text or "")).strip()


def run_cmd(args: list[str], cwd: pathlib.Path | None = None, timeout: int = 300) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["NOTEBOOKLM_HL"] = "pt-BR"
    return subprocess.run(
        args,
        cwd=str(cwd or ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=env,
    )


def load_library() -> dict:
    return json.loads(LIBRARY_PATH.read_text(encoding="utf-8"))


def save_library(data: dict) -> None:
    data["updatedAt"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    LIBRARY_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def fetch_gist_progress(gist_id: str, gist_file: str) -> dict:
    empty = {"books": {}, "positions": {}, "fsrs": {}, "highlights": {}}
    if not gist_id:
        return empty
    proc = run_cmd(["gh", "api", f"gists/{gist_id}"], timeout=30)
    if proc.returncode != 0:
        log(f"Aviso: não foi possível ler Gist {gist_id}: {proc.stderr.strip()}")
        return empty
    gist = json.loads(proc.stdout)
    files = gist.get("files") or {}
    file_obj = files.get(gist_file) or next(iter(files.values()), None)
    if not file_obj or not file_obj.get("content"):
        return empty
    try:
        return json.loads(file_obj["content"].lstrip("\ufeff"))
    except json.JSONDecodeError:
        return empty


def verify_nlm_auth() -> bool:
    proc = run_cmd([str(NLM_BIN), "login", "--check"], timeout=30)
    if proc.returncode == 0:
        return True
    log("ERRO: autenticação do NotebookLM expirada. Execute 'nlm login' no terminal.")
    return False


def build_audio_prompt(book: dict, chapter: dict, prev_concepts: list[str]) -> str:
    ch_label = (
        f"Prólogo: {chapter['title']}"
        if chapter["code"] == "prologo"
        else f"Epílogo: {chapter['title']}"
        if chapter["code"] == "epilogo"
        else f"Capítulo {chapter['number']}: {chapter['title']}"
    )
    interleaving_block = ""
    if prev_concepts:
        joined = ", ".join(prev_concepts[-10:])
        interleaving_block = (
            f"  4. Interleaving obrigatório: conecte explicitamente os argumentos deste capítulo com pelo menos "
            f"1 ou 2 conceitos já estudados nos capítulos anteriores ({joined}), reforçando a retenção cumulativa.\n"
        )

    return (
        f'OBJETIVO: Transformar APENAS o [{ch_label}] do livro "{book["title"]}" ({book["author"]}) '
        "em um episódio imersivo e aprofundado de cerca de 40 minutos. Não resuma o livro inteiro e não antecipe conceitos de capítulos futuros.\n\n"
        "PARTICIPANTES E DINÂMICA:\n"
        "- Voz 1 (Expositor Fiel): Tom sério, pausado e claro. Percorre rigorosamente na ordem do capítulo todos os argumentos centrais, "
        "anedotas, personagens e passagens marcantes do texto original. Use leitura literal apenas em frases curtas marcantes e nunca afirme "
        "estar lendo literalmente um trecho longo quando estiver expondo ou parafraseando.\n"
        "- Voz 2 (Comentador Analítico): Tom direto, técnico e objetivo, sem exageros ou dramatizações. Entra após cada bloco central para:\n"
        "  1. Destrinchar o mecanismo lógico ou conceitual com rigor;\n"
        "  2. Trazer um exemplo real, histórico ou contemporâneo concreto;\n"
        "  3. Conectar o ponto com outras fontes presentes neste caderno (outros livros, artigos técnicos e resenhas);\n"
        f"{interleaving_block}\n"
        "ESTRUTURA:\n"
        "1. Abertura com pré-ativação (2 min): contextualize o título e a tese central do capítulo e lance 2 perguntas provocadoras para o ouvinte tentar responder mentalmente ao longo do episódio.\n"
        "2. Ciclo de exposição e análise (30 min): alterne continuamente entre Voz 1 e Voz 2 cobrindo todas as seções do capítulo.\n"
        "3. Contraponto crítico (4 min): aponte onde o autor exagera, quais objeções sérias existem de outros pensadores e uma conexão interdisciplinar surpreendente.\n"
        "4. Fechamento (4 min): responda de forma direta às 2 perguntas da abertura e sintetize os 3 pontos essenciais que o ouvinte precisa reter antes de avançar.\n\n"
        "ATMOSFERA: Trilha instrumental minimalista e discreta ao fundo, com pausas sutis entre os blocos para facilitar a retenção."
    )


def extract_json_object(raw: str) -> dict:
    text = raw.strip()
    fence = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.DOTALL)
    if fence:
        text = fence.group(1)
    else:
        start = text.find("{")
        end = text.rfind("}")
        if start >= 0 and end > start:
            text = text[start : end + 1]
    return json.loads(text)


def load_chapter_text(book: dict, chapter: dict) -> dict | None:
    rel = chapter.get("textUrl", "")
    if not rel:
        return None
    path = ROOT / rel.lstrip("./")
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def find_block_for_quote(text_data: dict | None, quote: str) -> tuple[int | None, str]:
    if not text_data or not quote:
        return None, ""
    blocks = text_data.get("blocks") or []
    q_norm = re.sub(r"\s+", " ", quote).strip().lower()
    if len(q_norm) < 12:
        return None, ""
    probe = q_norm[:48]
    current_section = ""
    for idx, b in enumerate(blocks):
        if b.get("type") == "heading":
            current_section = b.get("text", "")
            continue
        b_norm = re.sub(r"\s+", " ", b.get("text", "")).strip().lower()
        if q_norm in b_norm or probe in b_norm:
            return idx, current_section
    return None, ""


def generate_chapter_cards(notebook_id: str, book: dict, chapter: dict, text_data: dict | None) -> dict:
    prompt = (
        f'Com base exclusivamente no Capítulo {chapter["number"]} ("{chapter["title"]}") do livro "{book["title"]}" ({book["author"]}), '
        "devolva APENAS um objeto JSON válido (sem markdown, sem travessão e sem parênteses nas perguntas/respostas) com as chaves:\n"
        '- "coreConcepts": lista com 5 conceitos-chave curtos do capítulo.\n'
        '- "cards": lista com 12 cartões misturando dois tipos:\n'
        '  1) 7 cartões {"type": "remnote", "section": "...", "front": "...", "back": "...", "detail": "..."} '
        "seguindo o método RemNote: 1 único conceito por cartão, pergunta clara em 1 segundo, resposta curta e direta, sem parênteses nem travessão.\n"
        '  2) 5 cartões {"type": "passage", "section": "...", "quote": "...", "context": "..."} '
        "com trechos literais marcantes do capítulo (1 a 3 frases curtas exatas do texto) e um contexto breve de 1 frase."
    )
    proc = run_cmd([str(NLM_BIN), "notebook", "query", notebook_id, prompt], timeout=240)
    if proc.returncode != 0:
        raise RuntimeError(f"Falha ao gerar cartões: {proc.stderr.strip()}")
    outer = extract_json_object(proc.stdout)
    answer_text = outer.get("answer", proc.stdout)
    parsed = extract_json_object(answer_text)

    cards_out = []
    for i, raw_card in enumerate(parsed.get("cards", []), start=1):
        ctype = raw_card.get("type", "remnote")
        cid = f"{book['id']}:{chapter['code']}:{i:02d}"
        section = clean_dashes(raw_card.get("section", ""))
        if ctype == "passage" and raw_card.get("quote"):
            quote = clean_dashes(raw_card["quote"])
            b_idx, found_section = find_block_for_quote(text_data, quote)
            cards_out.append({
                "id": cid,
                "type": "passage",
                "section": section or found_section,
                "blockIndex": b_idx,
                "quote": quote,
                "context": clean_dashes(raw_card.get("context", "")),
            })
        elif raw_card.get("front") and raw_card.get("back"):
            cards_out.append({
                "id": cid,
                "type": "remnote",
                "section": section,
                "blockIndex": None,
                "front": clean_dashes(raw_card["front"]),
                "back": clean_dashes(raw_card["back"]),
                "detail": clean_dashes(raw_card.get("detail", "")),
            })

    return {
        "bookId": book["id"],
        "chapterCode": chapter["code"],
        "number": chapter["number"],
        "title": chapter["title"],
        "generatedAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "coreConcepts": [clean_dashes(c) for c in parsed.get("coreConcepts", [])],
        "cards": cards_out,
    }


def poll_artifact(notebook_id: str, artifact_id: str, timeout_sec: int = 1800, interval_sec: int = 30) -> dict:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        proc = run_cmd(
            [str(NLM_BIN), "studio", "status", notebook_id, "--artifact-id", artifact_id, "--full", "--json"],
            timeout=60,
        )
        if proc.returncode == 0:
            try:
                data = json.loads(proc.stdout)
                items = data if isinstance(data, list) else data.get("artifacts", [data])
                item = items[0] if items else None
                if item:
                    status = item.get("status")
                    if status == "completed":
                        return item
                    if status in ("failed", "error"):
                        raise RuntimeError(f"Artefato {artifact_id} falhou: {item.get('error_reason')}")
                    log(f"Aguardando artefato {artifact_id} (status: {status})...")
            except json.JSONDecodeError:
                pass
        time.sleep(interval_sec)
    raise TimeoutError(f"Timeout aguardando artefato {artifact_id}")


def save_remnote_export(book: dict, chapter: dict, cards_payload: dict) -> pathlib.Path:
    out_dir = ROOT / "remnote" / book["id"]
    out_dir.mkdir(parents=True, exist_ok=True)
    out_file = out_dir / f"{chapter['code']}.md"
    lines = [
        f"- {book['title']} :: Cap {chapter['number']:02d} {chapter['title']}",
    ]
    for card in cards_payload.get("cards", []):
        if card.get("type") == "remnote":
            lines.append(f"  - {card['front']} >> {card['back']}")
            if card.get("detail"):
                lines.append(f"    - {card['detail']} #[[Extra Card Detail]]")
        elif card.get("type") == "passage":
            lines.append(f"  - Trecho literal de {book['title']}: {card['quote']} >> {card.get('context') or card.get('section') or 'Passagem do capítulo'}")
    out_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

    try:
        req = urllib.request.Request(
            REMNOTE_MCP_URL,
            method="GET",
            headers={"Authorization": f"Bearer {REMNOTE_TOKEN}"},
        )
        with urllib.request.urlopen(req, timeout=2):
            log("RemNote MCP detectado localmente (arquivo pronto em remnote/).")
    except (urllib.error.URLError, TimeoutError, OSError):
        pass
    return out_file


def select_target(library: dict, gist_state: dict, book_id: str | None, chapter_code: str | None, force: bool):
    books = library.get("books", [])
    if book_id:
        books = [b for b in books if b["id"] == book_id]
    if not books:
        raise ValueError("Nenhum livro encontrado no catálogo.")

    for book in books:
        completed = set(gist_state.get("books", {}).get(book["id"], {}).get("completedChapters", []))
        chapters = book.get("chapters", [])
        if chapter_code:
            ch = next((c for c in chapters if c["code"] == chapter_code), None)
            if not ch:
                raise ValueError(f"Capítulo '{chapter_code}' não encontrado em {book['id']}.")
            return book, ch

        ready_uncompleted = [c for c in chapters if c.get("status") == "ready" and c["code"] not in completed]
        if ready_uncompleted and not force:
            codes = ", ".join(c["code"] for c in ready_uncompleted)
            log(f"Buffer ativo em {book['title']}: capítulo(s) aguardando conclusão ({codes}). Nada a gerar hoje.")
            return None, None

        next_pending = next((c for c in chapters if c.get("status") == "pending"), None)
        if next_pending:
            return book, next_pending

    log("Todos os capítulos cadastrados já foram gerados.")
    return None, None


def git_publish(book: dict, chapter: dict) -> None:
    msg = f"feat({book['id']}): adiciona {chapter['code']} ({chapter['title']})"
    for cmd in (["git", "add", "-A"], ["git", "commit", "-m", msg], ["git", "push", "origin", "main"]):
        proc = run_cmd(cmd, timeout=180)
        if proc.returncode != 0:
            raise RuntimeError(f"Erro em {' '.join(cmd)}: {proc.stderr.strip() or proc.stdout.strip()}")
    log("Publicado no GitHub Pages com sucesso.")


def main() -> int:
    parser = argparse.ArgumentParser(description="Gerador diário de capítulos em audiobook comentado e cartões FSRS.")
    parser.add_argument("--book", help="Slug do livro em data/library.json")
    parser.add_argument("--chapter", help="Código específico do capítulo (ex: cap-02)")
    parser.add_argument("--force", action="store_true", help="Ignora a trava de buffer de 1 capítulo")
    parser.add_argument("--regen-cards", action="store_true", help="Sobrescreve arquivo de cartões existente")
    parser.add_argument("--dry-run", action="store_true", help="Simula a seleção sem gerar artefatos")
    parser.add_argument("--no-push", action="store_true", help="Não faz commit/push automático")
    args = parser.parse_args()

    library = load_library()
    gist_state = fetch_gist_progress(library.get("gistId", ""), library.get("gistFile", "leitura-progress.json"))
    book, chapter = select_target(library, gist_state, args.book, args.chapter, args.force)
    if not book or not chapter:
        return 0

    log(f"Capítulo selecionado: {book['title']} -> {chapter['code']} ({chapter['title']})")
    if args.dry_run:
        log("Dry-run encerrado sem alterações.")
        return 0

    if not verify_nlm_auth():
        return 2

    notebook_id = book["notebookId"]
    prev_concepts: list[str] = []
    for ch in book.get("chapters", []):
        if ch["number"] < chapter["number"] and ch.get("coreConcepts"):
            prev_concepts.extend(ch["coreConcepts"])

    # 1. Dispara Audiobook Imersivo (40 min)
    audio_prompt = build_audio_prompt(book, chapter, prev_concepts)
    log("Disparando geração de Audiobook Imersivo (40 min) no NotebookLM...")
    audio_proc = run_cmd(
        [
            str(NLM_BIN), "audio", "create", notebook_id,
            "--format", "immersive",
            "--minutes", "40",
            "--language", book.get("language", "pt-BR"),
            "--focus", audio_prompt,
            "--confirm", "--json",
        ],
        timeout=120,
    )
    if audio_proc.returncode != 0:
        raise RuntimeError(f"Falha ao iniciar áudio: {audio_proc.stderr.strip() or audio_proc.stdout.strip()}")
    audio_id = extract_json_object(audio_proc.stdout)["artifact_id"]
    log(f"Áudio enfileirado: {audio_id}")

    # 2. Gera ou preserva cartões de revisão (RemNote + trechos literais)
    cards_dir = ROOT / "chapters" / book["id"] / "cards"
    cards_dir.mkdir(parents=True, exist_ok=True)
    cards_file = cards_dir / f"{chapter['code']}.json"
    if cards_file.exists() and not args.regen_cards:
        log(f"Cartões existentes preservados: {cards_file.name}")
        cards_payload = json.loads(cards_file.read_text(encoding="utf-8"))
    else:
        log("Gerando cartões estilo RemNote e trechos literais...")
        text_data = load_chapter_text(book, chapter)
        cards_payload = generate_chapter_cards(notebook_id, book, chapter, text_data)
        cards_file.write_text(json.dumps(cards_payload, ensure_ascii=False, indent=2), encoding="utf-8")
        save_remnote_export(book, chapter, cards_payload)

    # 3. Aguarda conclusão do Áudio
    audio_meta = poll_artifact(notebook_id, audio_id, timeout_sec=1800, interval_sec=30)
    log(f"Áudio concluído ({audio_meta.get('duration_seconds')} s).")

    # 4. Renomeia no Estúdio do NotebookLM
    ch_tag = f"Cap {chapter['number']:02d}" if chapter["code"].startswith("cap-") else chapter["code"].capitalize()
    run_cmd([str(NLM_BIN), "studio", "rename", audio_id, f"{ch_tag} - {chapter['title']}"], timeout=30)

    # 5. Baixa áudio .m4a
    audio_dir = ROOT / "audio" / book["id"]
    audio_dir.mkdir(parents=True, exist_ok=True)
    audio_file = audio_dir / f"{chapter['code']}.m4a"
    dl_audio = run_cmd(
        [str(NLM_BIN), "download", "audio", notebook_id, "--id", audio_id, "--output", str(audio_file), "--no-progress"],
        timeout=300,
    )
    if dl_audio.returncode != 0:
        raise RuntimeError(f"Falha no download do áudio: {dl_audio.stderr.strip()}")

    # 6. Atualiza catálogo library.json
    duration_sec = int(audio_meta.get("duration_seconds") or 2400)
    chapter.update(
        {
            "status": "ready",
            "duration": duration_sec,
            "audioUrl": f"./audio/{book['id']}/{chapter['code']}.m4a",
            "cardsUrl": f"./chapters/{book['id']}/cards/{chapter['code']}.json",
            "audioArtifactId": audio_id,
            "coreConcepts": cards_payload.get("coreConcepts", []),
        }
    )
    chapter.pop("studyUrl", None)
    chapter.pop("quizArtifactId", None)
    save_library(library)
    log(f"Catálogo atualizado com {chapter['code']}.")

    if not args.no_push:
        git_publish(book, chapter)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        log(f"ERRO FATAL: {exc}")
        raise
