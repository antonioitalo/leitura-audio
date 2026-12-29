# Cinema Sonoro v2 (Higgs TTS 3 Open-Source)

Pipeline local e gratuita para produzir audiobooks dramatizados e de estudo com **Boson AI Higgs TTS 3 4B** (`bosonai/higgs-tts-3-4b`), clonagem de voz por personagem, 43 tokens inline de emocao/estilo/prosodia/efeitos sonoros, ambiente com sidechain ducking e sincronizacao texto-audio 100% exata por construcao.

Atribuicao exigida pela licenca Creator Use de Higgs TTS 3:
`This audio was created with Boson AI's Higgs Audio - https://www.boson.ai/higgs-audio`

## Arquitetura em 4 Scripts

1. `scripts/preparar_voz_ref.py`: converte qualquer clipe de voz (5 a 20s) em WAV mono 24 kHz normalizado (-18 LUFS) e gera transcricao literal automatica via `faster-whisper`.
2. `scripts/cinema_diretor.py`: cria `chapters/<bookId>/cast.json` (elenco, vozes, ambiente) e transforma `chapters/<bookId>/text/<code>.json` em `chapters/<bookId>/audio-script/<code>.screenplay.json` com tags oficiais validadas.
3. `scripts/sintetizar_audiobook.py`: renderiza turno a turno com cache retomavel (hash por fala), suportando `higgs-cpp` (`HiggsTTS.cpp` GGUF), `higgs-api` (`SGLang-Omni` / `vLLM-Omni` / Boson API) e `piper` (fallback CPU ultraleve).
4. `scripts/mixar_audiobook.py`: une turnos, mistura ambiente/trilha com sidechain ducking automatico, insere foley cues, gera `chapters/<bookId>/sync/<code>.json` com cobertura 100% e masteriza em `-16 LUFS` / `AAC 56 kbps / 44.1 kHz +faststart`.

## Fluxo Rapido (3 Comandos)

```bash
# 1. Preparar voz de referencia (fora do Git)
python3 scripts/preparar_voz_ref.py sample.wav --voice-id narrador_drama --lang pt --start 0 --duration 9 --out-dir ~/voices

# 2. Criar elenco e roteiro dirigido com tags Higgs TTS 3
python3 scripts/cinema_diretor.py cast-init --book ivan-ilitch --mode drama
python3 scripts/cinema_diretor.py direct --book ivan-ilitch --chapter cap-05 --style drama

# 3. Sintetizar e mixar com sync 100% exato
python3 scripts/sintetizar_audiobook.py --screenplay chapters/ivan-ilitch/audio-script/cap-05.screenplay.json --backend auto
python3 scripts/mixar_audiobook.py --manifest tmp_audio/ivan-ilitch/cap-05/manifest.json --update-library
```

## Instalacao do Higgs TTS 3 (GGUF Q4_K, 2.8 GB)

### Linux (CPU)
```bash
git clone --recursive https://github.com/Rafa00127/HiggsTTS.cpp.git ~/models/HiggsTTS.cpp
cmake -B ~/models/HiggsTTS.cpp/build -S ~/models/HiggsTTS.cpp -DCMAKE_BUILD_TYPE=Release
cmake --build ~/models/HiggsTTS.cpp/build --target higgs_cli -j4
hf download NeemaShioSe/HiggsTTS3.gguf higgs-v3-tts-q4_k.gguf higgs_tts_v3_tokenizer.json --local-dir ~/models/higgs-tts-3-gguf
```

### Windows 11 (GPU NVIDIA CUDA ou Vulkan, ~3.5 GB VRAM)
```powershell
git clone --recursive https://github.com/Rafa00127/HiggsTTS.cpp.git $HOME\models\HiggsTTS.cpp
cmake -B $HOME\models\HiggsTTS.cpp\build-vk -S $HOME\models\HiggsTTS.cpp -DGGML_VULKAN=ON
cmake --build $HOME\models\HiggsTTS.cpp\build-vk --config Release --target higgs_cli -j
hf download NeemaShioSe/HiggsTTS3.gguf higgs-v3-tts-q4_k.gguf higgs_tts_v3_tokenizer.json --local-dir $HOME\models\higgs-tts-3-gguf
```

Nota: mantenha pesos de modelos (`.gguf`, `.safetensors`) e arquivos de vozes privadas fora do repositorio Git.

### Desempenho de referencia e compatibilidade CPU
- Em GPU dedicada (RTX com Vulkan ou CUDA, ~3.5 GB VRAM), `HiggsTTS.cpp` Q4_K gera varios segundos por segundo de espera.
- Em VM CPU-only (4 vCPU Intel Xeon 2.30 GHz, sem GPU), `higgs-v3-tts-q4_k.gguf` carrega em ~1.3s e sintetiza com `RTF ~10.9x` (ex.: 5.72s de audio PT-BR com tags `<|prosody:pause|>` e `<|sfx:sigh|>Ah` em 62.3s apos patch `higgs_mul_mat_safe` em `src/higgs_prefill.cpp` e `src/higgs_decode.cpp` para converter `src1` F16 para F32 em `ggml_mul_mat` na CPU). Para capitulos inteiros, prefira rodar no PC Windows com Vulkan/CUDA ou usar servidor `SGLang-Omni`/`vLLM-Omni`.

## Catalogo Oficial de Tags (43)

- Emocao (inicio da frase): `affection`, `amusement`, `anger`, `arousal`, `awe`, `bitterness`, `confusion`, `contemplation`, `contentment`, `determination`, `disgust`, `elation`, `enthusiasm`, `fear`, `helplessness`, `longing`, `pride`, `relief`, `sadness`, `shame`, `surprise`.
- Estilo (inicio da frase): `singing`, `shouting`, `whispering`.
- Prosodia de frase (inicio da frase): `speed_very_slow`, `speed_slow`, `speed_fast`, `speed_very_fast`, `pitch_low`, `pitch_high`, `expressive_high`, `expressive_low`.
- Prosodia inline: `<|prosody:pause|>`, `<|prosody:long_pause|>`.
- Efeitos sonoros inline (sempre com onomatopeia colada sem espaco): `<|sfx:cough|>Ahem`, `<|sfx:laughter|>Haha`, `<|sfx:crying|>Sob`, `<|sfx:screaming|>Ahh`, `<|sfx:burping|>Burp`, `<|sfx:humming|>Hmm`, `<|sfx:sigh|>Ah`, `<|sfx:sniff|>Sff`, `<|sfx:sneeze|>Achoo`.

## Ambientes Disponiveis

`none`, `room_tone`, `fireplace`, `rain`, `library`, `night_pad` (ou qualquer arquivo WAV/MP3 via `--bed-file`).
