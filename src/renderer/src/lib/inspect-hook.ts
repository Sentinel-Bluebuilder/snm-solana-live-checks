// ─── Screen inspection: the page side ───
// Main reaches these through `webContents.executeJavaScript` only (the control port lives in main and is off by
// default). They navigate and switch look; none reads a key, signs or changes a stored setting.
import { useApp, type Route } from '../store/app';
import { setLocale } from '../i18n';
import { LOCALES, type Locale } from '../i18n/config';

type InspectRoute = { name: string } & Record<string, unknown>;

/** Text nodes hidden for a screenshot, with what they said. */
const masked = new Map<Text, string>();

const frame = () => new Promise<void>(resolve => {
  let done = false;
  const finish = () => { if (!done) { done = true; resolve(); } };
  requestAnimationFrame(finish);
  // A window that is not drawing runs no animation frames: never wait on one longer than 500 ms.
  setTimeout(finish, 500);
});

/**
 * Resolves when no app read is pending, fonts are loaded and the page structure has not changed for two frames.
 * Text and attribute changes count only in the first 1.5 s: clocks, "x s ago" and charts tick for ever.
 * `quiet` says whether everything was still at the end. `readyMs` = from `since` (default: the call) to the first
 * check that found no read pending and no skeleton, after two frames: when a user sees the page's data.
 * Unlike `ms` it has no 1.5 s floor from ticking clocks, so it is the number a page-speed limit is held to.
 */
async function settle(timeoutMs = 10_000, since?: number): Promise<{ settled: boolean; quiet: boolean; ms: number; readyMs: number | null }> {
  const started = performance.now();
  let readyAt: number | null = null;
  const readyMs = () => readyAt === null ? null : Math.round(readyAt - (since ?? started));
  let changed = performance.now();
  let ticked = performance.now();
  const observer = new MutationObserver(list => {
    const now = performance.now();
    ticked = now;
    if (now - started < 1500 || list.some(m => m.type === 'childList' && (m.addedNodes.length || m.removedNodes.length) &&
      [...m.addedNodes, ...m.removedNodes].some(n => n.nodeType === 1))) changed = now;
  });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  try {
    await document.fonts.ready;
    for (;;) {
      if (performance.now() - started > timeoutMs) return { settled: false, quiet: false, ms: Math.round(performance.now() - started), readyMs: readyMs() };
      const pending = window.api.inspect.pending();
      const mark = changed;
      await frame();
      await frame();
      const skeleton = !!document.querySelector('.er-skeleton, .skeleton, [aria-busy="true"]');
      if (readyAt === null && pending === 0 && window.api.inspect.pending() === 0 && !skeleton) readyAt = performance.now();
      // Page fades and slides end where a user sees them. A hidden window never advances them, so they are
      // finished here; endless ones (spinners, the globe) are left alone.
      finishAnimations();
      if (pending === 0 && window.api.inspect.pending() === 0 && mark === changed && !skeleton) {
        return { settled: true, quiet: performance.now() - ticked > 50, ms: Math.round(performance.now() - started), readyMs: readyMs() };
      }
      await new Promise(r => setTimeout(r, 30));
    }
  } finally {
    observer.disconnect();
  }
}

function finishAnimations(): void {
  for (const a of document.getAnimations()) {
    if (a.playState === 'finished' || a.effect?.getComputedTiming().iterations === Infinity) continue;
    try {
      a.finish();
    } catch (err) {
      console.warn('inspect: animation not finished', err);
    }
  }
}

function resolveRoute(route: InspectRoute): Route {
  if (route.name === 'node-details' && route.id === '$first') {
    const first = useApp.getState().nodes?.[0]?.id;
    if (!first) throw new Error('No node in the open data: the node page needs one (try ui.data normal).');
    return { ...route, id: first } as unknown as Route;
  }
  return route as unknown as Route;
}

function themeTo(theme: 'dark' | 'light') {
  document.documentElement.setAttribute('data-theme', theme);
  window.dispatchEvent(new Event('manager-theme-change'));
}

