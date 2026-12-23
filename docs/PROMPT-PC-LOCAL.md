# Prompts Prontos para o PC Windows (Leitura Audio Studio)

Com o arquivo `AGENTS.md` e a skill `.agents/skills/leitura-audio-studio/` salvos no repositorio Git, qualquer agente Antigravity aberto em `C:\Users\Antonio\Projects\leitura-audio` ja carrega automaticamente todas as regras e o fluxo de audio.

## 1. Prompt de teste completo e sincronizacao inicial (copie e cole no PC)

```text
Voce e o agente local do projeto Leitura no meu PC Windows (C:\Users\Antonio\Projects\leitura-audio), onde o NotebookLM ja esta conectado.

Objetivo desta sessao:
1. Sincronizar tudo com o repositorio Git e validar que o novo system prompt (AGENTS.md) e a skill de audio estao ativos.
2. Fazer o primeiro teste real ponta a ponta da pipeline Leitura Audio Studio gerando o capitulo 4 de A Morte de Ivan Ilitch (ivan-ilitch / cap-04).

Execute passo a passo (lembrando que no PowerShell 5.1 usamos sempre `python`, nunca `python3`, e nao usamos `&&` nem `||`):

1. Rode `git pull origin main` e confirme que `AGENTS.md` e `.agents/skills/leitura-audio-studio/SKILL.md` estao presentes. Leia ambos antes de comecar.
2. Verifique dependencias locais:
   - `ffmpeg -version` e `ffprobe -version`
   - `python -c "import numpy, scipy, faster_whisper; print('OK')"` (se faltar algum pacote, rode `python -m pip install -r scripts/requirements-audio.txt`)
   - Conectividade com o NotebookLM: `nlm login --check` (se usar o MCP do NotebookLM em vez do CLI, confirme listando ou checando o caderno `6d20775c-30a4-4c3e-9dbc-bd8d4e8d6c06`).
3. Execute a geracao completa de `ivan-ilitch` / `cap-04` (modo `ficcao`, preset `drama`, `show.json` travado):
   - Se `nlm` CLI estiver autenticado, rode:
     `python scripts/gerar_capitulo.py --book ivan-ilitch --chapter cap-04 --strategy auto --force --no-push`
   - Se preferir usar o MCP do NotebookLM, siga a secao de equivalencia MCP em `.agents/skills/leitura-audio-studio/SKILL.md`: rode `python scripts/audio_diretor.py prepare --book ivan-ilitch --chapter cap-04`, suba cada `cena-XX.md` isoladamente com `wait=True`, crie cada audio `immersive` com `immersive_show` de `chapters/ivan-ilitch/show.json` e `source_ids=[id_da_cena]`, baixe, audite com `auditar_audio.py`, una e masterize com `audio_diretor.py stitch --master --preset drama`, e alinhe com `alinhar_audio_texto.py --book ivan-ilitch --chapter cap-04 --model base --update-library`.
4. Valide o resultado final:
   - Rode `python scripts/auditar_audio.py audio/ivan-ilitch/cap-04.m4a --text chapters/ivan-ilitch/text/cap-04.json`
   - Confira `integrated_lufs` entre `-16.8` e `-15.2 LUFS`, `true_peak_dbfs <= -1.2 dBFS` (zero clipping) e `AAC 56 kbps / 44.1 kHz`.
   - Confira 3 trechos aleatorios de `chapters/ivan-ilitch/sync/cap-04.json` comparando o texto do bloco com o trecho falado (cobertura e confianca).
   - Rode `npm test` e `python -m unittest tests/test_audio_pipeline.py`.
5. Se tudo estiver aprovado (zero travessoes e zero emojis em arquivos novos/alterados), faca commit e `git push origin main`.
6. No relatorio final, mostre:
   - Status de cada verificacao de ambiente
   - Tabela com score de auditoria, LUFS, True Peak, silencio %, duracao, tamanho em MB, cobertura de blocos e confianca do alinhamento
   - Confirmacao de se o sync ficou confiavel para Leitura Imersiva no app
   - Hash do commit enviado para `origin main`
```

## 2. Comandos curtos para o dia a dia (depois que o teste passar)

Como o `AGENTS.md` ja fica carregado automaticamente no workspace, depois do teste voce pode mandar apenas pedidos curtos:

- `Gera o audio do cap 5 de Ivan Ilitch.`
- `Gera o audio do cap 8 de Cisne Negro.`
- `Masteriza e alinha o audio do cap 2 e cap 3 de Ivan Ilitch sem regenerar no NotebookLM.`
- `Audita o audio do cap 6 de Cisne Negro e me diga se precisa refazer em cenas.`
- `Prepara o roteiro em cenas do cap 4 de Cisne Negro (sem gerar ainda).`

## 3. Como manter o system prompt sincronizado em todos os lugares

- **Dentro da pasta do projeto (`C:\Users\Antonio\Projects\leitura-audio`)**: nada extra e necessario. O Antigravity carrega automaticamente o `AGENTS.md` da raiz e descobre a skill `.agents/skills/leitura-audio-studio/SKILL.md`. Sempre que der `git pull origin main`, o system prompt e a skill atualizam juntos.
- **Para conversas abertas fora da pasta do projeto (opcional)**: adicione uma linha curta em `C:\Users\Antonio\.gemini\config\GEMINI.md` apontando para o arquivo do repo:
  `Quando trabalhar no projeto Leitura, leia primeiro C:\Users\Antonio\Projects\leitura-audio\AGENTS.md e use as skills em .agents\skills\.`
- **Na VM Linux `assistente-cloud`**: o mesmo `git pull origin main` traz `AGENTS.md`, a skill e os scripts atualizados automaticamente.
