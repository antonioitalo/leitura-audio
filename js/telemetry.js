// Smart Reading & Listening Telemetry (active reading time, listening time, PPM speed, streak)

const IDLE_TIMEOUT_MS = 90_000;
const TICK_MS = 10_000;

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
  constructor({ gistSync, isReading, isListening, getReaderWords }) {
    this.gistSync = gistSync;
    this.isReading = isReading;
    this.isListening = isListening;
    this.getReaderWords = getReaderWords;

    this.lastActivityAt = Date.now();
    this.lastTickAt = Date.now();
    this.readSessionSec = 0;
    this.readSessionWordsStart = null;
    this.timer = null;

    const touch = () => { this.lastActivityAt = Date.now(); };
    if (typeof document !== 'undefined') {
      ['pointerdown', 'scroll', 'keydown', 'wheel'].forEach(ev =>
        document.addEventListener(ev, touch, { passive: true, capture: true })
      );
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) this.flush();
        else { this.lastActivityAt = Date.now(); this.lastTickAt = Date.now(); }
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
    this.readSessionWordsStart = this.getReaderWords?.() ?? null;
  }

  onReaderClose() {
    this.tick();
    this.flushSpeedSample();
    this.readSessionSec = 0;
    this.readSessionWordsStart = null;
  }

  flushSpeedSample() {
    if (this.readSessionSec < 30 || this.readSessionWordsStart == null) return;
    const endWords = this.getReaderWords?.();
    if (endWords == null) return;
    const deltaWords = endWords - this.readSessionWordsStart;
    if (deltaWords < 40) return;
    const wpm = Math.round(deltaWords / (this.readSessionSec / 60));
    // Clamp realistic human reading speed so fast scrolling never corrupts PPM
    if (wpm >= 80 && wpm <= 650) {
      this.gistSync.recordReadingSpeed(wpm, deltaWords);
    }
    this.readSessionSec = 0;
    this.readSessionWordsStart = endWords;
  }

  tick() {
    const now = Date.now();
    const elapsedSec = Math.min(20, Math.max(0, Math.round((now - this.lastTickAt) / 1000)));
    this.lastTickAt = now;
    if (elapsedSec <= 0) return;

    const listening = Boolean(this.isListening?.());
    const readingActive = Boolean(this.isReading?.()) && !document.hidden && (now - this.lastActivityAt <= IDLE_TIMEOUT_MS);

    if (readingActive) {
      this.readSessionSec += elapsedSec;
      this.gistSync.addStudyTime({ readSec: elapsedSec });
      if (this.readSessionSec >= 60) this.flushSpeedSample();
    }
    if (listening) {
      this.gistSync.addStudyTime({ listenSec: elapsedSec });
    }
  }

  flush() {
    this.tick();
    this.flushSpeedSample();
  }
}