export function installInspectHook(): void {
  const hook = {
    async open(route: InspectRoute, click?: { selector: string; index: number }) {
      const next = resolveRoute(route);
      const wanted = JSON.stringify(next);
      // A page reads its tab when it opens: leave it first so the new tab is the one shown.
      if (useApp.getState().route.name === next.name) {
        useApp.getState().navigate({ name: next.name === 'help' ? 'settings' : 'help' } as Route);
        await frame();
      }
      const navigated = performance.now();
      useApp.getState().navigate(next);
      // The router must hold the page asked for before anything is measured.
      for (let i = 0; i < 100 && JSON.stringify(useApp.getState().route) !== wanted; i++) await frame();
      let result = await settle(10_000, navigated);
      if (click) {
        const button = document.querySelectorAll<HTMLElement>(click.selector)[click.index];
        if (!button) throw new Error(`Tab ${click.index + 1} not found in ${click.selector}`);
        const clicked = performance.now();
        button.click();
        result = await settle(10_000, clicked);
      }
      const shown = useApp.getState().route;
      const active = document.querySelector('nav [aria-current="page"], aside [aria-current="page"], .nav-item.active, .nav-item.is-active');
      return { ...result, route: shown, shown: shown.name, sidebar: active?.textContent?.trim() ?? null, matches: shown.name === next.name };
    },
    settle,
    theme(theme: 'dark' | 'light') {
      if (theme !== 'dark' && theme !== 'light') throw new Error('Theme is dark or light.');
      // Inspection only: the look changes for this page; the saved choice stays as the user left it.
      themeTo(theme);
      return settle();
    },
    async language(code: string) {
      if (!LOCALES.some(l => l.code === code)) throw new Error(`Unknown language ${code}. Known: ${LOCALES.map(l => l.code).join(', ')}`);
      await setLocale(code as Locale);
      return settle();
    },
    state() {
      const s = useApp.getState();
      return {
        route: s.route,
        nodes: s.nodes?.length ?? 0,
        wallet: !!s.wallet,
        theme: document.documentElement.getAttribute('data-theme'),
        language: document.documentElement.lang,
        dir: document.documentElement.dir || 'ltr',
        simulation: window.api.simulation.active,
      };
    },
    /** Boxes of every card, bar and table, for ui.switch. */
    layout() {
      const els = Array.from(document.querySelectorAll('main .card, main section, main table, main nav, main [role=tablist], main .tbl-pager, main header'));
      return els.map((el, i) => {
        const r = el.getBoundingClientRect();
        const cls = Array.from(el.classList).slice(0, 2).map(c => '.' + c).join('');
        return { selector: `${el.tagName.toLowerCase()}${cls}#${i}`, box: { x: r.left, y: r.top, width: r.width, height: r.height } };
      }).filter(e => e.box.width > 0 && e.box.height > 0);
    },
    rect(selector: string) {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`Nothing matches ${selector}`);
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    },
    focus(selector: string) {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) throw new Error(`Nothing matches ${selector}`);
      el.focus({ focusVisible: true } as FocusOptions);
      return document.activeElement === el;
    },
    /** Hide wallet and node addresses (base58, 32+ chars) before a screenshot. Returns how many were masked. */
    mask(on: boolean) {
      for (const [node, original] of masked) node.textContent = original;
      masked.clear();
      if (!on) return 0;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const re = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;
      const hits: Text[] = [];
      while (walker.nextNode()) {
        const value = walker.currentNode.textContent ?? '';
        re.lastIndex = 0;
        if (re.test(value)) hits.push(walker.currentNode as Text);
      }
      for (const node of hits) {
        masked.set(node, node.textContent ?? '');
        node.textContent = (node.textContent ?? '').replace(re, m => m.slice(0, 4) + '…••••');
      }
      return hits.length;
    },
  };
  (window as unknown as { __nmInspect: typeof hook }).__nmInspect = hook;
  void openBootRoute();
}

// ─── Boot route: /inspect/<page>[/<tab>][?state=<simulation state>] ───
// Frontend God Mode loads and reloads screens by address. When the page is served from the dev origin under
// /inspect/, the app opens that screen once it has started. Nothing happens for any other address.

export interface BootRoute { page: string; tab?: string; state?: string }

/** Reads the screen asked for by the address, or null when the address asks for none. */
export function parseBootRoute(pathname: string, search: string): BootRoute | null {
  const m = /^\/inspect\/([\w-]+)(?:\/([\w-]+))?\/?$/.exec(pathname);
  if (!m) return null;
  const state = new URLSearchParams(search).get('state') ?? undefined;
  return { page: m[1], ...(m[2] ? { tab: m[2] } : {}), ...(state ? { state } : {}) };
}

async function until(test: () => boolean, ms: number): Promise<boolean> {
  const end = performance.now() + ms;
  while (!test()) {
    if (performance.now() > end) return false;
    await new Promise(r => setTimeout(r, 50));
  }
  return true;
}

async function openBootRoute() {
  const asked = parseBootRoute(location.pathname, location.search);
  if (!asked) return;
  try {
    const { INSPECT_PAGES } = await import('../../../shared/inspect');
    const page = INSPECT_PAGES.find(p => p.id === asked.page && p.openable);
    const tab = asked.tab ? page?.tabs.find(t => t.id === asked.tab) : undefined;
    if (!page || (asked.tab && !tab)) { console.warn('[inspect] unknown boot route', asked); return; }
    if (!(await until(() => useApp.getState().walletBootstrapped, 20_000))) { console.warn('[inspect] app did not start in 20 s'); return; }
    const needsNode = asked.state || JSON.stringify(page.route).includes('$first');
    if (needsNode && !(await until(() => (useApp.getState().nodes?.length ?? 0) > 0, 15_000))) {
      console.warn('[inspect] no node in the open data for', asked);
      return;
    }
    if (asked.state) {
      if (!window.api.simulation.active) { console.warn('[inspect] node states need the simulation data'); return; }
      const first = useApp.getState().nodes?.[0]?.id;
      await window.api.simulation.setNodeState(first as string, asked.state as never);
    }
    // Open the page and tab, then mark at once. No settle here: how the page then loads its data is what a
    // page audit measures, so the boot route must not wait it out first (hook.open settles; this does not).
    const next = resolveRoute({ ...page.route, ...(tab?.route ?? {}) } as InspectRoute);
    const wanted = JSON.stringify(next);
    useApp.getState().navigate(next);
    if (!(await until(() => JSON.stringify(useApp.getState().route) === wanted, 5_000))) {
      console.warn('[inspect] the router did not take the boot route', asked);
      return;
    }
    if (tab?.click) {
      const { selector, index } = tab.click;
      if (!(await until(() => !!document.querySelectorAll<HTMLElement>(selector)[index], 10_000))) {
        console.warn('[inspect] tab not found for', asked);
        return;
      }
      document.querySelectorAll<HTMLElement>(selector)[index].click();
      await frame();
    }
    const root = document.documentElement;
    root.dataset.inspectRoute = `${asked.page}/${asked.tab ?? ''}${asked.state ? '?' + asked.state : ''}`;
    root.dataset.inspectOpenedMs = String(Math.round(performance.now()));
  } catch (err) {
    console.warn('[inspect] boot route failed', asked, err);
  }
}
