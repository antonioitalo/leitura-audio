# Cadeia DSP e Masterizacao de Estudio

## Diagnostico dos problemas antigos
- Codificacao AAC-LC em `20 kbps / 22050 Hz` corta harmonicos acima de ~8 kHz e produz timbre metalico cansativo.
- Ausencia de normalizacao EBU R128 deixava picos em `+3.8` a `+4.2 dBFS` (clipping digital severo).
- Pausas longas (> 1.5s a 2.4s) e cadencia lenta aumentavam fadiga e sono durante a escuta.

## Estagios de `scripts/masterizar_audio.py`

1. **Escultura nao-linear de pausas (`float32`)**:
   - Limiar adaptativo: `noise_floor + 8 dB` (entre `-42` e `-32 dBFS`).
   - Preserva 100% respiracoes e pausas naturais abaixo de `0.42s`.
   - Comprime pausas entre `0.42s` e `1.20s` com inclinacao `0.45`.
   - Teto suave: `0.85s` (`estudo`), `1.05s` (`drama`), `0.80s` (`claro`).
   - Crossfade cosseno elevado de `30 ms` nas emendas (zero cliques).
2. **Calibracao de ritmo anti-sono**:
   - `rubberband=tempo=<T>:formant=preserved:pitchq=quality` (fallback automatico para `atempo`).
   - Padroes: `estudo` `1.06x`, `drama` `1.05x`, `claro` `1.04x`.
3. **Cadeia vocal analogica**:
   - `highpass=f=75:poles=2` (limpa graves inuteis).
   - `equalizer=f=155` (`+1.8` a `+2.1 dB`, calor de microfone proximo).
   - `equalizer=f=420` (`-1.6` a `-2.0 dB`, remove som encaixotado/nasal).
   - `equalizer=f=3100` (`+1.5` a `+2.0 dB`, clareza e presenca anti-sono).
   - `deesser` suave (`i=0.33` a `0.38`) para conter sibilancia metalica.
   - `adynamicequalizer` em `6500 Hz` (corte dinamico ate ~`3.8 dB`, `threshold=0.055`, `auto=off`) amaciando aspereza.
   - `aexciter` sutil (`5500` a `14500 Hz`) devolvendo ar natural.
   - `acompressor` leve (`threshold=-20dB`, `ratio=2.0` a `2.4`, `knee=4`).
4. **Sala acustica e room tone**:
   - Resposta ao impulso de sala de madeira intima (`0.16s`, lowpass `3800 Hz`) via `afir` (`5%` em `estudo`, `7%` em `drama`, `0%` em `claro`).
   - Room tone rosa filtrado (`90` a `2200 Hz`) em `-46` a `-47 dBFS` eliminando silencio digital artificial.
5. **Loudness EBU R128 em 2 passos + limiter**:
   - Meta: `I=-16.0 LUFS`, `TP=-1.5 dBTP`, `LRA=6.5` a `7.5 LU`.
   - `alimiter=limit=-1.5dB:attack=5:release=50:level=disabled`.
6. **Codec final limpo**:
   - Padrao: `aac` `56 kbps` mono `44100 Hz` `+faststart` (~7.5 MB por 20 min, compativel com Android WebView, Tauri Windows e iOS Safari).
   - Alternativa: `opus` `40 kbps` mono `48000 Hz`.

## Metas do auditor (`scripts/auditar_audio.py`)
- `qualidadeTecnica >= 85`: sem clipping (`TP <= -1.2 dBFS`), `I` proximo de `-16.0 LUFS`, bitrate >= `56k` AAC ou `40k` Opus.
- `ritmoPausas >= 75`: silencio total reduzido e sem buracos > `2.0s`.
- `veredito`: `APROVADO` (>= 72 geral e eixos tecnico/ritmo >= 70).
