import type { Stroke } from '@/features/svg/types';
import { pointsToPathD } from '@/features/svg/utilities/svg-serializer';

const MARKER_OPACITY = 0.3;

export type ThumbnailPath = {
  d: string;
  color: string;
  width: number;
  opacity: number;
};

/**
 * Few paths that look like one path per stroke. Every path is a native view, and
 * creating hundreds of them blocks the main thread.
 *
 * Only strokes that follow each other are joined, so a later stroke still covers an earlier one of
 * another color. Marker strokes stay apart: they are see-through and get darker where they
 * overlap, which one path would not show.
 */
export function thumbnailPaths(strokes: Stroke[]): ThumbnailPath[] {
  const paths: ThumbnailPath[] = [];
  for (const stroke of strokes) {
    const isMarker = stroke.style === 'marker';
    const d = pointsToPathD(stroke);
    const last = paths.at(-1);
    if (
      !isMarker &&
      last?.opacity === 1 &&
      last.color === stroke.color &&
      last.width === stroke.width
    ) {
      last.d += d;
    } else {
      paths.push({
        d,
        color: stroke.color,
        width: stroke.width,
        opacity: isMarker ? MARKER_OPACITY : 1,
      });
    }
  }
  return paths;
}
