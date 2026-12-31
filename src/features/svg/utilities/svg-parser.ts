import type { BackgroundPattern, Stroke, StrokeStyle } from '../types';

import { decodePoints } from './points';

export type ParsedDocument = {
  strokes: Stroke[];
  /** Background pattern parsed from `data-background` on the root <svg> element. */
  backgroundPattern: BackgroundPattern;
};

/** A stroke as it is in the file, which is also how the native canvas takes it. */
export type PackedStroke = Omit<Stroke, 'points'> & { points: string };

export type PackedDocument = Omit<ParsedDocument, 'strokes'> & { strokes: PackedStroke[] };

/** Parse an SVG document string back into strokes and metadata, see readPackedDocument. */
export function parseSvgDocument(svg: string): ParsedDocument {
  const { strokes, backgroundPattern } = readPackedDocument(svg);
  return { strokes: unpackStrokes(strokes), backgroundPattern };
}

/** Decodes the points. Strokes without valid points are left out, here and by the native canvas. */
export function unpackStrokes(packed: PackedStroke[]): Stroke[] {
  return packed
    .map((stroke) => ({ ...stroke, points: decodePoints(stroke.points) }))
    .filter((stroke) => stroke.points.length > 0);
}

/**
 * Find the strokes and the metadata of an SVG document string, without decoding the points.
 *
 * Constraint: this parser only handles SVG produced by our own svg-serializer.
 * It uses regex to extract self-closing <path .../> elements. This will break
 * on arbitrary SVG (multi-line elements, non-self-closing paths, etc.).
 *
 * Extracts data-points attributes from <path> elements — these are the source
 * of truth. The `d` attribute (rendered path) is ignored; strokes are
 * reconstructed entirely from data-points.
 *
 * Also extracts stroke color and width from the path attributes.
 * Falls back to defaults (#000000, 3) if not present.
 *
 * Extracts `data-background` from the root <svg> element for background
 * pattern metadata (e.g., "dotted"). Defaults to "blank".
 *
 * Returns empty strokes array and "blank" background for invalid/empty SVG.
 */
export function readPackedDocument(svg: string): PackedDocument {
  const strokes: PackedStroke[] = [];

  const bgMatch = /data-background="([^"]*)"/.exec(svg);
  const backgroundPattern: BackgroundPattern =
    bgMatch && bgMatch[1] === 'dotted' ? bgMatch[1] : 'blank';

  const pathRegex = /<path\s([^>]*?)\/>/g;

  for (let pathMatch = pathRegex.exec(svg); pathMatch !== null; pathMatch = pathRegex.exec(svg)) {
    const attrs = pathMatch[1];

    // Extract data-points attribute — this is the source of truth
    const dataPointsMatch = /data-points="([^"]*)"/.exec(attrs);
    if (!dataPointsMatch) continue; // skip paths without data-points

    const colorMatch = /\sstroke="([^"]*)"/.exec(attrs);
    const color = colorMatch ? colorMatch[1] : '#000000';

    const widthMatch = /stroke-width="([^"]*)"/.exec(attrs);
    const width = widthMatch ? Number(widthMatch[1]) : 3;

    // Extract stroke style — only set when explicitly present (default is pencil/undefined).
    const styleMatch = /data-style="([^"]*)"/.exec(attrs);
    const style: StrokeStyle | undefined =
      styleMatch && (styleMatch[1] === 'fountain' || styleMatch[1] === 'marker')
        ? styleMatch[1]
        : undefined;

    strokes.push({ points: dataPointsMatch[1], color, width, ...(style && { style }) });
  }

  return { strokes, backgroundPattern };
}
