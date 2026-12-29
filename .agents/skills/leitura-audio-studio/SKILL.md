---
name: leitura-audio-studio
description: Produz audiobooks dramatizados e de estudo com Cinema Sonoro v2 (Higgs TTS 3 open-source, clonagem de voz, 43 tags inline, ambiente com ducking, sync 100% exato e masterizacao -16 LUFS).
---

# Leitura Audio Studio (Cinema Sonoro v2)

Use esta skill sempre que o usuario pedir para gerar, refazer, masterizar ou sincronizar audiobooks no repositorio `leitura-audio`.

## Principios

1. **Open-source e local (zero APIs pagas obrigatorias)**: geracao principal via **Boson AI Higgs TTS 3 4B** (`HiggsTTS.cpp` GGUF ou servidor OpenAI-compatible `SGLang-Omni`/`vLLM-Omni`), com fallback `piper`.
2. **Consistencia de vozes e atuacao**: cada personagem possui clipe de referencia (`24 kHz` mono + transcricao literal) definido em `chapters/<bookId>/cast.json`.
3. **Sync 100% exato por construcao**: cada turno corresponde a um `blockIndex` literal do livro; o mixer calcula timestamps exatos sem depender de alinhamento aproximado.
4. **Sem travessao e sem emojis**: zero travessao longo, travessao medio ou emojis em roteiros, scripts, docs e metadados criados.
5. **Atribuicao Creator Use**: incluir o credito `This audio was created with Boson AI's Higgs Audio - https://www.boson.ai/higgs-audio` nos metadados/descricao.

## Fluxo Principal (Cinema Sonoro v2)

### 1. Preparar vozes de referencia (fora do Git)
```bash
python3 scripts/preparar_voz_ref.py sample.wav --voice-id narrador_drama --lang pt --start 0 --duration 9 --out-dir ~/voices
```
Gera WAV mono 24 kHz normalizado (-18 LUFS) e transcricao literal automatica via `faster-whisper` (ou use `--text "..."`).

### 2. Criar elenco e roteiro dirigido com tags Higgs TTS 3
```bash
python3 scripts/cinema_diretor.py cast-init --book <bookId> --mode drama
# modos: drama | estudo | noturno
python3 scripts/cinema_diretor.py direct --book <bookId> --chapter <code> --style drama
python3 scripts/cinema_diretor.py validate --screenplay chapters/<bookId>/audio-script/<code>.screenplay.json
```
Valida as 43 tags oficiais de `PROMPTING.md` (`<|emotion:...|>`, `<|style:...|>`, `<|prosody:...|>`, `<|sfx:...|>`) e a regra de onomatopeia colada sem espaco apos `<|sfx:...|>` (ex.: `<|sfx:laughter|>Haha`, `<|sfx:sigh|>Ah`).

### 3. Sintetizar turno a turno (com cache retomavel)
```bash
python3 scripts/sintetizar_audiobook.py --screenplay chapters/<bookId>/audio-script/<code>.screenplay.json --backend auto
# Backends: auto | higgs-cpp | higgs-api | piper
```
Consulte [docs/CINEMA-SONORO.md](../../../docs/CINEMA-SONORO.md) para instalacao de `HiggsTTS.cpp` + `higgs-v3-tts-q4_k.gguf` no PC Windows (Vulkan/CUDA) e Linux (CPU).

### 4. Mixar, aplicar ducking, gerar sync exato e masterizar
```bash
python3 scripts/mixar_audiobook.py --manifest tmp_audio/<bookId>/<code>/manifest.json --update-library
# Opcionais: --ambience none|room_tone|fireplace|rain|library|night_pad  --bed-file trilha.wav  --preset drama|estudo|claro
```
Aplica ambiente com sidechain ducking automatico, insere foley cues, gera `chapters/<bookId>/sync/<code>.json` (`coverage: 1.0`, `confidence: 1.0`), masteriza em `-16 LUFS` / `true_peak <= -1.2 dBFS` / `AAC 56 kbps 44.1 kHz +faststart`, atualiza `data/library.json` e executa `auditar_audio.py`.

## Fluxo Legado Opcional (NotebookLM)
Se o usuario pedir explicitamente o fluxo antigo do NotebookLM, use:
- `python3 scripts/audio_diretor.py prepare --book <bookId> --chapter <code>`
- `python3 scripts/gerar_capitulo.py --book <bookId> --chapter <code> --strategy auto --force`
- `python3 scripts/alinhar_audio_texto.py --book <bookId> --chapter <code> --model base --update-library`
Consulte [references/notebooklm-direcao.md](references/notebooklm-direcao.md) e [references/masterizacao-dsp.md](references/masterizacao-dsp.md).

## Checklist antes do commit
- `integrated_lufs` entre `-16.8` e `-15.2 LUFS`
- `true_peak_dbfs <= -1.2 dBFS` (zero clipping)
- `aac` `44100 Hz` `~56 kbps` com `+faststart`
- `sync.json` com timestamps monotonicos e cobertura `100%`
- `npm test` e `python3 -m unittest tests/test_audio_pipeline.py` passando
- Zero pesos `.gguf`/`.safetensors` ou vozes privadas adicionados ao Git
