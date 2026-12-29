import type { ExcludeRect } from 'drawing-canvas';

import { decodePoints } from '../../svg/utilities/points';

/** About 4 mm on the Wave tablet, half a line of handwriting. */
const NEAR_DP = 24;

/**
 * Whether a stroke came close to the toolbar or ran under it.
 *
 * @param points packed points in pixels, as the canvas reports them
 * @param rect the visible part of the toolbar in dp, as React Native reports layout
 */
export function isStrokeNearToolbar(
  points: string,
  rect: ExcludeRect,
  pixelsPerDp: number,
): boolean {
  const left = (rect.x - NEAR_DP) * pixelsPerDp;
  const top = (rect.y - NEAR_DP) * pixelsPerDp;
  const right = (rect.x + rect.width + NEAR_DP) * pixelsPerDp;
  const bottom = (rect.y + rect.height + NEAR_DP) * pixelsPerDp;
  return decodePoints(points).some(
    ({ x, y }) => x >= left && x <= right && y >= top && y <= bottom,
  );
}
