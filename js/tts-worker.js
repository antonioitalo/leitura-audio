const KOKORO_CDN = 'https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js';
const KOKORO_MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const PIPER_CDN = 'https://cdn.jsdelivr.net/npm/@mintplex-labs/piper-tts-web@1.0.5/+esm';
const PIPER_WASM_PATHS = {
  onnxWasm: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.27.0/dist/',
  piperWasm: 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.wasm',
  piperData: 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.data',
};

let kokoroPromise = null;
let kokoroInstance = null;
let piperModPromise = null;
let piperMod = null;
const piperSessions = new Map();

let queue = Promise.resolve();
let cancelledBeforeGen = 0;
let lastProgressAt = 0;

function postProgress(engine, percent, status = 'loading', force = false) {
  const now = Date.now();
  if (!force && now - lastProgressAt < 120 && percent < 100) return;
  lastProgressAt = now;
  const pct = Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : 0;
  self.postMessage({ type: 'progress', engine, percent: pct, status });
}

async function ensureKokoro() {
  if (kokoroInstance) return kokoroInstance;
  if (!kokoroPromise) {
    kokoroPromise = (async () => {
      postProgress('kokoro', 2, 'loading', true);
      const mod = await import(KOKORO_CDN);
      const { KokoroTTS } = mod;
      const fileProgress = new Map();
      const tts = await KokoroTTS.from_pretrained(KOKORO_MODEL_ID, {
        dtype: 'q8',
        device: 'wasm',
        progress_callback: info => {
          if (!info) return;
          if (info.status === 'progress' && info.file) {
            const total = Number(info.total) || 0;
            const loaded = Number(info.loaded) || 0;
            if (total > 0) {
              fileProgress.set(info.file, { loaded, total });
              let sumLoaded = 0;
              let sumTotal = 0;
              for (const v of fileProgress.values()) {
                sumLoaded += v.loaded;
                sumTotal += v.total;
              }
              const pct = sumTotal > 0 ? (sumLoaded / sumTotal) * 100 : (Number(info.progress) || 0);
              postProgress('kokoro', Math.min(99, pct), 'downloading');
            } else if (Number.isFinite(info.progress)) {
              postProgress('kokoro', Math.min(99, info.progress), 'downloading');
            }
          }
        },
      });
      kokoroInstance = tts;
      postProgress('kokoro', 100, 'ready', true);
      return tts;
    })().catch(err => {
      kokoroPromise = null;
      throw err;
    });
  }
  return kokoroPromise;
}

async function ensurePiperModule() {
  if (piperMod) return piperMod;
  if (!piperModPromise) {
    piperModPromise = import(PIPER_CDN).then(mod => {
      piperMod = mod;
      return mod;
    }).catch(err => {
      piperModPromise = null;
      throw err;
    });
  }
  return piperModPromise;
}

async function ensurePiperVoice(voiceId) {
  const piper = await ensurePiperModule();
  if (piperSessions.has(voiceId)) return piperSessions.get(voiceId);
  const stored = await piper.stored().catch(() => []);
  const needsDl = !Array.isArray(stored) || !stored.includes(voiceId);
  if (needsDl) postProgress('piper', 2, 'downloading', true);
  const makeSession = () => new piper.TtsSession({
    voiceId,
    wasmPaths: PIPER_WASM_PATHS,
    progress: p => {
      if (!p) return;
      const total = Number(p.total) || 0;
      const loaded = Number(p.loaded) || 0;
      if (total > 0) postProgress('piper', Math.min(99, (loaded / total) * 100), 'downloading');
    },
  });
  let session = makeSession();
  try {
    await session.init();
  } catch (err) {
    // Recover from a truncated/corrupt OPFS entry from an interrupted previous download
    if (/protobuf|no graph|unexpected end|invalid/i.test(String(err?.message || err))) {
      await piper.remove(voiceId).catch(() => {});
      session = makeSession();
      await session.init();
    } else {
      throw err;
    }
  }
  piperSessions.set(voiceId, session);
  postProgress('piper', 100, 'ready', true);
  return session;
}

function enqueue(jobGen, fn) {
  const next = queue.then(async () => {
    if (jobGen != null && jobGen < cancelledBeforeGen) {
      return { cancelled: true };
    }
    return fn();
  });
  queue = next.catch(() => {});
  return next;
}

self.onmessage = async ev => {
  const msg = ev.data || {};
  const { id, cmd } = msg;

  if (cmd === 'cancel-queue') {
    cancelledBeforeGen = Number(msg.gen) || (cancelledBeforeGen + 1);
    return;
  }

  try {
    if (cmd === 'preload') {
      const { engine, voiceId } = msg;
      await enqueue(null, async () => {
        if (engine === 'kokoro') {
          await ensureKokoro();
        } else if (engine === 'piper') {
          await ensurePiperVoice(voiceId || 'pt_BR-faber-medium');
        } else {
          throw new Error(`Motor desconhecido: ${engine}`);
        }
      });
      self.postMessage({ id, ok: true, engine, voiceId });
      return;
    }

    if (cmd === 'synthesize') {
      const { engine, text, voiceId, speed = 1, gen } = msg;
      const clean = String(text || '').trim();
      if (!clean) {
        self.postMessage({ id, ok: false, error: 'Texto vazio' });
        return;
      }
      const res = await enqueue(gen, async () => {
        if (engine === 'kokoro') {
          const tts = await ensureKokoro();
          const raw = await tts.generate(clean, {
            voice: voiceId || 'af_heart',
            speed: Math.max(0.6, Math.min(1.6, Number(speed) || 1)),
          });
          const blob = await Promise.resolve(raw.toBlob());
          const buf = await blob.arrayBuffer();
          return { buf, mime: blob.type || 'audio/wav' };
        }
        if (engine === 'piper') {
          const vId = voiceId || 'pt_BR-faber-medium';
          const session = await ensurePiperVoice(vId);
          const blob = await session.predict(clean);
          const buf = await blob.arrayBuffer();
          return { buf, mime: blob.type || 'audio/wav' };
        }
        throw new Error(`Motor desconhecido: ${engine}`);
      });

      if (res?.cancelled) {
        self.postMessage({ id, ok: false, cancelled: true });
        return;
      }
      self.postMessage({ id, ok: true, wav: res.buf, mime: res.mime }, [res.buf]);
      return;
    }

    if (cmd === 'status') {
      let piperStored = [];
      try {
        const piper = await ensurePiperModule();
        const list = await piper.stored();
        if (Array.isArray(list)) piperStored = list;
      } catch {}
      self.postMessage({
        id,
        ok: true,
        kokoroLoaded: Boolean(kokoroInstance),
        piperLoaded: Boolean(piperMod),
        piperStored,
      });
      return;
    }

    if (cmd === 'clear') {
      await enqueue(null, async () => {
        try {
          const piper = await ensurePiperModule();
          await piper.flush();
        } catch {}
        if ('caches' in self) {
          try {
            const keys = await self.caches.keys();
            for (const k of keys) {
              if (/transformers/i.test(k)) {
                const c = await self.caches.open(k);
                const reqs = await c.keys();
                for (const r of reqs) {
                  if (/kokoro/i.test(r.url)) await c.delete(r);
                }
              }
            }
          } catch {}
        }
        kokoroInstance = null;
        kokoroPromise = null;
        piperSessions.clear();
      });
      self.postMessage({ id, ok: true });
      return;
    }

    self.postMessage({ id, ok: false, error: `Comando inválido: ${cmd}` });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
