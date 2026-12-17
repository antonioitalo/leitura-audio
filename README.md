# Leitura

Biblioteca pessoal PWA de audiobooks comentados, leitor de texto e revisão espaçada (FSRS), otimizada para Android (Galaxy S20 FE) e sincronizada via GitHub Gist privado.

Interface baseada no [Folio](https://github.com/PeterEFrancis/audiobook-player) com repetição espaçada movida pelo [ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs).

## Recursos

* Estante multi-livros com sumário por capítulo (`data/library.json`).
* Player PWA com velocidade, timer de sono, marcadores, Media Session e download offline com suporte a byte-range no Service Worker.
* Leitor de texto integrado (`Literata`, temas Papel, Sépia e AMOLED `#000000`) com grifos inline e criação de cartões em 1 toque.
* Revisão espaçada (FSRS v5) com cartões estilo RemNote e trechos literais do livro ligados ao parágrafo exato no leitor.
* Sincronização de progresso, posição de leitura, grifos e revisão FSRS entre celular e PC via GitHub Gist privado (`leitura-progress.json`).
* Pipeline automatizado em Python (`scripts/gerar_capitulo.py` e `scripts/extrair_texto_livro.py`) integrado ao `nlm` CLI (`notebooklm-mcp-cli`).

## Automação local

* Gerar próximo capítulo pendente (respeitando buffer de 1 capítulo):
  ```powershell
  python scripts/gerar_capitulo.py
  ```
* Forçar geração de um capítulo específico:
  ```powershell
  python scripts/gerar_capitulo.py --book cisne-negro --chapter cap-02 --force
  ```
* Cadastrar um novo livro a partir de um caderno do NotebookLM:
  ```powershell
  python scripts/adicionar_livro.py --notebook-id <UUID> --id <slug> --title "Título" --author "Autor"
  ```
