// Tactile haptic feedback engine tuned for Samsung Galaxy S20 FE linear motor (Web Vibration API)
// Respects user setting (settings.haptics !== false) and prefers-reduced-motion.

let enabled = true;

function canVibrate() {
  if (!enabled) return false;
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return false;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return false;
  return true;
}

function pulse(pattern) {
  if (!canVibrate()) return;
  try { navigator.vibrate(pattern); } catch {}
}

export const haptics = {
  setEnabled(value) {
    enabled = value !== false;
  },
  isEnabled() {
    return enabled;
  },
  // Ultra-crisp 8ms tick for tab switch, pill toggle, theme swatch, or font step
  tap() {
    pulse(8);
  },
  // Clean 12ms confirmation for tapping a concept, footnote, or saving a highlight/bookmark
  select() {
    pulse(12);
  },
  // Rewarding double micro-pulse for right answer, "Lembrei", card saved, or chapter completed
  success() {
    pulse([12, 42, 18]);
  },
  // Gentle tactile nudge for wrong answer or "Rever"
  softWarn() {
    pulse([20, 32, 12]);
  },
  // Soft resistance tick for reaching start/end of a carousel or chapter
  boundary() {
    pulse([9, 32, 9]);
  },
};
