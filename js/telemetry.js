// Smart Reading & Listening Telemetry (active reading time, listening time, PPM speed, streak)

const IDLE_TIMEOUT_MS = 45_000;
const TICK_MS = 10_000;
const REMOTE_PUSH_INTERVAL_MS = 180_000;

export function todayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatStudyTime(totalSec = 0) {
  const sec = Math.max(0, Math.round(Number(totalSec) || 0));
  if (sec < 60) return `${sec} s`;
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
}

export function computeStreak(dailyMap = {}, now = new Date()) {
  const active = new Set(
    Object.entries(dailyMap || {})
      .filter(([, v]) => (Number(v?.readSec) || 0) >= 30 || (Number(v?.listenSec) || 0) >= 30 || (Number(v?.cardsReviewed) || 0) >= 1)
      .map(([k]) => k)
  );
  let streak = 0;
  const cursor = new Date(now);
  if (!active.has(todayKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  while (active.has(todayKey(cursor))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

export function last7DaysActivity(dailyMap = {}, now = new Date()) {
  const out = [];
  const weekdays = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const key = todayKey(d);
    const rec = dailyMap?.[key] || {};
    out.push({
      key,
      label: weekdays[d.getDay()],
      readSec: Number(rec.readSec) || 0,
      listenSec: Number(rec.listenSec) || 0,
      totalSec: (Number(rec.readSec) || 0) + (Number(rec.listenSec) || 0),
    });
  }
  return out;
}

export class ReadingTelemetry {
  constructor({ gistSync, isReading, isListening, isModalOpen, getReaderWords, externalListening = false }) {
    this.gistSync = gistSync;
    this.isReading = isReading;
    this.isListening = isListening;
    this.isModalOpen = isModalOpen;
    this.getReaderWords = getReaderWords;
    this.externalListening = externalListening;

    this.lastActivityAt = Date.now();
    this.lastTickAt = Date.now();
    this.lastRemoteSyncAt = Date.now();
    this.readSessionSec = 0;
    this.readSessionWordsStart = null;
    this.lastObservedWords = null;
    this.timer = null;

    const touch = () => { this.lastActivityAt = Date.now(); };
    if (typeof document !== 'undefined') {
      ['pointerdown', 'scroll', 'keydown', 'wheel'].forEach(ev =>
        document.addEventListener(ev, touch, { passive: true, capture: true })
      );
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) this.flush({ pushRemote: true });
        else { this.lastActivityAt = Date.now(); this.lastTickAt = Date.now(); }
      });
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', () => this.flush({ pushRemote: false }));
      window.addEventListener('focus', () => {
        this.lastActivityAt = Date.now();
        this.lastTickAt = Date.now();
      });
    }
  }

  start() {
    if (this.timer) return;
    this.lastTickAt = Date.now();
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  onReaderOpen() {
    this.lastActivityAt = Date.now();
    this.lastTickAt = Date.now();
    this.readSessionSec = 0;
    const words = this.getReaderWords?.() ?? null;
    this.readSessionWordsStart = words;
    this.lastObservedWords = words;
  }

  onReaderClose() {
    this.tick();
    this.flushSpeedSample();
    this.readSessionSec = 0;
    this.readSessionWordsStart = null;
    this.lastObservedWords = null;
    if (this.gistSync?.dirty) this.gistSync.scheduleSync(1500);
  }

  // Real wall-clock listening seconds fed directly from player.js (works even with screen locked)
  addListenSeconds(sec) {
    const clean = Math.max(0, Math.round(Number(sec) || 0));
    if (clean <= 0) return;
    const now = Date.now();
    const shouldPush = now - this.lastRemoteSyncAt >= REMOTE_PUSH_INTERVAL_MS;
    if (shouldPush) this.lastRemoteSyncAt = now;
    this.gistSync.addStudyTime({ listenSec: clean }, new Date(), { deferPush: !shouldPush });
  }

  flushSpeedSample() {
    if (this.readSessionSec < 30 || this.readSessionWordsStart == null) return;
    const endWords = this.getReaderWords?.();
    if (endWords == null) return;
    const deltaWords = endWords - this.readSessionWordsStart;
    if (deltaWords < 0) {
      // User scrolled backwards: reset baseline instead of letting time pile up
      this.readSessionSec = 0;
      this.readSessionWordsStart = endWords;
      this.lastObservedWords = endWords;
      return;
    }
    if (deltaWords < 40) return;
    const wpm = Math.round(deltaWords / (this.readSessionSec / 60));
    if (wpm >= 80 && wpm <= 650) {
      this.gistSync.recordReadingSpeed(wpm, deltaWords);
    }
    this.readSessionSec = 0;
    this.readSessionWordsStart = endWords;
    this.lastObservedWords = endWords;
  }

  tick() {
    const now = Date.now();
    const elapsedSec = Math.min(20, Math.max(0, Math.round((now - this.lastTickAt) / 1000)));
    this.lastTickAt = now;
    if (elapsedSec <= 0) return;

    const listening = Boolean(this.isListening?.());
    const hasFocus = typeof document === 'undefined' || typeof document.hasFocus !== 'function' ? true : document.hasFocus();
    const modalOpen = Boolean(this.isModalOpen?.());
    const readingActive = Boolean(this.isReading?.())
      && !modalOpen
      && (typeof document === 'undefined' || !document.hidden)
      && hasFocus
      && (now - this.lastActivityAt <= IDLE_TIMEOUT_MS);

    const shouldPush = now - this.lastRemoteSyncAt >= REMOTE_PUSH_INTERVAL_MS;

    if (readingActive) {
      const currentWords = this.getReaderWords?.();
      if (currentWords != null) {
        if (this.readSessionWordsStart == null) {
          this.readSessionWordsStart = currentWords;
          this.lastObservedWords = currentWords;
        } else if (this.lastObservedWords != null && Math.abs(currentWords - this.lastObservedWords) > 250) {
          // Large non-continuous jump (scrubbing/skimming): reset baseline so PPM stays accurate
          this.readSessionSec = 0;
          this.readSessionWordsStart = currentWords;
        }
        this.lastObservedWords = currentWords;
      }

      this.readSessionSec += elapsedSec;
      this.gistSync.addStudyTime({ readSec: elapsedSec }, new Date(), { deferPush: !shouldPush });
      if (shouldPush) this.lastRemoteSyncAt = now;
      if (this.readSessionSec >= 60) this.flushSpeedSample();
    }

    if (listening && !this.externalListening) {
      this.gistSync.addStudyTime({ listenSec: elapsedSec }, new Date(), { deferPush: !shouldPush });
      if (shouldPush) this.lastRemoteSyncAt = now;
    }
  }

  flush({ pushRemote = false } = {}) {
    this.tick();
    this.flushSpeedSample();
    if (pushRemote && this.gistSync?.dirty) {
      this.lastRemoteSyncAt = Date.now();
      this.gistSync.scheduleSync(400);
    }
  }
}
