---
description: Regras permanentes, arquitetura e protocolo automatico de audio do projeto Leitura
---

# Leitura: Instrucoes Permanentes do Projeto (AGENTS.md)

Este arquivo e carregado automaticamente pelo Antigravity em qualquer maquina (PC Windows, VM `assistente-cloud` ou nuvem) ao abrir este repositorio. Mantem o system prompt sincronizado via Git.

## 1. Identidade e Ecossistema
- Projeto: **Leitura**, ecossistema pessoal de leitura imersiva, audiobooks e revisao espacada (FSRS) para qualquer genero de livro (filosofia, nao-ficcao, ficcao, historia, autoajuda e tecnicos).
- Repositorio: `https://github.com/antonioitalo/leitura-audio` (branch `main`).
- GitHub Pages: `https://antonioitalo.github.io/leitura-audio/`
- Sincronizacao em nuvem: Gist privado `517544045209b1e8f85026e9d1723665`, arquivo `leitura-progress.json`.
- Plataformas alvo:
  - Celular principal: Samsung Galaxy S20 FE (`412x915` e `384x854`, 20:9 AMOLED), via Capacitor APK (`.github/workflows/build-apk.yml`) + PWA.
  - Desktop: Windows 11, via Tauri v2 NSIS (`.github/workflows/build-windows.yml`).

## 2. Ambiente e Sincronizacao (Windows vs Linux)
- **Sempre comece qualquer tarefa com `git pull origin main`** para trabalhar sobre a versao mais recente (inclusive este arquivo, skills e scripts).
- **Windows (`C:\Users\Antonio\Projects\leitura-audio`, PowerShell 5.1)**:
  - Use sempre `python` (nunca `python3`).
  - Nao use `&&` nem `||` no PowerShell 5.1 (execute comandos separados ou use `;`).
  - `nlm` CLI: `C:\Users\Antonio\.local\bin\nlm.exe` (ou `nlm` no PATH, ou servidor MCP do NotebookLM quando conectado).
- **Linux (`~/leitura-audio`, `assistente-cloud` ou VM na nuvem)**:
  - Use `python3`.

## 3. Regras Permanentes de Produto e Estilo
- **Zero travessao longo ou medio** em qualquer texto criado por voce (respostas, UI, cards, anotacoes, scripts, commits, docs). Preserve pontuacao original apenas em citacoes literais dos livros.
- **Zero emojis** em qualquer lugar (UI, titulos, cards, commits, docs). Use apenas icones SVG outline uniformes (Lucide).
- **Microcopy minimalista**: rotulos curtos e literais (1 a 2 palavras), sem subtitulos explicativos ou frases motivacionais.
- **Sistema de Conceitos (estilo LingQ)**: categorias `vocabulario`, `conceito`, `historico`, `referencia`, `pessoa` e `lugar` (com `geo: { lat, lon, zoom, region }`). Duas camadas: `general` em `data/concepts.json` e `bookContext` em `annotations`. Proibido spoiler em ficcao. Todo `anchor` e `quote` deve ser substring literal exata de `blocks[blockIndex].text`.
- **Fila de revisao 100% explicita**: apenas itens salvos expressamente (`isCard: true`) entram na fila. Proibido Verdadeiro/Falso e proibido estilo RemNote de concursos. Cada item salvo recebe 3 drills variados (`cloze`, `scenario`, `image-identify`, `map-tap`, `map-identify`, `person-portrait`, `person-deed`, `person-who`, `chart-identify`, `timeline`, `object`, `book`, `place`).
- **Qualidade visual**: priorize fotos reais da Wikimedia (`scripts/baixar_visual_wikipedia.py`) e mapas reais Esri (`scripts/gerar_mapa_regiao.py`). Mapas mentais quadrados `1:1` AMOLED (1024x1024 `.webp`).
- **Tabelas**: sempre usar blocos estruturados `type: "table"`, nunca texto achatado com `|`.
- **Cache e validacao**: sempre incrementar `SHELL_CACHE` (`leitura-shell-vN`) em `sw.js` quando alterar JS/CSS e rodar `npm test` antes de dar `git push origin main`.

