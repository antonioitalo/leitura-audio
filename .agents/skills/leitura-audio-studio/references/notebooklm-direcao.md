# Direcao Pre-Geracao no NotebookLM Immersive Audio

## Por que quebrar capitulos em cenas curtas
Quando um capitulo inteiro (3.000 a 9.000 palavras) vai em uma unica fonte para o NotebookLM, o modelo tende a resumir, pular dialogos, inverter a ordem e cair em cadencia monotona.

Regra do estudio:
- Divida em cenas de **550 a 950 palavras** (respeitando `heading` e blocos completos).
- Use `audio_minutes = 5` (ate ~1.000 palavras) ou `10` (ate ~2.000 palavras).
- Suba cada cena isoladamente (`--source-ids <id_cena>`) mantendo o mesmo `show.json` travado para consistencia de vozes e timbres.

## Matriz oficial das 6 dimensoes nativas

1. **Music**:
   - Com trilha sutil nas transicoes: `Feature music sparingly at transitions only (very low volume under voice).`
   - Estudio seco (estudo/nao-ficcao): `Do not include music in the show.`
2. **Speed**:
   - `Keep the pace brisk and energetic.` (aberturas, dialogos, sintese)
   - `Speak at a natural, steady pace.` (narrativa viva, ironia, tensao)
   - `Keep the pace measured and unhurried.` (apenas reflexao intima curta)
3. **Voice Persona**: contraste real entre narrador/expositor e segunda voz (ou personagens distintos).
4. **Show Format**: `step-by-step explainer`, `chaptered documentary`, `straightforward analysis`.
5. **Host Setup**: `Narrator + quote reader` para nao-ficcao fiel; elenco dramatizado para ficcao; dois hosts contrastantes apenas para modo `podcast-comentado`.
6. **Tone**: alterne entre cenas (`curious and inquisitive`, `clear and engaging`, `warm and conversational`, `analytical and measured`, `calm and authoritative`).

## Anatomia do prompt de 6 camadas
1. Formato, premissa e contrato cronologico estrito (`[BLOCO 01]` ate o ultimo, sem ler tags em colchetes).
2. Direcao de elenco e variacao prosodica humana (micro-pausas, respiracao, altura e volume conforme intencao).
3. Musica e paisagem sonora coerente com a cena (sem contradizer estudio seco).
4. Velocidade, tom, arco da cena e guarda-corpo anti-cliche/anti-sono.
5. Beats reais obrigatorios em ordem (`idx` e inicio de cada bloco da cena).
6. Ancora de aterramento (`Use ONLY facts, figures, quotes, dialogue, and details from the uploaded scene source`).

## Tags inline nas fontes de cena (`cena-XX.md`)
Cada arquivo gerado por `scripts/audio_diretor.py prepare` inclui:
- Cabecalho `[DIRECAO DE CENA - NAO LER EM VOZ ALTA]` com modo, arco, ritmo, tom e sinais sonoros sutis.
- Marcacao por bloco: `[BLOCO 01 | ORIGEM: 0 | TOM: abertura de secao | RITMO: medio-firme | PAUSA: 0.7s]`.

## Guarda-corpo anti-cliche em pt-BR
Sempre proibir entusiasmo forcado, risadinhas artificiais, melodrama e cliches como `virada de chave`, `divisor de aguas`, `de cair o queixo`, `mergulho profundo` e `momento eureka`.
