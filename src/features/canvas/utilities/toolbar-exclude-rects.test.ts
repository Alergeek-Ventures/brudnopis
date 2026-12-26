import { describe, expect, it } from 'vitest';

import { toolbarExcludeRects } from './toolbar-exclude-rects';

const toolbar = { x: 500, y: 8, width: 310, height: 160 };
const pill = { x: 170, y: 32, width: 132, height: 44 };

describe('toolbarExcludeRects', () => {
  it('excludes only the pill, in canvas coordinates, while collapsed on Wave', () => {
    expect(toolbarExcludeRects('wave', { toolbar, pill, expanded: false })).toEqual([
      { x: 670, y: 40, width: 132, height: 44 },
    ]);
  });

  it('excludes the whole toolbar while expanded on Wave', () => {
    expect(toolbarExcludeRects('wave', { toolbar, pill, expanded: true })).toEqual([toolbar]);
  });

  it('excludes the whole toolbar in both states on Onyx', () => {
    expect(toolbarExcludeRects('onyx', { toolbar, pill, expanded: false })).toEqual([toolbar]);
    expect(toolbarExcludeRects('onyx', { toolbar, pill, expanded: true })).toEqual([toolbar]);
  });

  it('excludes nothing before the visible part has been laid out', () => {
    expect(toolbarExcludeRects('wave', { toolbar: null, pill, expanded: false })).toBeUndefined();
    expect(toolbarExcludeRects('wave', { toolbar, pill: null, expanded: false })).toBeUndefined();
  });
});
