# Guia Completo: Como Adicionar um Livro Novo e Operar o Ecossistema

Toda a arquitetura do app **Leitura** é genérica por `bookId`. Nenhum código do app depende de um livro específico.

## 1. Estrutura de arquivos por livro

```text
data/library.json                           Catálogo de livros e capítulos
data/concepts.json                          Conceitos globais e mapas (compartilhados entre todos os livros)
chapters/<bookId>/text/<code>.json          Texto estruturado do capítulo (blocks, spans, footnotes, tables)
chapters/<bookId>/annotations/<code>.json   Conceitos proativos sublinhados no texto
chapters/<bookId>/glossary.json             Glossário rápido offline do livro (lugares, pessoas, termos recorrentes)
chapters/<bookId>/cards/<code>.json         Passagens opcionais (não entram na fila automática)
chapters/<bookId>/show.json                 Especificação fixa de elenco e som (Immersive Audio, ideal para ficção)
assets/covers/<bookId>.webp                 Capa do livro
assets/visuals/<bookId>/summary/            Mapas mentais quadrados 1:1 (webp 1024x1024)
assets/visuals/concepts/                    Fotos reais (Wikimedia) e mapas (Esri)
audio/<bookId>/<code>.m4a                  Audiobook comprimido em voz mono leve (~20 kbps AAC)
```

## 2. Passo a passo para adicionar qualquer livro novo

1. **Cadastrar o livro em `data/library.json`**
   - Crie uma entrada em `books[]` com `id` (slug curto em kebab-case, ex.: `antifragil`), `notebookId` (ID do caderno no NotebookLM), `glossaryUrl` opcional (`./chapters/<bookId>/glossary.json`), `title`, `subtitle`, `author`, `year`, `language`, `genres`, `cover`, `accent` e a lista `chapters[]` (`number`, `code`, `part`, `title`, `status: "pending"`).
   - Categorias de conceito e glossário aceitas: `vocabulario`, `conceito`, `historico`, `referencia`, `pessoa` e `lugar` (com `geo: { lat, lon, zoom, region }` para exibir mapa interativo).
   - Ou rode `python scripts/adicionar_livro.py` se quiser o scaffolding automático.

2. **Extrair o texto estruturado (preservando itálicos, notas e tabelas)**
   ```bash
   python scripts/extrair_texto_livro.py --book <bookId> --source "caminho/do/livro.epub"
   ```
   - O extrator gera `chapters/<bookId>/text/<code>.json` preservando:
     - `type: "synopsis"` (roteiro inicial do capítulo)
     - `type: "heading"` (subtítulos)
     - `type: "paragraph"`, `type: "quote"`, `type: "list-item"` com `spans` (itálico/negrito) e `fnRefs` (notas de rodapé interativas)
     - `type: "table"` (`caption`, `headers[]`, `rows[][]`, `note`) para tabelas HTML sem achatar colunas em texto corrido.

3. **Auditoria editorial humana (por capítulo)**
   - Revisar `chapters/<bookId>/text/<code>.json` para corrigir quebras de EPUB/PDF, títulos deslocados ou tabelas que vieram em texto corrido (convertendo-as em `type: "table"`).
   - Criar `chapters/<bookId>/annotations/<code>.json` pensando na cabeça do leitor: marcar termos, pessoas, lugares, datas, obras e conceitos que possam gerar dúvida. Todo `anchor` precisa ser substring literal exata de `blocks[blockIndex].text`.
   - Cadastrar os conceitos novos em `data/concepts.json` com `general`, `visual` (foto real via `scripts/baixar_visual_wikipedia.py`, mapa via `scripts/gerar_mapa_regiao.py`, ou diagrama SVG geométrico limpo quando esclarecer um conceito técnico) e `drills[]` (3 drills variados prontos caso o usuário salve o conceito).
   - **Regra da fila:** anotações no texto melhoram a leitura, mas só entram na fila de revisão os itens que o usuário salvar expressamente (`isCard: true`).

