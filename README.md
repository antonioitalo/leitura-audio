# Leitura

Biblioteca pessoal PWA de audiobooks comentados com estudo ativo, gerada via NotebookLM e sincronizada via GitHub Gist privado.

Interface PWA baseada no [Folio](https://github.com/PeterEFrancis/audiobook-player), adaptada para catálogo multi-livros estático, estudo por capítulo (pré-ativação, quiz interativo e cartões RemNote) e automação diária.

## Recursos

* Estante multi-livros com sumário por capítulo (`data/library.json`).
* Player PWA com velocidade, timer de sono, marcadores, Media Session e download offline com suporte a byte-range no Service Worker.
* Estudo por capítulo: perguntas de pré-ativação, pontos essenciais, contraponto crítico, quiz interativo (escolha única, múltipla seleção, complete e resposta aberta) e cartões no formato RemNote.
* Sincronização de progresso entre celular e PC via GitHub Gist privado (`leitura-progress.json`).
* Pipeline automatizado em Python (`scripts/gerar_capitulo.py` e `scripts/adicionar_livro.py`) integrado ao `nlm` CLI (`notebooklm-mcp-cli`).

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
