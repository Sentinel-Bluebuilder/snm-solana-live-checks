const NODE_NAME = '.node-name-label';
const ROW_TEXT = `${NODE_NAME}, .row-text, tbody .tbl-line, tbody .tbl-sub`;
const NAME_REVEALED = 'data-name-revealed';
const START_DELAY_MS = 350;
const PIXELS_PER_MS = 0.045;

/** Reveal clipped row text without moving the row, icons, or action buttons. */
export function installRowTextScroll(): () => void {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let active: HTMLElement | null = null;
  let frame = 0;

  function reset() {
    cancelAnimationFrame(frame);
    if (active) {
      active.scrollLeft = 0;
      active.removeAttribute(NAME_REVEALED);
    }
    active = null;
  }

  function start(label: HTMLElement) {
    if (label === active) return;
    const distance = label.scrollWidth - label.clientWidth;
    if (distance <= 1) return;
    reset();
    active = label;
    if (reducedMotion.matches) return;
    const direction = getComputedStyle(label).direction === 'rtl' ? -1 : 1;
    const startTime = performance.now() + START_DELAY_MS;
    let revealName = label.matches(NODE_NAME);

    function advance(now: number) {
      if (!label.isConnected) { reset(); return; }
      const offset = Math.max(0, Math.min(distance, (now - startTime) * PIXELS_PER_MS));
      if (revealName && offset > 0) {
        label.setAttribute(NAME_REVEALED, '');
        revealName = false;
      }
      label.scrollLeft = direction * offset;
      if (offset < distance) frame = requestAnimationFrame(advance);
    }
    frame = requestAnimationFrame(advance);
  }

  function enter(event: PointerEvent) {
    if (event.pointerType === 'touch' || !(event.target instanceof Element)) return;
    const label = event.target.closest<HTMLElement>(ROW_TEXT);
    if (label && !(event.relatedTarget instanceof Node && label.contains(event.relatedTarget))) start(label);
  }

  function leave(event: PointerEvent) {
    if (event.target instanceof Node && active?.contains(event.target) &&
        !(event.relatedTarget instanceof Node && active.contains(event.relatedTarget))) reset();
  }

  function focus(event: FocusEvent) {
    if (!(event.target instanceof HTMLElement) || !event.target.matches(':focus-visible')) return;
    const label = event.target.matches(ROW_TEXT) ? event.target :
      [...event.target.querySelectorAll<HTMLElement>(ROW_TEXT)].find(el => el.scrollWidth > el.clientWidth + 1);
    if (label) start(label);
  }

  function blur(event: FocusEvent) {
    if (event.target instanceof HTMLElement && active && event.target.contains(active)) reset();
  }

  function wheel(event: WheelEvent) {
    if (!(event.target instanceof Element) || (!event.shiftKey && Math.abs(event.deltaX) <= Math.abs(event.deltaY))) return;
    const label = event.target.closest<HTMLElement>(NODE_NAME);
    if (!label || label.scrollWidth <= label.clientWidth + 1) return;
    if (label !== active) reset();
    cancelAnimationFrame(frame);
    active = label;
    label.setAttribute(NAME_REVEALED, '');
  }

  document.addEventListener('pointerover', enter);
  document.addEventListener('pointerout', leave);
  document.addEventListener('focusin', focus);
  document.addEventListener('focusout', blur);
  document.addEventListener('wheel', wheel, { passive: true });
  window.addEventListener('blur', reset);
  window.addEventListener('resize', reset);
  reducedMotion.addEventListener('change', reset);

  return () => {
    reset();
    document.removeEventListener('pointerover', enter);
    document.removeEventListener('pointerout', leave);
    document.removeEventListener('focusin', focus);
    document.removeEventListener('focusout', blur);
    document.removeEventListener('wheel', wheel);
    window.removeEventListener('blur', reset);
    window.removeEventListener('resize', reset);
    reducedMotion.removeEventListener('change', reset);
  };
}
