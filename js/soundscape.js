// Procedural Editorial Studio Soundscape (Web Audio API, 100% offline, 0ms latency)
// Warm wood, soft felt, muted paper, and rosewood marimba/kalimba overtones.
// Automatically suppresses all UI sounds when audiobook playback is active.

let enabled = true;
let audioPlayingCheck = () => false;

let ctx = null;
let masterBus = null;
let pinkNoiseBuffer = null;
let unlocked = false;
let idleTimer = null;

const IDLE_SUSPEND_MS = 8000;
const MASTER_GAIN = 0.28;
const lastPlayedAt = new Map();

function jitter(amount = 0.015) {
  return 1 + (Math.random() * 2 - 1) * amount;
}

function isSuppressed() {
  if (!enabled) return true;
  if (typeof window === 'undefined') return true;
  if (typeof document !== 'undefined' && document.hidden) return true;
  try {
    if (audioPlayingCheck()) return true;
  } catch {}
  return false;
}

function createPinkNoiseBuffer(audioCtx) {
  const durationSec = 0.35;
  const length = Math.max(1, Math.floor(audioCtx.sampleRate * durationSec));
  const buffer = audioCtx.createBuffer(1, length, audioCtx.sampleRate);
  const data = buffer.getChannelData(0);
  // Paul Kellet refined pink noise approximation (warm, paper/felt-like spectrum)
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
  }
  return buffer;
}

function ensureContext() {
  if (ctx) return ctx;
  const AC = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
  if (!AC) return null;
  try {
    ctx = new AC({ latencyHint: 'interactive' });
  } catch {
    try { ctx = new AC(); } catch { return null; }
  }

  const gain = ctx.createGain();
  gain.gain.value = MASTER_GAIN;

  // Warm analog-style top roll-off to eliminate digital harshness
  const warmth = ctx.createBiquadFilter();
  warmth.type = 'lowpass';
  warmth.frequency.value = 5800;
  warmth.Q.value = 0.55;

  // Gentle safety ceiling for rapid consecutive taps
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -6;
  limiter.knee.value = 12;
  limiter.ratio.value = 4;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.08;

  gain.connect(warmth);
  warmth.connect(limiter);
  limiter.connect(ctx.destination);

  masterBus = gain;
  pinkNoiseBuffer = createPinkNoiseBuffer(ctx);
  return ctx;
}

function scheduleIdleSuspend() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (ctx && ctx.state === 'running') {
      ctx.suspend().catch(() => {});
    }
  }, IDLE_SUSPEND_MS);
}

function unlockOnGesture() {
  unlocked = true;
  if (isSuppressed()) return;
  const audioCtx = ensureContext();
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  scheduleIdleSuspend();
}

// Lazy capture-phase unlock: fires before click handlers so first interaction has 0ms latency
if (typeof window !== 'undefined') {
  const onFirstGesture = () => {
    unlockOnGesture();
    if (ctx) {
      window.removeEventListener('pointerdown', onFirstGesture, true);
      window.removeEventListener('keydown', onFirstGesture, true);
    }
  };
  window.addEventListener('pointerdown', onFirstGesture, { capture: true, passive: true });
  window.addEventListener('keydown', onFirstGesture, { capture: true, passive: true });
}

function play(key, cooldownMs, synthFn) {
  if (!unlocked || isSuppressed()) return;
  const nowMs = performance.now();
  const prev = lastPlayedAt.get(key) || 0;
  if (nowMs - prev < cooldownMs) return;
  lastPlayedAt.set(key, nowMs);

  const audioCtx = ensureContext();
  if (!audioCtx || !masterBus) return;

  const waking = audioCtx.state !== 'running';
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  scheduleIdleSuspend();

  const t = audioCtx.currentTime + (waking ? 0.008 : 0.002);
  try {
    synthFn(audioCtx, t, masterBus);
  } catch {}
}

