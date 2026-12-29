import { describe, expect, it } from 'vitest';

import { isStrokeNearToolbar } from './stroke-near-toolbar';

// In pixels at 2 px per dp: 1000..1200 × 100..200, and 48 px more on each side counts as near.
const rect = { x: 500, y: 50, width: 100, height: 50 };
const isNear = (points: string) => isStrokeNearToolbar(points, rect, 2);

describe('isStrokeNearToolbar', () => {
  it('is true for a stroke that runs under the toolbar', () => {
    expect(isNear('800,150,1.00,0;1100,150,1.00,8;1300,150,1.00,16')).toBe(true);
  });

  it('is true for a stroke that only comes close, from any side', () => {
    expect(isNear('900,150,1.00,0;952,150,1.00,8')).toBe(true);
    expect(isNear('1248,150,1.00,0')).toBe(true);
    expect(isNear('1100,52,1.00,0')).toBe(true);
    expect(isNear('1100,248,1.00,0')).toBe(true);
  });

  it('is false for a stroke that stays away', () => {
    expect(isNear('100,150,1.00,0;951,150,1.00,8')).toBe(false);
    expect(isNear('1100,249,1.00,0;1100,900,1.00,8')).toBe(false);
  });
});