## 4. Protocolo Automatico de Audio (Cinema Sonoro v2 - Higgs TTS 3)
Sempre que o usuario pedir para gerar, refazer, masterizar ou sincronizar o audio de qualquer capitulo (ex.: "gera o audio do cap 5 de Ivan Ilitch"), **nao pergunte o passo a passo**: ative a skill `.agents/skills/leitura-audio-studio/SKILL.md` e execute as etapas open-source (zero APIs pagas obrigatorias):

1. **Sync e pre-requisitos**: rodar `git pull origin main` e confirmar `ffmpeg`, `ffprobe`, pacotes de `scripts/requirements-audio.txt` (`numpy`, `scipy`, `faster-whisper`) e backend Higgs TTS 3 (`HiggsTTS.cpp` + `higgs-v3-tts-q4_k.gguf` no PC Windows GPU Vulkan/CUDA ou `HIGGS_API_URL` SGLang-Omni/vLLM-Omni; consulte `docs/CINEMA-SONORO.md`).
2. **Banco de vozes (`preparar_voz_ref.py`)**: preparar cada voz de referencia (5 a 20s, mono 24 kHz, -18 LUFS + transcricao literal automatica) fora do Git.
3. **Elenco e roteiro dirigido (`cinema_diretor.py`)**: garantir `chapters/<bookId>/cast.json` (`cast-init --book <bookId> --mode drama|estudo|noturno`) e gerar `chapters/<bookId>/audio-script/<code>.screenplay.json` com fidelidade literal por bloco e tags oficiais do Higgs TTS 3 (`<|emotion:...|>`, `<|style:...|>`, `<|prosody:...|>`, `<|sfx:...|>`, validando regra de onomatopeia sem espaco).
4. **Sintese retomavel por turno (`sintetizar_audiobook.py`)**: renderizar cada fala com cache por hash (`--backend auto|higgs-cpp|higgs-api|piper`), permitindo regenerar apenas 1 fala ou personagem sem refazer o capitulo.
5. **Mixagem, ambiente, sync 100% exato e masterizacao (`mixar_audiobook.py`)**: unir turnos com pausas dinamicas, aplicar ambiente/trilha com sidechain ducking automatico e foley cues, gerar `chapters/<bookId>/sync/<code>.json` com cobertura `100%` e confianca `1.0` por construcao, masterizar em `-16 LUFS` / `true_peak <= -1.2 dBFS` / `AAC 56 kbps 44.1 kHz +faststart`, atualizar `data/library.json` (`--update-library`) e auditar com `auditar_audio.py`.
6. **Validacao e publicacao**: rodar `npm test` e `unittest tests/test_audio_pipeline.py`, checar zero travessoes/emojis nos arquivos novos ou alterados, fazer `git commit` e `git push origin main`. Incluir credito Boson AI Higgs Audio conforme licenca Creator Use.

Fluxo legado opcional (NotebookLM): mantido via `audio_diretor.py`, `gerar_capitulo.py` e `alinhar_audio_texto.py`.

## 5. Catalogo e Presets Atuais
- `cisne-negro` (A Logica do Cisne Negro): `notebookId: 01c164a3-6461-4f1c-b59d-31720cdc3be1`, modo `nao-ficcao-fiel`, preset `estudo`. `cap-01` masterizado e alinhado; `cap-08` em diante pendentes de audio novo.
- `ivan-ilitch` (A Morte de Ivan Ilitch): `notebookId: 6d20775c-30a4-4c3e-9dbc-bd8d4e8d6c06`, modo `ficcao`, preset `drama`. `cap-01` a `cap-04` com audio; `cap-05` a `cap-12` pendentes.
- `losing-a-million` (What I Learned Losing a Million Dollars): livro em ingles (`en`, 17 caps), glossario offline e leitura em voz alta neural local instantanea.

## 6. Referencias Complementares
- Guia Cinema Sonoro v2 (Higgs TTS 3): `docs/CINEMA-SONORO.md`
- Skill de audio: `.agents/skills/leitura-audio-studio/SKILL.md`
- Referencias de direcao e DSP: `.agents/skills/leitura-audio-studio/references/`
- Guia para adicionar livros novos: `docs/ADD-BOOK.md`
- Agente 24/7 na VM Linux (`assistente-cloud`): `docs/AGENTE-SERVIDOR.md`
- Prompts prontos para uso no PC Windows: `docs/PROMPT-PC-LOCAL.md`
- Skill editorial global (quando disponivel no PC): `C:\Users\Antonio\.gemini\config\skills\leitura-editorial\SKILL.md`
