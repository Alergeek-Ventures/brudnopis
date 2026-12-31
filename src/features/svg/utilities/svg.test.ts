import { describe, expect, it } from 'vitest';
import type { Stroke } from '../types';
import { parseSvgDocument, readPackedDocument, unpackStrokes } from './svg-parser';
import { serializeSvgDocument } from './svg-serializer';

const sampleStrokes: Stroke[] = [
  {
    points: [
      { x: 100, y: 200, pressure: 0.45, t: 1000 },
      { x: 102, y: 203, pressure: 0.52, t: 1010 },
      { x: 105, y: 210, pressure: 0.61, t: 1020 },
    ],
    color: '#000000',
    width: 3,
  },
  {
    points: [
      { x: 500, y: 600, pressure: 0.8, t: 2000 },
      { x: 510, y: 610, pressure: 0.75, t: 2010 },
    ],
    color: '#FF0000',
    width: 5,
  },
];

describe('serializeSvgDocument', () => {
  it('produces valid SVG with viewBox', () => {
    const svg = serializeSvgDocument(sampleStrokes, 1872, 2404);
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('width="1872"');
    expect(svg).toContain('height="2404"');
    expect(svg).toContain('viewBox="0 0 1872 2404"');
    expect(svg).toContain('</svg>');
  });

  it('generates path elements with d attribute', () => {
    const svg = serializeSvgDocument(sampleStrokes, 1872, 2404);
    expect(svg).toContain('d="M100,200L102,203L105,210"');
  });

  it('includes data-points attribute with timestamps on each path', () => {
    const svg = serializeSvgDocument(sampleStrokes, 1872, 2404);
    expect(svg).toContain('data-points="100,200,0.45,1000;102,203,0.52,1010;105,210,0.61,1020"');
    expect(svg).toContain('data-points="500,600,0.80,2000;510,610,0.75,2010"');
  });

  it('includes stroke color and width', () => {
    const svg = serializeSvgDocument(sampleStrokes, 1872, 2404);
    expect(svg).toContain('stroke="#000000"');
    expect(svg).toContain('stroke="#FF0000"');
    expect(svg).toContain('stroke-width="3"');
    expect(svg).toContain('stroke-width="5"');
  });

  it('skips empty strokes', () => {
    const strokes: Stroke[] = [
      { points: [], color: '#000000', width: 3 },
      {
        points: [{ x: 10, y: 20, pressure: 0.5, t: 100 }],
        color: '#000000',
        width: 3,
      },
    ];
    const svg = serializeSvgDocument(strokes, 100, 100);
    // Only one <path>, not two
    const pathCount = (svg.match(/<path /g) || []).length;
    expect(pathCount).toBe(1);
  });

  it('handles single-point stroke', () => {
    const strokes: Stroke[] = [
      {
        points: [{ x: 50, y: 60, pressure: 0.5, t: 100 }],
        color: '#000000',
        width: 3,
      },
    ];
    const svg = serializeSvgDocument(strokes, 100, 100);
    expect(svg).toContain('d="M50,60l0,0"');
  });

  it('handles empty document', () => {
    const svg = serializeSvgDocument([], 1872, 2404);
    expect(svg).toContain('<svg');
    expect(svg).toContain('</svg>');
    const pathCount = (svg.match(/<path /g) || []).length;
    expect(pathCount).toBe(0);
  });

  it('does not include data-background for blank pattern', () => {
    const svg = serializeSvgDocument([], 100, 100);
    expect(svg).not.toContain('data-background');
    expect(svg).not.toContain('<pattern');
  });

  it('includes dotted background pattern and data-background attribute', () => {
    const svg = serializeSvgDocument([], 100, 100, 'dotted');
    expect(svg).toContain('data-background="dotted"');
    expect(svg).toContain('<defs>');
    expect(svg).toContain('<pattern id="dotted-bg"');
    expect(svg).toContain('patternUnits="userSpaceOnUse"');
    expect(svg).toContain('<circle');
    expect(svg).toContain('fill="url(#dotted-bg)"');
    // White background rect before the dotted rect
    expect(svg).toContain('fill="white"');
  });
});

