import fs from 'node:fs';
import { expect, it } from 'vitest';
import { HEIGHT, inkBox, MARGIN, WIDTH } from '../../shared/__tests__/svg-ink-box.js';
import { weatherSvg } from './assets/visuals.mjs';

const source = fs.readFileSync(new URL('./assets/visuals.mjs', import.meta.url), 'utf8');
const kinds = [...source.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]).concat('unknown');

it('keeps every icon inside its canvas with a 1-unit margin', () => {
  expect(kinds.length).toBeGreaterThan(30);
  const offenders: string[] = [];
  for (const kind of kinds)
    for (const mono of [false, true]) {
      const b = inkBox(weatherSvg(kind, mono));
      if (b.minX < MARGIN || b.minY < MARGIN || b.maxX > WIDTH - MARGIN || b.maxY > HEIGHT - MARGIN)
        offenders.push(
          `${kind}${mono ? ' (mono)' : ''}: ${[b.minX, b.minY, b.maxX, b.maxY].map((v) => v.toFixed(1)).join(', ')}`,
        );
    }
  expect(offenders).toEqual([]);
});

it('measures stroke and transforms, so a clipped shape is caught', () => {
  const clipped = inkBox(
    '<svg viewBox="0 0 48 44"><g transform="translate(7 -3) scale(.8)"><circle cx="32" cy="11" r="8" stroke="#000" stroke-width="2"/></g></svg>',
  );
  expect(clipped.minY).toBeCloseTo(-1.4, 1);
  const arc = inkBox('<svg><path d="M28 24V9A5 5 0 0 1 38 9" stroke="#000" stroke-width="2"/></svg>');
  expect(arc.minY).toBeCloseTo(3, 1);
});
