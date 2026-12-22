// @vitest-environment happy-dom
// Chaos round windowDoubleSend (rc8-era run 50955600810): a lane profile is new, so the first-run welcome
// (Onboarding, [data-onboarding]) covers the window until someone presses Skip; deploys through the CLI add the
// node's recovery phrase sheet (div.fixed.inset-0.z-50) on top. The driver closes both as a person would, then clicks.
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script, no types
import { closeCovers } from '../e2e/campaign/chaos-menu.mjs';

const welcome = () => {
  const scrim = document.createElement('div');
  scrim.setAttribute('data-onboarding', '');
  scrim.className = 'ob-scrim no-drag';
  scrim.innerHTML = '<button class="btn btn-ghost">Skip</button><button class="btn btn-primary">Next</button>';
  scrim.querySelector('button')!.addEventListener('click', () => scrim.remove());
  document.body.append(scrim);
};
const sheet = () => {
  const s = document.createElement('div');
  s.className = 'fixed inset-0 z-50';
  s.innerHTML = '<input type="checkbox"><button>Continue</button>';
  s.querySelector('button')!.addEventListener('click', () => {
    if ((s.querySelector('input') as HTMLInputElement).checked) s.remove();
  });
  document.body.append(s);
};

describe('closeCovers', () => {
  it('presses Skip on the first-run welcome', () => {
    document.body.innerHTML = '';
    welcome();
    expect(closeCovers(document)).toBe('closed');
    expect(document.querySelector('[data-onboarding]')).toBeNull();
    expect(closeCovers(document)).toBe('none');
  });
  it('closes the phrase sheet first, then the welcome under it', () => {
    document.body.innerHTML = '';
    welcome();
    sheet();
    expect(closeCovers(document)).toBe('closed');
    expect(document.querySelector('div.fixed.inset-0.z-50')).toBeNull();
    expect(document.querySelector('[data-onboarding]')).not.toBeNull();
    expect(closeCovers(document)).toBe('closed');
    expect(closeCovers(document)).toBe('none');
  });
  it('names what it cannot close', () => {
    document.body.innerHTML = '<div data-onboarding><button>Next</button></div>';
    expect(closeCovers(document)).toBe('no Skip on the welcome');
  });
});
