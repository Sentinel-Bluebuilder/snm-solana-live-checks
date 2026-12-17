import { describe, expect, it } from 'vitest';
import { IDLE_WAIT_MS, hexToRgb, nextFrameWait, stampDot } from '../../src/renderer/src/screens/overview/globe-draw';

const still = { visible: true, focused: true, reduced: false, opening: false, handled: false, settling: false };

describe('when the globe draws its next frame', () => {
  it('turns at about 30 frames a second, not at every screen refresh', () => {
    expect(nextFrameWait(still)).toBe(IDLE_WAIT_MS);
    expect(IDLE_WAIT_MS).toBeGreaterThan(1000 / 60);
  });

  it('draws nothing while hidden, whatever else goes on', () => {
    expect(nextFrameWait({ ...still, visible: false, opening: true, handled: true, settling: true })).toBeNull();
  });

  it('stops while another window is in use, and for people who asked for less motion', () => {
    expect(nextFrameWait({ ...still, focused: false })).toBeNull();
    expect(nextFrameWait({ ...still, reduced: true })).toBeNull();
  });

  it('opens and follows the hand at every refresh, and finishes easing back before it stops', () => {
    expect(nextFrameWait({ ...still, focused: false, opening: true })).toBe(0);
    expect(nextFrameWait({ ...still, reduced: true, handled: true })).toBe(0);
    expect(nextFrameWait({ ...still, focused: false, settling: true })).toBe(IDLE_WAIT_MS);
  });
});

describe('stampDot', () => {
  const image = (width = 9, height = 9) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) });
  const at = (img: ReturnType<typeof image>, x: number, y: number) =>
    [...img.data.slice((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];

  it('fills the middle, softens the edge and leaves the rest clear', () => {
    const img = image();
    stampDot(img, 4.5, 4.5, 1.2, hexToRgb('#a8d3ef'));
    expect(at(img, 4, 4)).toEqual([168, 211, 239, 255]);
    expect(at(img, 5, 5)[3]).toBeGreaterThan(0);
    expect(at(img, 5, 5)[3]).toBeLessThan(255);
    expect(at(img, 7, 4)[3]).toBe(0);
  });

  it('keeps a bright dot over a faint one, in either order', () => {
    for (const faintFirst of [true, false]) {
      const img = image();
      const faint = () => stampDot(img, 4.5, 4.5, 1, [1, 2, 3], 0.07);
      if (faintFirst) faint();
      stampDot(img, 4.5, 4.5, 1, [200, 201, 202]);
      if (!faintFirst) faint();
      expect(at(img, 4, 4)).toEqual([200, 201, 202, 255]);
    }
  });

  it('does not wrap a dot at the edge to the other side', () => {
    const img = image();
    stampDot(img, 9, 4.5, 1.5, [9, 9, 9]);
    expect(at(img, 8, 4)[3]).toBeGreaterThan(0);
    for (let y = 0; y < 9; y++) expect(at(img, 0, y)[3]).toBe(0);
    stampDot(img, -20, -20, 1.5, [9, 9, 9]);
    expect(at(img, 0, 0)[3]).toBe(0);
  });
});
