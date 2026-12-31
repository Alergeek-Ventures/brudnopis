import { Dimensions, PixelRatio } from 'react-native';

import type { ThumbnailTile } from '@/features/storage/utilities/storage';
import { CANVAS_HEIGHT, CANVAS_WIDTH } from '@/types/canvas';

/** What the list takes from the width of the screen: its padding, the gaps, the borders of a card. */
const LIST_PADDING = 12;
const GAP = 8;
const BORDER = 1;
const COLUMNS = 4;

/** The size of a card in portrait, in pixels, so that a stored picture is shown there as it is. */
export function thumbnailTile(): ThumbnailTile {
  const screen = Dimensions.get('screen');
  const portrait = Math.min(screen.width, screen.height);
  const card = (portrait - 2 * LIST_PADDING - (COLUMNS - 1) * GAP) / COLUMNS - 2 * BORDER;
  const width = Math.round(card * PixelRatio.get());
  return {
    width,
    height: Math.round((width * CANVAS_HEIGHT) / CANVAS_WIDTH),
    scale: width / CANVAS_WIDTH,
  };
}
