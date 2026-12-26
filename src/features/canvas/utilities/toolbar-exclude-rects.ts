import type { ExcludeRect, PenBackend } from 'drawing-canvas';

type ToolbarLayout = {
  /** Bounds of the whole toolbar. Always the expanded size, even when it is collapsed. */
  toolbar: ExcludeRect | null;
  /** Bounds of the collapsed pill, relative to the toolbar. */
  pill: ExcludeRect | null;
  expanded: boolean;
};

/**
 * Areas of the canvas the pen must not write on: the part of the toolbar that is visible.
 *
 * The Onyx backend keeps getting the full toolbar bounds in both states, as it always has.
 */
export function toolbarExcludeRects(
  penBackend: PenBackend,
  { toolbar, pill, expanded }: ToolbarLayout,
): ExcludeRect[] | undefined {
  if (!toolbar) return undefined;
  if (penBackend === 'onyx' || expanded) return [toolbar];
  if (!pill) return undefined;
  return [{ ...pill, x: toolbar.x + pill.x, y: toolbar.y + pill.y }];
}
