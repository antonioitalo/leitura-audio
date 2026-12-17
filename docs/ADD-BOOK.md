# Adicionar um livro

Tudo é genérico por `bookId`. Nada no app depende de um livro específico.

## Estrutura

```
data/library.json                      entrada do livro e capítulos
chapters/<bookId>/text/<code>.json     texto (blocks[].text, wordCount)
chapters/<bookId>/annotations/<code>.json
chapters/<bookId>/cards/<code>.json
assets/visuals/<bookId>/summary/       mapas mentais 1:1 (webp 1024)
audio/<bookId>/<code>.m4a
data/concepts.json                     conceitos globais (todos os livros)
```

## Passos

1. Extrair os capítulos do EPUB/PDF para `text/<code>.json`.
2. Registrar em `data/library.json`: `id`, `title`, `author`, `chapters[]` com `number`, `code`, `title`, `textUrl`, `wordCount`.
3. Criar anotações e cards por capítulo (skill `leitura-editorial`). Âncoras e citações devem ser trechos literais do bloco.
4. Gerar áudio no NotebookLM e registrar `audioUrl`, `duration`, `status: "ready"`.
5. Mapas mentais quadrados: 1 até 2.5k palavras, 2 até 5.5k, 3 ou mais acima disso.
6. `npm test` valida o catálogo.

## Palavras salvas

Palavras salvas no leitor viram registros `vocab:<palavra>` em `concepts` no Gist, com `isCard: true`. Só elas entram na fila. Um agente externo pode preencher `cards: [{type, front, back, detail}]` no registro.