// Helper: filtered pink noise burst with smooth swell/decay
function noiseBurst(audioCtx, dest, {
  startTime,
  duration,
  attack = 0.004,
  peakGain = 0.16,
  filterType = 'bandpass',
  freqStart = 1200,
  freqMid = null,
  freqEnd = null,
  q = 1.4,
}) {
  if (!pinkNoiseBuffer) return;
  const src = audioCtx.createBufferSource();
  src.buffer = pinkNoiseBuffer;
  const maxOffset = Math.max(0, pinkNoiseBuffer.duration - duration - 0.01);
  const offset = Math.random() * maxOffset;

  const filter = audioCtx.createBiquadFilter();
  filter.type = filterType;
  filter.Q.value = q;
  filter.frequency.setValueAtTime(freqStart, startTime);
  if (freqMid != null && freqEnd != null) {
    filter.frequency.exponentialRampToValueAtTime(freqMid, startTime + duration * 0.42);
    filter.frequency.exponentialRampToValueAtTime(freqEnd, startTime + duration);
  } else if (freqEnd != null) {
    filter.frequency.exponentialRampToValueAtTime(freqEnd, startTime + duration);
  }

  const env = audioCtx.createGain();
  env.gain.setValueAtTime(0.0001, startTime);
  env.gain.linearRampToValueAtTime(peakGain, startTime + attack);
  env.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

  src.connect(filter);
  filter.connect(env);
  env.connect(dest);

  src.start(startTime, offset, duration + 0.02);
  src.stop(startTime + duration + 0.025);
}

// Helper: warm rosewood marimba / kalimba struck-mallet voice
function malletTone(audioCtx, dest, {
  freq,
  startTime,
  duration = 0.32,
  peakGain = 0.24,
  overtoneGain = 0.22,
  malletTransient = 0.032,
}) {
  const osc1 = audioCtx.createOscillator();
  osc1.type = 'sine';
  osc1.frequency.setValueAtTime(freq, startTime);

  const env1 = audioCtx.createGain();
  env1.gain.setValueAtTime(0.0001, startTime);
  env1.gain.linearRampToValueAtTime(peakGain, startTime + 0.005);
  env1.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

  osc1.connect(env1);
  env1.connect(dest);
  osc1.start(startTime);
  osc1.stop(startTime + duration + 0.02);

  // Woody 2nd harmonic decaying 2.4x faster than fundamental
  const osc2 = audioCtx.createOscillator();
  osc2.type = 'sine';
  osc2.frequency.setValueAtTime(freq * 2, startTime);

  const env2 = audioCtx.createGain();
  env2.gain.setValueAtTime(0.0001, startTime);
  env2.gain.linearRampToValueAtTime(peakGain * overtoneGain, startTime + 0.003);
  env2.gain.exponentialRampToValueAtTime(0.0001, startTime + duration * 0.42);

  osc2.connect(env2);
  env2.connect(dest);
  osc2.start(startTime);
  osc2.stop(startTime + duration * 0.45 + 0.02);

  // Faint soft yarn-mallet contact transient
  if (malletTransient > 0) {
    noiseBurst(audioCtx, dest, {
      startTime,
      duration: 0.012,
      attack: 0.0015,
      peakGain: malletTransient,
      filterType: 'bandpass',
      freqStart: Math.min(3600, freq * 3.1),
      q: 2.6,
    });
  }
}

