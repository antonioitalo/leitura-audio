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

## 4. Protocolo Automatico de Audio (Leitura Audio Studio)
Sempre que o usuario pedir para gerar, refazer, masterizar ou sincronizar o audio de qualquer capitulo (ex.: "gera o audio do cap 4 de Ivan Ilitch"), **nao pergunte o passo a passo**: ative automaticamente a skill `.agents/skills/leitura-audio-studio/SKILL.md` e execute as 6 etapas completas (zero APIs pagas):

1. **Sync e pre-requisitos**: rodar `git pull origin main` e confirmar `ffmpeg`, `ffprobe`, pacotes de `scripts/requirements-audio.txt` (`numpy`, `scipy`, `faster-whisper`) e autenticacao no NotebookLM (`nlm login --check` ou MCP do NotebookLM).
2. **Direcao pre-geracao e cenas**: garantir `chapters/<bookId>/show.json` travado (`audio_diretor.py show-init --book <bookId>`) e dividir o capitulo em cenas focadas de 550 a 950 palavras com tags de atuacao e prompts de 6 camadas (`audio_diretor.py prepare --book <bookId> --chapter <code>`).
3. **Geracao isolada por cena no NotebookLM**:
   - Subir cada `cena-XX.md` isoladamente com `--wait`, gerar em `--format immersive`, `--minutes 5|10`, `--show-json @chapters/<bookId>/show.json` e `--source-ids <id_da_cena>`.
   - Preferir `gerar_capitulo.py --book <bookId> --chapter <code> --strategy auto --force --no-push` quando o CLI `nlm` estiver disponivel, ou executar a sequencia equivalente pelas ferramentas MCP do NotebookLM (`source_add` -> `studio_create` -> `studio_status` -> `download_artifact`).
4. **Auditoria automatica por cena**: rodar `auditar_audio.py` em cada cena baixada. Se o veredito for `REGENERAR_CENA`, regenerar apenas aquela cena (ate 1 retry extra).
5. **Juncao e masterizacao de estudio**: unir cenas com `audio_diretor.py stitch --inputs ... --output audio/<bookId>/<code>.m4a --gap 0.65 --master --preset drama|estudo`. Nunca publique audio em `20 kbps` sem masterizacao. Metas obrigatorias: `integrated_lufs` entre `-16.8` e `-15.2 LUFS`, `true_peak_dbfs <= -1.2 dBFS` (zero clipping), `AAC 56 kbps / 44.1 kHz +faststart`.
6. **Alinhamento local texto-audio e publicacao**:
   - Rodar `alinhar_audio_texto.py --book <bookId> --chapter <code> --model base --update-library` para gerar `chapters/<bookId>/sync/<code>.json` e atualizar `syncUrl` e `duration` em `data/library.json`.
   - Conferir `npm test` e testes Python (`unittest tests/test_audio_pipeline.py`), checar zero travessoes/emojis nos arquivos novos ou alterados, fazer `git commit` e `git push origin main`.
   - Reportar ao usuario tabela final com score da auditoria, LUFS, true peak, silencio %, cobertura de blocos (`anchoredBlocks/totalBlocks`), confianca do alinhamento e commit enviado.

## 5. Catalogo e Presets Atuais
- `cisne-negro` (A Logica do Cisne Negro): `notebookId: 01c164a3-6461-4f1c-b59d-31720cdc3be1`, modo `nao-ficcao-fiel`, preset `estudo`. `cap-01` masterizado e alinhado; `cap-08` em diante pendentes de audio novo.
- `ivan-ilitch` (A Morte de Ivan Ilitch): `notebookId: 6d20775c-30a4-4c3e-9dbc-bd8d4e8d6c06`, modo `ficcao`, preset `drama`. `cap-01` masterizado e alinhado; `cap-04` a `cap-12` pendentes de audio novo.

Nota importante sobre `sync`: capitulos gerados antes da pipeline em cenas (como o antigo `cisne-negro/cap-01`) podem ter alto percentual de comentario livre e baixa cobertura textual. Novos capitulos sempre seguem o modo em cenas isoladas de `audio_diretor.py`.

## 6. Referencias Complementares
- Skill de audio: `.agents/skills/leitura-audio-studio/SKILL.md`
- Referencias de direcao e DSP: `.agents/skills/leitura-audio-studio/references/`
- Guia para adicionar livros novos: `docs/ADD-BOOK.md`
- Agente 24/7 na VM Linux (`assistente-cloud`): `docs/AGENTE-SERVIDOR.md`
- Prompts prontos para uso no PC Windows: `docs/PROMPT-PC-LOCAL.md`
- Skill editorial global (quando disponivel no PC): `C:\Users\Antonio\.gemini\config\skills\leitura-editorial\SKILL.md`
