import { describe, expect, it } from 'vitest';

import { eventSummary } from './event-summary';

describe('eventSummary', () => {
  it('counts the points of a stroke instead of printing them', () => {
    expect(
      eventSummary({
        type: 'STROKE_END',
        points: '101,202,0.50,1;103,204,0.60,2',
        color: '#000000',
        width: 5,
      }),
    ).toBe('STROKE_END points=2');
  });

  it('counts erased strokes', () => {
    expect(eventSummary({ type: 'ERASE_END', indices: [7, 3, 1] })).toBe('ERASE_END strokes=3');
  });

  it('prints only the name of any other event', () => {
    expect(eventSummary({ type: 'OPEN_NOTE', fileUri: 'content://notes/a.svg' })).toBe('OPEN_NOTE');
    expect(
      eventSummary({ type: 'xstate.done.actor.loadDoc', output: { strokes: [{ points: [] }] } }),
    ).toBe('xstate.done.actor.loadDoc');
  });
});
