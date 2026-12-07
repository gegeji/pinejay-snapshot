import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const RESTRICTED_DIR = 'src/shared/runtime-aggregator/';

const ALLOWED_IMPORTERS = new Set(['src/index.ts']);

const SELF = 'tests/lint/no-diagnostic-in-main-loops.test.ts';

const SCANNED_ROOTS = ['src', 'web/src', 'container/agent-runner/src', 'scripts', 'setup', 'tests'];
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx']);

function extension(path: string): string {
  const dot = path.lastIndexOf('.');
  return dot === -1 ? '' : path.slice(dot);
}

function listSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listSourceFiles(path));
    else if (SOURCE_EXTENSIONS.has(extension(path))) files.push(path);
  }
  return files;
}

const AGGREGATOR_SPECIFIER = /['"](?:[./]*(?:shared\/)?)runtime-aggregator\//;

function importsAggregator(source: string): boolean {
  return source
    .split('\n')
    .some((line) => /\b(?:import|export|require)\b/.test(line) && AGGREGATOR_SPECIFIER.test(line));
}

describe('INV-016 — only the host entry may import the runtime aggregator', () => {
  it('has no importer outside the allowlist', () => {
    const offenders: string[] = [];
    for (const root of SCANNED_ROOTS) {
      for (const file of listSourceFiles(root)) {
        if (file.startsWith(RESTRICTED_DIR)) continue;
        if (ALLOWED_IMPORTERS.has(file)) continue;
        if (file === SELF) continue;
        if (importsAggregator(readFileSync(file, 'utf8'))) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('detects an offending import, so a green result means something', () => {
    expect(importsAggregator("import { sampleNow } from './runtime-aggregator/now-sampler.js';")).toBe(true);
    expect(importsAggregator("export * from '../runtime-aggregator/index.js';")).toBe(true);
    expect(importsAggregator("const m = await import('./runtime-aggregator/late.js');")).toBe(true);
    expect(importsAggregator("import { log } from './log.js';")).toBe(false);
    expect(importsAggregator('// mentions runtime-aggregator/ in prose only')).toBe(false);
  });

  it('still guards the file the invariant names', () => {
    expect(ALLOWED_IMPORTERS.has('src/index.ts')).toBe(true);
    expect(importsAggregator(readFileSync('src/index.ts', 'utf8'))).toBe(true);
  });
});
