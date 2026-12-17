// ─── Is anyone at this window? ───

const AWAY_MS = 300_000;
let lastInput = Date.now();

for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'focus'] as const) {
  window.addEventListener(ev, () => void (lastInput = Date.now()), { capture: true, passive: true });
}

/** The window is hidden, or nobody has used it for 5 minutes: extra reads of a page can wait. */
export const isAway = (): boolean => document.hidden || Date.now() - lastInput >= AWAY_MS;
