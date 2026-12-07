import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

import { listSourceFiles } from './source-comments.js';

const COPY_DIR = 'src/shared/i18n';
const SOURCE_ROOTS = ['src', 'web/src', 'scripts', 'container/agent-runner/src'];
const EXTENSIONS = new Set(['.ts', '.tsx']);
const BASELINE_PATH = 'tests/lint/unreferenced-copy-keys.baseline.json';

const DEFINED_KEY = /^ {2}'([a-zA-Z][\w-]*(?:\.[\w-]+)+)':/gm;
const QUOTED_KEY = /['"`]([a-zA-Z][\w-]*(?:\.[\w-]+)+)['"`]/g;
const TEMPLATE_PREFIX = /`([a-zA-Z][\w-]*(?:\.[\w-]+)*\.)\$\{/g;

export function definedKeys(copySource: string): string[] {
  const start = copySource.indexOf('Definitions = {');
  if (start < 0) return [];
  const end = copySource.indexOf('\n}', start);
  return [...copySource.slice(start, end).matchAll(DEFINED_KEY)].map((m) => m[1]!);
}

export function unreferencedKeys(keys: readonly string[], sources: readonly string[]): string[] {
  const quoted = new Set<string>();
  const prefixes = new Set<string>();
  for (const source of sources) {
    for (const m of source.matchAll(QUOTED_KEY)) quoted.add(m[1]!);
    for (const m of source.matchAll(TEMPLATE_PREFIX)) prefixes.add(m[1]!);
  }
  return keys.filter((key) => !quoted.has(key) && ![...prefixes].some((prefix) => key.startsWith(prefix)));
}

function isCopyFile(file: string): boolean {
  return file.startsWith(`${COPY_DIR}/`) && file.endsWith('-copy.ts');
}

function scan(): string[] {
  const files = SOURCE_ROOTS.flatMap((root) => listSourceFiles(root, EXTENSIONS)).map((f) =>
    relative(process.cwd(), f),
  );
  const copyFiles = files.filter(isCopyFile);
  const sources = files.filter((f) => !isCopyFile(f) && !/\.test\.tsx?$/.test(f)).map((f) => readFileSync(f, 'utf8'));
  const keys = copyFiles.flatMap((f) => definedKeys(readFileSync(f, 'utf8')));
  return unreferencedKeys(keys, sources).sort();
}

describe('every interface copy key is used', () => {
  it('has no unused key outside the baseline, which only shrinks', { timeout: 120_000 }, () => {
    const current = scan();
    if (process.env.UPDATE_UNREFERENCED_COPY_BASELINE === '1') {
      const recorded = existsSync(BASELINE_PATH)
        ? new Set((JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as { keys: string[] }).keys)
        : null;
      const added = recorded ? current.filter((key) => !recorded.has(key)) : [];
      expect(added, 'The baseline update only removes keys; delete the new unused keys instead.').toEqual([]);
      writeFileSync(BASELINE_PATH, `${JSON.stringify({ keys: current }, null, 2)}\n`);
      return;
    }
    expect(existsSync(BASELINE_PATH), `${BASELINE_PATH} is missing`).toBe(true);
    const recorded = new Set((JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as { keys: string[] }).keys);
    expect(
      current.filter((key) => !recorded.has(key)),
      'Delete copy keys that no code uses, in every locale.',
    ).toEqual([]);
    expect(
      [...recorded].filter((key) => !current.includes(key)),
      'These keys are used or gone now; shrink the baseline with UPDATE_UNREFERENCED_COPY_BASELINE=1.',
    ).toEqual([]);
  });

  it('counts literal and template-prefix uses', () => {
    const keys = ['a.used', 'a.dynamic.one', 'a.unused'];
    expect(unreferencedKeys(keys, ["message('a.used', {})", 'message(`a.dynamic.${kind}`)'])).toEqual(['a.unused']);
    expect(definedKeys("export const xCopyDefinitions = {\n  'x.one': {},\n  'x.two': count,\n} as const;")).toEqual([
      'x.one',
      'x.two',
    ]);
  });
});
