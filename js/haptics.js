// Tactile haptic feedback engine tuned for Samsung Galaxy S20 FE linear motor.
// Prefers native AndroidHaptics (@JavascriptInterface -> View.performHapticFeedback) inside
// the Capacitor APK, falling back to Web Vibration API in mobile Chrome/PWA.
// Respects user setting (settings.haptics !== false) and prefers-reduced-motion.

let enabled = true;

function isAllowed() {
  if (!enabled) return false;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
    return false;
  }
  return true;
}

function getNativeBridge() {
  if (typeof window === 'undefined') return null;
  const bridge = window.AndroidHaptics;
  if (!bridge) return null;
  if (typeof bridge.trigger === 'function' || typeof bridge.tap === 'function') return bridge;
  return null;
}

function fire(kind, webPattern) {
  if (!isAllowed()) return;
  const native = getNativeBridge();
  if (native) {
    try {
      if (typeof native[kind] === 'function') {
        native[kind]();
      } else if (typeof native.trigger === 'function') {
        native.trigger(kind);
      }
      return;
    } catch {}
  }
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try { navigator.vibrate(webPattern); } catch {}
  }
}

export const haptics = {
  setEnabled(value) {
    enabled = value !== false;
  },
  isEnabled() {
    return enabled;
  },
  isNative() {
    return Boolean(getNativeBridge());
  },
  // Ultra-crisp tick (CLOCK_TICK / 8ms) for tab switch, pill toggle, theme swatch, or switch
  tap() {
    fire('tap', 8);
  },
  // Clean detent (CONTEXT_CLICK / 12ms) for tapping a concept, footnote, or saving a highlight/bookmark
  select() {
    fire('select', 12);
  },
  // Rewarding positive pulse (CONFIRM / double micro-pulse) for right answer, "Lembrei", card saved, or chapter completed
  success() {
    fire('success', [12, 42, 18]);
  },
  // Gentle negative nudge (REJECT / soft nudge) for wrong answer or "Rever"
  softWarn() {
    fire('softWarn', [20, 32, 12]);
  },
  // Tactile resistance tick (KEYBOARD_TAP / boundary pulse) for reaching start/end of a carousel
  boundary() {
    fire('boundary', [9, 32, 9]);
  },
};