export const soundscape = {
  setEnabled(value) {
    enabled = value !== false;
    if (!enabled) this.suspend();
  },

  isEnabled() {
    return enabled;
  },

  setAudioPlayingCheck(fn) {
    audioPlayingCheck = typeof fn === 'function' ? fn : () => false;
  },

  suspend() {
    clearTimeout(idleTimer);
    if (ctx && ctx.state === 'running') {
      ctx.suspend().catch(() => {});
    }
  },

  // 1. Soft muted wood-block / felt click (tabs, pills, appearance swatches, toggle switches)
  tap() {
    play('tap', 35, (audioCtx, t, dest) => {
      const pitch = jitter(0.02);
      noiseBurst(audioCtx, dest, {
        startTime: t,
        duration: 0.017,
        attack: 0.002,
        peakGain: 0.16,
        filterType: 'bandpass',
        freqStart: 1350 * jitter(0.04),
        q: 2.2,
      });

      const osc = audioCtx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(620 * pitch, t);
      osc.frequency.exponentialRampToValueAtTime(300 * pitch, t + 0.024);

      const lp = audioCtx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(1350, t);

      const env = audioCtx.createGain();
      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(0.24, t + 0.0025);
      env.gain.exponentialRampToValueAtTime(0.0001, t + 0.036);

      osc.connect(lp);
      lp.connect(env);
      env.connect(dest);
      osc.start(t);
      osc.stop(t + 0.045);
    });
  },

  // 2. Delicate low-passed organic paper whisper (Mind Map swipes, opening Reader, switching chapters)
  pageTurn() {
    play('pageTurn', 95, (audioCtx, t, dest) => {
      const shift = jitter(0.035);
      noiseBurst(audioCtx, dest, {
        startTime: t,
        duration: 0.12,
        attack: 0.024,
        peakGain: 0.22,
        filterType: 'bandpass',
        freqStart: 920 * shift,
        freqMid: 1920 * shift,
        freqEnd: 760 * shift,
        q: 1.05,
      });
      noiseBurst(audioCtx, dest, {
        startTime: t + 0.022,
        duration: 0.075,
        attack: 0.015,
        peakGain: 0.11,
        filterType: 'lowpass',
        freqStart: 440,
        q: 0.7,
      });
    });
  },

  // 3. Warm hollow wood bubble pop (tapping LingQ concept underline, highlight, or footnote)
  conceptOpen() {
    play('conceptOpen', 65, (audioCtx, t, dest) => {
      const pitch = jitter(0.015);
      const osc = audioCtx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(370 * pitch, t);
      osc.frequency.exponentialRampToValueAtTime(587.33 * pitch, t + 0.044);

      const env = audioCtx.createGain();
      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(0.24, t + 0.004);
      env.gain.exponentialRampToValueAtTime(0.0001, t + 0.115);

      osc.connect(env);
      env.connect(dest);
      osc.start(t);
      osc.stop(t + 0.13);

      const harm = audioCtx.createOscillator();
      harm.type = 'sine';
      harm.frequency.setValueAtTime(1174.66 * pitch, t + 0.012);

      const hEnv = audioCtx.createGain();
      hEnv.gain.setValueAtTime(0.0001, t + 0.012);
      hEnv.gain.linearRampToValueAtTime(0.045, t + 0.018);
      hEnv.gain.exponentialRampToValueAtTime(0.0001, t + 0.068);

      harm.connect(hEnv);
      hEnv.connect(dest);
      harm.start(t + 0.012);
      harm.stop(t + 0.08);
    });
  },

  // 4. Soft velvet marker stroke + faint warm harmonic glint (saving a highlight or bookmark)
  highlight() {
    play('highlight', 110, (audioCtx, t, dest) => {
      noiseBurst(audioCtx, dest, {
        startTime: t,
        duration: 0.098,
        attack: 0.018,
        peakGain: 0.16,
        filterType: 'bandpass',
        freqStart: 680,
        freqEnd: 1680,
        q: 1.75,
      });

      malletTone(audioCtx, dest, {
        freq: 587.33,
        startTime: t + 0.042,
        duration: 0.22,
        peakGain: 0.16,
        overtoneGain: 0.18,
        malletTransient: 0,
      });
      malletTone(audioCtx, dest, {
        freq: 880.0,
        startTime: t + 0.064,
        duration: 0.19,
        peakGain: 0.065,
        overtoneGain: 0.1,
        malletTransient: 0,
      });
    });
  },

  // 5. Subtle crisp cardstock flip (revealing or stepping a flashcard)
  cardFlip() {
    play('cardFlip', 60, (audioCtx, t, dest) => {
      const shift = jitter(0.03);
      noiseBurst(audioCtx, dest, {
        startTime: t,
        duration: 0.048,
        attack: 0.006,
        peakGain: 0.17,
        filterType: 'bandpass',
        freqStart: 2150 * shift,
        freqEnd: 1250 * shift,
        q: 1.35,
      });

      const osc = audioCtx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(460 * shift, t + 0.01);
      osc.frequency.exponentialRampToValueAtTime(240 * shift, t + 0.04);

      const lp = audioCtx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(1050, t + 0.01);

      const env = audioCtx.createGain();
      env.gain.setValueAtTime(0.0001, t + 0.01);
      env.gain.linearRampToValueAtTime(0.14, t + 0.014);
      env.gain.exponentialRampToValueAtTime(0.0001, t + 0.055);

      osc.connect(lp);
      lp.connect(env);
      env.connect(dest);
      osc.start(t + 0.01);
      osc.stop(t + 0.065);
    });
  },

  // 6. Warm 2-note major-third marimba/kalimba bloom (drill right, "Lembrei", card saved)
  correct() {
    play('correct', 90, (audioCtx, t, dest) => {
      malletTone(audioCtx, dest, {
        freq: 587.33,
        startTime: t,
        duration: 0.26,
        peakGain: 0.21,
        overtoneGain: 0.24,
        malletTransient: 0.032,
      });
      malletTone(audioCtx, dest, {
        freq: 739.99,
        startTime: t + 0.076,
        duration: 0.36,
        peakGain: 0.24,
        overtoneGain: 0.2,
        malletTransient: 0.028,
      });
      malletTone(audioCtx, dest, {
        freq: 293.66,
        startTime: t + 0.076,
        duration: 0.34,
        peakGain: 0.075,
        overtoneGain: 0.08,
        malletTransient: 0,
      });
    });
  },

  // 7. Gentle low muted wood thud (wrong drill or "Rever", respectful and calm)
  softMiss() {
    play('softMiss', 90, (audioCtx, t, dest) => {
      noiseBurst(audioCtx, dest, {
        startTime: t,
        duration: 0.022,
        attack: 0.003,
        peakGain: 0.1,
        filterType: 'lowpass',
        freqStart: 420,
        q: 0.8,
      });

      const osc = audioCtx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(246.94, t);
      osc.frequency.exponentialRampToValueAtTime(215.0, t + 0.095);

      const lp = audioCtx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(620, t);

      const env = audioCtx.createGain();
      env.gain.setValueAtTime(0.0001, t);
      env.gain.linearRampToValueAtTime(0.24, t + 0.006);
      env.gain.exponentialRampToValueAtTime(0.0001, t + 0.145);

      osc.connect(lp);
      lp.connect(env);
      env.connect(dest);
      osc.start(t);
      osc.stop(t + 0.16);

      const sub = audioCtx.createOscillator();
      sub.type = 'sine';
      sub.frequency.setValueAtTime(146.83, t + 0.012);

      const subEnv = audioCtx.createGain();
      subEnv.gain.setValueAtTime(0.0001, t + 0.012);
      subEnv.gain.linearRampToValueAtTime(0.14, t + 0.022);
      subEnv.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);

      sub.connect(subEnv);
      subEnv.connect(dest);
      sub.start(t + 0.012);
      sub.stop(t + 0.175);
    });
  },

  // 8. Serene warm 3-note pentatonic harp/marimba resolution (chapter done or Review queue finished)
  chapterDone() {
    play('chapterDone', 240, (audioCtx, t, dest) => {
      malletTone(audioCtx, dest, {
        freq: 293.66,
        startTime: t,
        duration: 0.48,
        peakGain: 0.19,
        overtoneGain: 0.22,
        malletTransient: 0.025,
      });
      malletTone(audioCtx, dest, {
        freq: 369.99,
        startTime: t + 0.105,
        duration: 0.50,
        peakGain: 0.20,
        overtoneGain: 0.20,
        malletTransient: 0.024,
      });
      malletTone(audioCtx, dest, {
        freq: 440.00,
        startTime: t + 0.215,
        duration: 0.58,
        peakGain: 0.21,
        overtoneGain: 0.18,
        malletTransient: 0.022,
      });
      malletTone(audioCtx, dest, {
        freq: 587.33,
        startTime: t + 0.305,
        duration: 0.72,
        peakGain: 0.16,
        overtoneGain: 0.14,
        malletTransient: 0.015,
      });
    });
  },
};