describe('parseSvgDocument', () => {
  it('parses strokes from SVG with data-points', () => {
    const svg = serializeSvgDocument(sampleStrokes, 1872, 2404);
    const { strokes } = parseSvgDocument(svg);
    expect(strokes).toHaveLength(2);
    expect(strokes[0].points).toEqual(sampleStrokes[0].points);
    expect(strokes[1].points).toEqual(sampleStrokes[1].points);
  });

  it('extracts color and width', () => {
    const svg = serializeSvgDocument(sampleStrokes, 1872, 2404);
    const { strokes } = parseSvgDocument(svg);
    expect(strokes[0].color).toBe('#000000');
    expect(strokes[0].width).toBe(3);
    expect(strokes[1].color).toBe('#FF0000');
    expect(strokes[1].width).toBe(5);
  });

  it('ignores paths without data-points', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <path d="M0,0L100,100" stroke="#000" stroke-width="1" fill="none"/>
    </svg>`;
    const { strokes } = parseSvgDocument(svg);
    expect(strokes).toHaveLength(0);
  });

  it('returns empty strokes and blank background for non-SVG input', () => {
    expect(parseSvgDocument('hello world')).toEqual({
      strokes: [],
      backgroundPattern: 'blank',
    });
    expect(parseSvgDocument('')).toEqual({
      strokes: [],
      backgroundPattern: 'blank',
    });
  });

  it('defaults color to #000000 and width to 3 when missing', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
      <path d="M0,0L10,10" data-points="0,0,0.50,100;10,10,0.50,110"/>
    </svg>`;
    const { strokes } = parseSvgDocument(svg);
    expect(strokes).toHaveLength(1);
    expect(strokes[0].color).toBe('#000000');
    expect(strokes[0].width).toBe(3);
  });

  it('extracts dotted background pattern from data-background', () => {
    const svg = serializeSvgDocument([], 100, 100, 'dotted');
    const { backgroundPattern } = parseSvgDocument(svg);
    expect(backgroundPattern).toBe('dotted');
  });

  it('defaults to blank when data-background is absent', () => {
    const svg = serializeSvgDocument([], 100, 100);
    const { backgroundPattern } = parseSvgDocument(svg);
    expect(backgroundPattern).toBe('blank');
  });

  it('defaults to blank for unknown data-background values', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" data-background="fancy" viewBox="0 0 100 100"></svg>';
    const { backgroundPattern } = parseSvgDocument(svg);
    expect(backgroundPattern).toBe('blank');
  });
});

describe('round-trip', () => {
  it('serialize -> parse preserves all stroke data', () => {
    const svg = serializeSvgDocument(sampleStrokes, 1872, 2404);
    const { strokes } = parseSvgDocument(svg);
    expect(strokes).toEqual(sampleStrokes);
  });

  it('round-trips a document with many strokes', () => {
    const strokes: Stroke[] = Array.from({ length: 50 }, (_, i) => ({
      points: Array.from({ length: 20 }, (_, j) => ({
        x: i * 10 + j,
        y: i * 10 + j * 2,
        pressure: Math.round(Math.random() * 100) / 100,
        t: 1000 + i * 100 + j,
      })),
      color: '#000000',
      width: 3,
    }));
    const svg = serializeSvgDocument(strokes, 1872, 2404);
    const { strokes: parsed } = parseSvgDocument(svg);
    expect(parsed).toEqual(strokes);
  });

  it('round-trips dotted background pattern', () => {
    const svg = serializeSvgDocument(sampleStrokes, 1872, 2404, 'dotted');
    const { strokes, backgroundPattern } = parseSvgDocument(svg);
    expect(strokes).toEqual(sampleStrokes);
    expect(backgroundPattern).toBe('dotted');
  });

  it('round-trips blank background pattern', () => {
    const svg = serializeSvgDocument(sampleStrokes, 1872, 2404, 'blank');
    const { strokes, backgroundPattern } = parseSvgDocument(svg);
    expect(strokes).toEqual(sampleStrokes);
    expect(backgroundPattern).toBe('blank');
  });
});

describe('readPackedDocument', () => {
  it('leaves the points as they are in the file, and unpacks them to the same strokes', () => {
    const svg = serializeSvgDocument(sampleStrokes, 1872, 2404, 'dotted');
    const { strokes, backgroundPattern } = readPackedDocument(svg);
    expect(backgroundPattern).toBe('dotted');
    expect(strokes[0].points).toBe('100,200,0.45,1000;102,203,0.52,1010;105,210,0.61,1020');
    expect(unpackStrokes(strokes)).toEqual(sampleStrokes);
    expect(serializeSvgDocument(unpackStrokes(strokes), 1872, 2404, 'dotted')).toBe(svg);
  });

  it('leaves out strokes with damaged points, as the native canvas does', () => {
    const packed = ['1,2,3,4', '', '1,2,3', '1,2,3,4;', '5,6,7,8;9'].map((points) => ({
      points,
      color: '#000',
      width: 1,
    }));
    expect(unpackStrokes(packed)).toHaveLength(1);
  });
});
