---
name: leitura-audio-studio
description: Dirige, gera em cenas no NotebookLM Immersive Audio, audita, masteriza em padrao de estudio e sincroniza texto-audio para o ecossistema Leitura (sem APIs pagas).
---

# Leitura Audio Studio

Use esta skill sempre que o usuario pedir para gerar, melhorar, refazer, masterizar ou sincronizar audiobooks dos livros no repositorio `leitura-audio`.

## Principios

1. **Zero APIs pagas**: geracao via NotebookLM (`nlm`) e todo o resto 100% local (FFmpeg + Python `numpy`/`scipy` + `faster-whisper`).
2. **Qualidade antes e depois da geracao**: nunca envie um prompt generico ao NotebookLM e nunca publique o `.m4a` cru ou em `20 kbps`.
3. **Sem travessao e sem emojis**: zero travessao longo, travessao medio ou emojis em prompts, roteiros, docs e metadados criados.
4. **Fidelidade de ordem**: para leitura acompanhada no app, sempre quebre capitulos longos (> 1.100 palavras) em cenas focadas de 550 a 950 palavras com tags de direcao `[BLOCO NN | TOM | RITMO | PAUSA]`.

## Fluxo completo (6 etapas)

### 1. Travar elenco e atmosfera (`show.json`)
```bash
python3 scripts/audio_diretor.py show-init --book <bookId> --mode ficcao
# ou: --mode nao-ficcao-fiel  |  --mode podcast-comentado
```
Consulte [references/notebooklm-direcao.md](references/notebooklm-direcao.md) para detalhes de elenco, ritmo anti-sono e as 6 dimensoes nativas do Immersive Audio.

### 2. Preparar cenas dirigidas e prompts de 6 camadas
```bash
python3 scripts/audio_diretor.py prepare --book <bookId> --chapter <code>
python3 scripts/audio_diretor.py plan-summary --book <bookId> --chapter <code>
```
Saidas geradas:
- `chapters/<bookId>/audio-script/<code>.json`: plano completo com arcos contrastantes, `recommendedMinutes`, `sfxCues` e `focusPrompt` de 6 camadas.
- `chapters/<bookId>/audio-script/<code>-cenas/cena-01.md`, ...: fontes isoladas com tags de atuacao e regra proibindo ler colchetes em voz alta.

### 3. Gerar no NotebookLM e unir cenas
Suba cada `cena-XX.md` como fonte isolada (`--source-ids`) com `--show-json @chapters/<bookId>/show.json`, `--format immersive`, `--minutes 5|10` e `--focus "<focusPrompt>"`.
Ao terminar o download das cenas, una e masterize:
```bash
python3 scripts/audio_diretor.py stitch --inputs cena-01.m4a cena-02.m4a --output audio/<bookId>/<code>.m4a --gap 0.65 --master --preset drama
```
Para automatizar as etapas 2 a 6 quando `nlm` estiver autenticado:
```bash
python3 scripts/gerar_capitulo.py --book <bookId> --chapter <code> --strategy auto --force
```

### 4. Auditar qualidade tecnica, ritmo e fidelidade
```bash
python3 scripts/auditar_audio.py audio/<bookId>/<code>.m4a --text chapters/<bookId>/text/<code>.json
# Com verificacao de fala real via Whisper local:
python3 scripts/auditar_audio.py audio/<bookId>/<code>.m4a --text chapters/<bookId>/text/<code>.json --transcribe
```
Vereditos:
- `APROVADO`: pronto para uso no app.
- `CORRIGIR_NO_POS`: rode `masterizar_audio.py` (normalizacao, pauses, bitrate, clipping).
- `REGENERAR_CENA`: a cena desviou demais do texto; gere novamente apenas aquela cena.

### 5. Masterizar em padrao de estudio
```bash
python3 scripts/masterizar_audio.py audio/<bookId>/<code>.m4a --preset estudo --in-place
# Presets: estudo (nao-ficcao, 1.06x), drama (ficcao, 1.05x), claro (seco, 1.04x)
```
Consulte [references/masterizacao-dsp.md](references/masterizacao-dsp.md) para os parametros completos da cadeia DSP.

### 6. Alinhar texto-audio localmente (Leitura Imersiva)
```bash
python3 scripts/alinhar_audio_texto.py --book <bookId> --chapter <code> --model base --update-library
```
Gera `chapters/<bookId>/sync/<code>.json` com segmentos (`text` vs `commentary`), `blockStart` e `stats.confidence`. O leitor so ativa o destaque quando o sync e confiavel e o usuario esta com audio do capitulo tocando.

## Checklist de validacao antes do commit
- `integrated_lufs` entre `-16.8` e `-15.2 LUFS`
- `true_peak_dbfs` menor ou igual a `-1.2 dBFS` (zero clipping)
- `aac` `44100 Hz` `~56 kbps` com `+faststart` (ou `opus` `48000 Hz` `~40 kbps`)
- `npm test` e `python3 -m unittest tests/test_audio_pipeline.py` passando
