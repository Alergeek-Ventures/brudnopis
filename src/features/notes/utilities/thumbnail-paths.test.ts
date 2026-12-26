import { describe, expect, it, vi } from 'vitest';
import type { Stroke, StrokeStyle } from '@/features/svg/types';

// '@/' does not resolve in tests.
(vi.doMock as unknown as (...args: [string, () => unknown, { virtual: true }]) => void)(
  '@/features/svg/utilities/svg-serializer',
  () => import('../../svg/utilities/svg-serializer'),
  { virtual: true },
);
const { thumbnailPaths } = await import('./thumbnail-paths');

const stroke = (x: number, color: string, width: number, style?: StrokeStyle): Stroke => ({
  points: [
    { x, y: 0, pressure: 1, t: 0 },
    { x, y: 9, pressure: 1, t: 1 },
  ],
  color,
  width,
  ...(style && { style }),
});

describe('thumbnailPaths', () => {
  it('joins strokes of one color and width that follow each other', () => {
    const paths = thumbnailPaths([
      stroke(1, '#000', 3),
      stroke(2, '#000', 3, 'fountain'),
      stroke(3, '#000', 5),
      stroke(4, '#F00', 5),
    ]);
    expect(paths).toEqual([
      { d: 'M1,0L1,9M2,0L2,9', color: '#000', width: 3, opacity: 1 },
      { d: 'M3,0L3,9', color: '#000', width: 5, opacity: 1 },
      { d: 'M4,0L4,9', color: '#F00', width: 5, opacity: 1 },
    ]);
  });

  it('keeps what covers what when a color comes back later', () => {
    const paths = thumbnailPaths([
      stroke(1, '#000', 3),
      stroke(2, '#F00', 3),
      stroke(3, '#000', 3),
    ]);
    expect(paths.map((path) => path.color)).toEqual(['#000', '#F00', '#000']);
  });

  it('keeps marker strokes apart, so overlaps still get darker', () => {
    const paths = thumbnailPaths([
      stroke(1, '#FF0', 25),
      stroke(2, '#FF0', 25, 'marker'),
      stroke(3, '#FF0', 25, 'marker'),
      stroke(4, '#FF0', 25),
    ]);
    expect(paths.map((path) => path.opacity)).toEqual([1, 0.3, 0.3, 1]);
  });
});
