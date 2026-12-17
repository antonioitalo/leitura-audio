"""Enriquece automaticamente os grifos salvos no Gist privado usando o NotebookLM (`nlm`).

Fluxo:
  1. Le `leitura-progress.json` no Gist privado configurado em `data/library.json`.
  2. Procura grifos ativos sem explicacao (`ai == null`).
  3. Para palavras isoladas (1 a 2 palavras), pede definicao direta + nuance no contexto do paragrafo.
  4. Para frases ou trechos, pede explicacao profunda baseada em todas as fontes do caderno,
     conexoes com outros trechos/livros e um card sugerido no estilo RemNote.
  5. Salva o resultado em `highlights[id].ai` no Gist sem sobrescrever outros campos.

Uso:
  python scripts/enriquecer_grifos.py
  python scripts/enriquecer_grifos.py --dry-run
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

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

ROOT = pathlib.Path(__file__).resolve().parent.parent
LIBRARY_PATH = ROOT / "data" / "library.json"
NLM_BIN = pathlib.Path(r"C:\Users\Antonio\.local\bin\nlm.exe")


def clean_dashes(text: str) -> str:
    return re.sub(r"\s*[—–]\s*", ", ", str(text or "")).strip()


def run_cmd(args: list[str], timeout: int = 180) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["NOTEBOOKLM_HL"] = "pt-BR"
    return subprocess.run(
        args,
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=env,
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


def load_paragraph_context(book_id: str, chapter_code: str, block_index: int) -> str:
    path = ROOT / "chapters" / book_id / "text" / f"{chapter_code}.json"
    if not path.exists():
        return ""
    data = json.loads(path.read_text(encoding="utf-8"))
    blocks = data.get("blocks") or []
    if 0 <= block_index < len(blocks):
        return blocks[block_index].get("text", "")[:700]
    return ""


def query_notebook_for_highlight(notebook_id: str, hl: dict, para_context: str) -> dict:
    quote = hl.get("quote", "").strip()
    kind = hl.get("kind") or ("word" if len(quote.split()) <= 2 else "passage")
    book_title = hl.get("bookTitle") or hl.get("bookId") or ""

    if kind == "word":
        prompt = (
            f'O leitor grifou a expressão "{quote}" no livro "{book_title}" ({hl.get("chapterCode", "")}).\n'
            f'Parágrafo de contexto: "{para_context}"\n\n'
            "Devolva APENAS um objeto JSON válido (sem markdown, sem travessão e sem parênteses no card) com:\n"
            '- "explanation": definição clara de dicionário + como o autor usa essa palavra nesse parágrafo (máximo 55 palavras).\n'
            '- "connections": lista vazia [] ou 1 conexão curta com outro conceito do caderno.\n'
            '- "suggestedCard": {"front": "pergunta curta estilo RemNote", "back": "resposta direta e curta"}.'
        )
    else:
        prompt = (
            f'O leitor grifou o trecho "{quote}" no livro "{book_title}" ({hl.get("chapterCode", "")}).\n'
            f'Parágrafo de contexto: "{para_context}"\n\n'
            "Com base em todas as fontes deste caderno, devolva APENAS um objeto JSON válido (sem markdown, sem travessão e sem parênteses no card) com:\n"
            '- "explanation": explicação clara e profunda da ideia central desse trecho (máximo 100 palavras).\n'
            '- "connections": lista com 1 a 2 conexões curtas com outros trechos ou fontes do caderno.\n'
            '- "suggestedCard": {"front": "pergunta atômica estilo RemNote", "back": "resposta curta e precisa"}.'
        )

    proc = run_cmd([str(NLM_BIN), "notebook", "query", notebook_id, prompt], timeout=240)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or proc.stdout.strip())
    outer = extract_json_object(proc.stdout)
    parsed = extract_json_object(outer.get("answer", proc.stdout))

    sug = parsed.get("suggestedCard") or {}
    return {
        "explanation": clean_dashes(parsed.get("explanation", "")),
        "connections": [clean_dashes(c) for c in (parsed.get("connections") or []) if str(c).strip()],
        "suggestedCard": {
            "front": clean_dashes(sug.get("front", "")),
            "back": clean_dashes(sug.get("back", "")),
        } if sug.get("front") and sug.get("back") else None,
        "updatedAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Enriquece grifos pendentes no Gist via NotebookLM.")
    parser.add_argument("--dry-run", action="store_true", help="Mostra quais grifos seriam enriquecidos sem alterar o Gist")
    parser.add_argument("--limit", type=int, default=10, help="Máximo de grifos processados por execução")
    args = parser.parse_args()

    library = json.loads(LIBRARY_PATH.read_text(encoding="utf-8"))
    gist_id = library.get("gistId", "")
    gist_file = library.get("gistFile", "leitura-progress.json")
    if not gist_id:
        print("Nenhum gistId configurado em data/library.json.")
        return 1

    notebooks = {b["id"]: b.get("notebookId", "") for b in library.get("books", [])}

    proc = run_cmd(["gh", "api", f"gists/{gist_id}"], timeout=30)
    if proc.returncode != 0:
        raise RuntimeError(f"Erro ao ler Gist {gist_id}: {proc.stderr.strip()}")
    gist = json.loads(proc.stdout)
    file_obj = (gist.get("files") or {}).get(gist_file)
    if not file_obj or not file_obj.get("content"):
        print("Arquivo de progresso vazio no Gist.")
        return 0

    state = json.loads(file_obj["content"].lstrip("\ufeff"))
    highlights = state.get("highlights") or {}
    pending = [
        h for h in highlights.values()
        if isinstance(h, dict) and not h.get("deleted") and not h.get("ai") and notebooks.get(h.get("bookId", ""))
    ][: args.limit]

    if not pending:
        print("Nenhum grifo pendente de explicação.")
        return 0

    print(f"Encontrados {len(pending)} grifo(s) pendente(s):")
    for h in pending:
        print(f"  - [{h.get('kind', 'passage')}] {h['id']}: {h.get('quote', '')[:70]}")

    if args.dry_run:
        return 0

    enriched: dict[str, dict] = {}
    for h in pending:
        nb_id = notebooks[h["bookId"]]
        ctx = load_paragraph_context(h["bookId"], h.get("chapterCode", ""), int(h.get("blockIndex") or 0))
        print(f"Consultando NotebookLM para {h['id']}...")
        enriched[h["id"]] = query_notebook_for_highlight(nb_id, h, ctx)

    if enriched:
        # Re-fetch fresh Gist state right before PATCHing so PC/S20 FE progress made during NotebookLM queries is never overwritten
        fresh_proc = run_cmd(["gh", "api", f"gists/{gist_id}"], timeout=30)
        if fresh_proc.returncode == 0:
            fresh_gist = json.loads(fresh_proc.stdout)
            fresh_file = (fresh_gist.get("files") or {}).get(gist_file)
            if fresh_file and fresh_file.get("content"):
                state = json.loads(fresh_file["content"].lstrip("\ufeff"))
        fresh_hl = state.setdefault("highlights", {})
        applied = 0
        for hl_id, ai_payload in enriched.items():
            target = fresh_hl.get(hl_id)
            if isinstance(target, dict) and not target.get("deleted"):
                target["ai"] = ai_payload
                target["aiSeen"] = False
                applied += 1
        if applied > 0:
            state["updatedAt"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            payload = json.dumps({"files": {gist_file: {"content": json.dumps(state, ensure_ascii=False, indent=2)}}})
            patch = subprocess.run(
                ["gh", "api", "--method", "PATCH", f"gists/{gist_id}", "--input", "-"],
                input=payload,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=60,
            )
            if patch.returncode != 0:
                raise RuntimeError(f"Falha ao atualizar Gist: {patch.stderr.strip()}")
            print(f"Sucesso: {applied} grifo(s) enriquecido(s) e sincronizado(s) no Gist sem sobrescrever progresso recente.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
