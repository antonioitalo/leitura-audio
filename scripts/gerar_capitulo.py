"""Pipeline automatizado de geração diária de audiobooks comentados + estudo ativo.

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
    if not gist_id:
        return {"books": {}, "positions": {}, "quizScores": {}}
    proc = run_cmd(["gh", "api", f"gists/{gist_id}"], timeout=30)
    if proc.returncode != 0:
        log(f"Aviso: nao foi possivel ler Gist {gist_id}: {proc.stderr.strip()}")
        return {"books": {}, "positions": {}, "quizScores": {}}
    gist = json.loads(proc.stdout)
    files = gist.get("files") or {}
    file_obj = files.get(gist_file) or next(iter(files.values()), None)
    if not file_obj or not file_obj.get("content"):
        return {"books": {}, "positions": {}, "quizScores": {}}
    try:
        return json.loads(file_obj["content"])
    except json.JSONDecodeError:
        return {"books": {}, "positions": {}, "quizScores": {}}


def verify_nlm_auth() -> bool:
    proc = run_cmd([str(NLM_BIN), "login", "--check"], timeout=30)
    if proc.returncode == 0:
        return True
    log("ERRO: autenticacao do NotebookLM expirada. Execute 'nlm login' no terminal.")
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


def build_quiz_prompt(book: dict, chapter: dict) -> str:
    return (
        f'Apenas Capítulo {chapter["number"]} ({chapter["title"]}) do livro "{book["title"]}" ({book["author"]}). '
        "Crie questões difíceis focadas em aplicação prática, cenários reais contemporâneos e pegadinhas conceituais "
        "sobre os argumentos e conceitos deste capítulo. Evite perguntas de memorização rasa ou definições triviais."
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


def generate_study_metadata(notebook_id: str, book: dict, chapter: dict) -> dict:
    prompt = (
        f'Com base exclusivamente no Capítulo {chapter["number"]} ("{chapter["title"]}") do livro "{book["title"]}" nas fontes deste caderno, '
        "devolva APENAS um objeto JSON válido (sem markdown e sem travessão) com as chaves:\n"
        '- "preQuestions": lista com 2 perguntas provocadoras de pré-ativação para pensar antes de ouvir o capítulo.\n'
        '- "coreConcepts": lista com 5 conceitos-chave curtos do capítulo (para interleaving nos próximos capítulos).\n'
        '- "takeaways": lista com 3 sínteses objetivas essenciais do capítulo.\n'
        '- "counterpoint": parágrafo curto (3 a 4 frases) com contraponto crítico honesto às teses do capítulo.\n'
        '- "flashcards": lista com 6 cartões de alto nível focados em aplicação e cenários reais (não decoreba), cada um com {"front": "...", "back": "..."}.'
    )
    proc = run_cmd([str(NLM_BIN), "notebook", "query", notebook_id, prompt], timeout=240)
    if proc.returncode != 0:
        raise RuntimeError(f"Falha ao gerar metadados de estudo: {proc.stderr.strip()}")
    outer = extract_json_object(proc.stdout)
    answer_text = outer.get("answer", proc.stdout)
    return extract_json_object(answer_text)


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


def save_remnote_export(book: dict, chapter: dict, study: dict) -> pathlib.Path:
    out_dir = ROOT / "remnote" / book["id"]
    out_dir.mkdir(parents=True, exist_ok=True)
    out_file = out_dir / f"{chapter['code']}.md"
    lines = [
        f"# {book['title']}",
        f"  Cap {chapter['number']:02d}: {chapter['title']}",
    ]
    for card in study.get("flashcards", []):
        lines.append(f"    {card['front']} >> {card['back']}")
    out_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

    # Tentativa opcional de ping no RemNote MCP local (sem falhar se o app estiver fechado)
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

        # Regra do buffer inteligente: se existir algum capítulo 'ready' ainda não concluído, aguarda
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
    parser = argparse.ArgumentParser(description="Gerador diário de capítulos em audiobook comentado.")
    parser.add_argument("--book", help="Slug do livro em data/library.json")
    parser.add_argument("--chapter", help="Código específico do capítulo (ex: cap-02)")
    parser.add_argument("--force", action="store_true", help="Ignora a trava de buffer de 1 capítulo")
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

    # 2. Dispara Quiz difícil
    quiz_prompt = build_quiz_prompt(book, chapter)
    log("Disparando geração de Quiz difícil no NotebookLM...")
    quiz_proc = run_cmd(
        [
            str(NLM_BIN), "quiz", "create", notebook_id,
            "--count", "8",
            "--difficulty", "5",
            "--focus", quiz_prompt,
            "--confirm", "--json",
        ],
        timeout=120,
    )
    if quiz_proc.returncode != 0:
        raise RuntimeError(f"Falha ao iniciar quiz: {quiz_proc.stderr.strip() or quiz_proc.stdout.strip()}")
    quiz_id = extract_json_object(quiz_proc.stdout)["artifact_id"]
    log(f"Quiz enfileirado: {quiz_id}")

    # 3. Gera metadados científicos + flashcards RemNote enquanto o Estúdio renderiza
    log("Extraindo perguntas de pré-ativação, contraponto e cartões RemNote...")
    study_meta = generate_study_metadata(notebook_id, book, chapter)

    # 4. Aguarda conclusão do Quiz e do Áudio
    quiz_meta = poll_artifact(notebook_id, quiz_id, timeout_sec=600, interval_sec=15)
    log("Quiz concluído.")
    audio_meta = poll_artifact(notebook_id, audio_id, timeout_sec=1800, interval_sec=30)
    log(f"Áudio concluído ({audio_meta.get('duration_seconds')} s).")

    # 5. Renomeia no Estúdio do NotebookLM
    ch_tag = f"Cap {chapter['number']:02d}" if chapter["code"].startswith("cap-") else chapter["code"].capitalize()
    run_cmd([str(NLM_BIN), "studio", "rename", audio_id, f"{ch_tag} - {chapter['title']}"], timeout=30)
    run_cmd([str(NLM_BIN), "studio", "rename", quiz_id, f"Quiz {ch_tag} - {chapter['title']}"], timeout=30)

    # 6. Baixa áudio .m4a e Quiz JSON
    audio_dir = ROOT / "audio" / book["id"]
    chapters_dir = ROOT / "chapters" / book["id"]
    audio_dir.mkdir(parents=True, exist_ok=True)
    chapters_dir.mkdir(parents=True, exist_ok=True)

    audio_file = audio_dir / f"{chapter['code']}.m4a"
    dl_audio = run_cmd(
        [str(NLM_BIN), "download", "audio", notebook_id, "--id", audio_id, "--output", str(audio_file), "--no-progress"],
        timeout=300,
    )
    if dl_audio.returncode != 0:
        raise RuntimeError(f"Falha no download do áudio: {dl_audio.stderr.strip()}")

    quiz_tmp = chapters_dir / f"{chapter['code']}-quiz.tmp.json"
    dl_quiz = run_cmd(
        [str(NLM_BIN), "download", "quiz", notebook_id, "--id", quiz_id, "--format", "json", "--output", str(quiz_tmp)],
        timeout=120,
    )
    if dl_quiz.returncode != 0:
        raise RuntimeError(f"Falha no download do quiz: {dl_quiz.stderr.strip()}")
    quiz_data = json.loads(quiz_tmp.read_text(encoding="utf-8"))
    quiz_tmp.unlink(missing_ok=True)

    # 7. Salva estudo consolidado e exportação RemNote
    duration_sec = int(audio_meta.get("duration_seconds") or 2400)
    study_payload = {
        "bookId": book["id"],
        "chapterCode": chapter["code"],
        "number": chapter["number"],
        "title": chapter["title"],
        "part": chapter.get("part", ""),
        "duration": duration_sec,
        "generatedAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "preQuestions": study_meta.get("preQuestions", []),
        "coreConcepts": study_meta.get("coreConcepts", []),
        "takeaways": study_meta.get("takeaways", []),
        "counterpoint": study_meta.get("counterpoint", ""),
        "flashcards": study_meta.get("flashcards", []),
        "quiz": quiz_data,
    }
    study_file = chapters_dir / f"{chapter['code']}.json"
    study_file.write_text(json.dumps(study_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    save_remnote_export(book, chapter, study_payload)

    # 8. Atualiza catálogo library.json
    chapter.update(
        {
            "status": "ready",
            "duration": duration_sec,
            "audioUrl": f"./audio/{book['id']}/{chapter['code']}.m4a",
            "studyUrl": f"./chapters/{book['id']}/{chapter['code']}.json",
            "audioArtifactId": audio_id,
            "quizArtifactId": quiz_id,
            "coreConcepts": study_meta.get("coreConcepts", []),
        }
    )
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
