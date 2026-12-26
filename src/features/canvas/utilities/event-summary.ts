// biome-ignore lint/suspicious/noExplicitAny: XState also reports its internal events here
type InspectedEvent = { type: string } & Record<string, any>;

/**
 * One event as text for the debug log: its name and counts, never its content.
 * Strokes are what the user wrote, and URIs name their folders.
 */
export function eventSummary(event: InspectedEvent): string {
  if (event.type === 'STROKE_END') return `STROKE_END points=${event.points.split(';').length}`;
  if (event.type === 'ERASE_END') return `ERASE_END strokes=${event.indices.length}`;
  return event.type;
}
