import { describe, expect, it } from 'vitest';
import { fromDisplay, toDisplay } from '../src/cropOverlay';
import type { Rotation } from '../src/types';

const points = [
  { x: 0.1, y: 0.2 },
  { x: 0.9, y: 0.2 },
  { x: 0.9, y: 0.8 },
  { x: 0.1, y: 0.8 },
];

describe('crop overlay rotation mapping', () => {
  for (const rotation of [0, 90, 180, 270] as Rotation[]) {
    it(`round-trips corners at ${rotation} degrees`, () => {
      for (const p of points) {
        const back = fromDisplay(toDisplay(p, rotation), rotation);
        expect(back.x).toBeCloseTo(p.x);
        expect(back.y).toBeCloseTo(p.y);
      }
    });
  }

  it('maps the source top-left corner to the rotated top-right at 90 degrees', () => {
    expect(toDisplay({ x: 0, y: 0 }, 90)).toEqual({ x: 1, y: 0 });
  });
});