4. **Áudio do capítulo (opcional: escolha o melhor modo para cada livro)**
   - **Só texto (sem áudio):** nem todo livro precisa de audiobook. Mantenha `status: "pending"` sem `audioUrl` e foque na curadoria editorial, conceitos, visuais e mapas mentais.
   - **Áudio pronto do YouTube (quando já existe narração de alta qualidade):** baixe o áudio com `yt-dlp -x --audio-format m4a`, corte/salve em `audio/<bookId>/<code>.m4a` e comprima com `scripts/comprimir_audio.py`.
   - **Não-ficção no NotebookLM (formato Leitor + Comentador):** gerar áudio imersivo no NotebookLM (Voz 1 Leitor + Voz 2 Comentador Analítico) com duração proporcional ao `wordCount` do capítulo (até 600 palavras: 5 min; até 1.500: 10 min; até 6.500: 20 min; até 10.000: 30 min; acima: 40 min).
   - **Ficção (elenco completo dramatizado, trilha e efeitos sonoros):**
     1. Antes do Capítulo 1, criar e travar o arquivo `chapters/<bookId>/show.json` usando `nlm audio preview <notebookId> --language pt-BR --focus "<descrição do elenco, narrador, trilha e atmosfera>" --json` (testando o clipe de 25s com `-o preview.mp3` até o elenco e o clima ficarem exatos).
     2. Ajustar `speaker_summary` e `sound_summary` (dentro de `preview_spec`) em `chapters/<bookId>/show.json` descrevendo com precisão o narrador e cada personagem recorrente (gênero, faixa etária, altura da voz, timbre, cadência) e a paisagem sonora do livro.
     3. Gerar cada capítulo sempre reutilizando o mesmo `show.json`, priorizando `--minutes 40` para máxima fidelidade e isolando a fonte do capítulo via `--source-ids`:
        ```bash
        nlm audio create <notebookId> --format immersive --minutes 40 --language pt-BR --show-json @chapters/<bookId>/show.json --source-ids "<id_capitulo>,<id_biblia_elenco>" --focus "<instrução de fidelidade integral do capítulo>" --confirm --json
        ```
   - Salvar em `audio/<bookId>/<code>.m4a` e **sempre comprimir antes do commit**:
     ```bash
     python scripts/comprimir_audio.py audio/<bookId>/<code>.m4a
     ```
   - Isso converte de 128 kbps estéreo para **20 kbps mono AAC (22 kHz, `+faststart`)**, reduzindo cerca de **80% a 85% do tamanho** (20 min cai de ~19 MB para ~3 MB), deixando o download instantâneo no celular e permitindo armazenar dezenas de livros com folga.
   - Registrar `status: "ready"`, `duration` (em segundos via `ffprobe`), `audioUrl` e `audioArtifactId` em `data/library.json`.

5. **Mapas mentais quadrados (1:1 AMOLED)**
   - Gerar em estilo quadro-negro rabiscado AMOLED `1:1` (1024x1024 `.webp`): 1 mapa até 2.500 palavras, 2 mapas até 5.500 palavras, 3 ou mais acima disso.
   - Salvar em `assets/visuals/<bookId>/summary/<code>-01.webp` e registrar em `visualSummary[]` no capítulo em `data/library.json`.

6. **Validar e publicar**
   ```bash
   npm test
   ```
   - Atualizar o número da versão do cache em `sw.js` (`leitura-shell-vN`) se houve alteração em JS/CSS, commitar e dar `git push origin main`.

## 3. Formato de bloco de tabela (`type: "table"`)

```json
{
  "type": "table",
  "caption": "Tabela 1: Título opcional",
  "headers": ["Coluna A", "Coluna B"],
  "rows": [
    ["Valor A1", "Valor B1"],
    ["Valor A2", "Valor B2"]
  ],
  "note": "* Nota de rodapé opcional da tabela."
}
```

## 4. Palavras salvas e agente 24/7

- Palavras salvas no leitor viram registros `vocab:<palavra>` em `concepts` no Gist (`isCard: true, source: "explicit"`).
- O agente 24/7 no servidor (`docs/AGENTE-SERVIDOR.md`) monitora o Gist por `ETag`, gera 3 drills dinâmicos (`cloze`, `scenario`, `image-identify`, `map-tap`, `person-portrait`, etc.) em `data/concepts.json`, explica grifos novos, audita capítulos seguintes e mantém os áudios comprimidos à frente do progresso.
