"""Cadastra um novo livro no catálogo multi-livros a partir de um caderno do NotebookLM.

Uso:
  python scripts/adicionar_livro.py --notebook-id <UUID> --id platao --title "A República" --author "Platão" --genres "Filosofia,Política"
"""

from __future__ import annotations

import argparse
import html
import json
import pathlib
import sys

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

from gerar_capitulo import NLM_BIN, ROOT, extract_json_object, load_library, run_cmd, save_library


def generate_cover_svg(book_id: str, title: str, author: str, subtitle: str = "") -> pathlib.Path:
    out_path = ROOT / "assets" / "covers" / f"{book_id}.svg"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    words = title.split()
    line1 = " ".join(words[:3])
    line2 = " ".join(words[3:6])
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600" role="img" aria-label="{html.escape(title)}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#143329"/>
      <stop offset="100%" stop-color="#0f2820"/>
    </linearGradient>
  </defs>
  <rect width="600" height="600" fill="url(#bg)"/>
  <rect x="36" y="36" width="528" height="528" rx="12" fill="none" stroke="#dce8bd" stroke-opacity="0.2" stroke-width="1.5"/>
  <text x="68" y="114" fill="#dce8bd" fill-opacity="0.72" font-family="Georgia, 'Times New Roman', serif" font-size="18" letter-spacing="3">{html.escape(author.upper())}</text>
  <text x="68" y="190" fill="#f7f6f2" font-family="Georgia, 'Times New Roman', serif" font-size="48" font-weight="700">{html.escape(line1)}</text>
  <text x="68" y="248" fill="#dce8bd" font-family="Georgia, 'Times New Roman', serif" font-size="48" font-weight="700">{html.escape(line2)}</text>
  <text x="68" y="514" fill="#f7f6f2" fill-opacity="0.62" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" font-size="17">{html.escape(subtitle)}</text>
</svg>
"""
    out_path.write_text(svg, encoding="utf-8")
    return out_path


def main() -> int:
    parser = argparse.ArgumentParser(description="Adiciona um livro do NotebookLM ao catálogo.")
    parser.add_argument("--notebook-id", required=True)
    parser.add_argument("--id", required=True, help="Slug curto sem espaços (ex: platao-republica)")
    parser.add_argument("--title", required=True)
    parser.add_argument("--author", required=True)
    parser.add_argument("--subtitle", default="")
    parser.add_argument("--year", type=int, default=None)
    parser.add_argument("--genres", default="", help="Separados por vírgula")
    args = parser.parse_args()

    library = load_library()
    if any(b["id"] == args.id for b in library.get("books", [])):
        raise ValueError(f"Livro com id '{args.id}' já existe no catálogo.")

    prompt = (
        f'Com base no livro "{args.title}" ({args.author}) presente nas fontes deste caderno, '
        'devolva APENAS JSON válido (sem markdown e sem travessão) com {"summary": "resumo de 1 frase", '
        '"chapters": [{"number": int, "code": "cap-01", "part": "Parte...", "title": "título em português"}]} '
        "seguindo rigorosamente a ordem do sumário original."
    )
    proc = run_cmd([str(NLM_BIN), "notebook", "query", args.notebook_id, prompt], timeout=240)
    if proc.returncode != 0:
        raise RuntimeError(f"Erro ao extrair sumário: {proc.stderr.strip()}")
    outer = extract_json_object(proc.stdout)
    parsed = extract_json_object(outer.get("answer", proc.stdout))

    chapters = []
    for ch in parsed.get("chapters", []):
        chapters.append(
            {
                "number": ch["number"],
                "code": ch["code"],
                "part": ch.get("part", ""),
                "title": ch["title"],
                "status": "pending",
            }
        )

    generate_cover_svg(args.id, args.title, args.author, args.subtitle)
    library["books"].append(
        {
            "id": args.id,
            "notebookId": args.notebook_id,
            "title": args.title,
            "subtitle": args.subtitle,
            "author": args.author,
            "year": args.year,
            "language": "pt-BR",
            "genres": [g.strip() for g in args.genres.split(",") if g.strip()],
            "summary": parsed.get("summary", ""),
            "cover": f"./assets/covers/{args.id}.svg",
            "accent": "#183f32",
            "remnotePath": f"Livros / {args.title}",
            "chapters": chapters,
        }
    )
    save_library(library)
    print(f"Livro '{args.title}' cadastrado com {len(chapters)} capítulos.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
