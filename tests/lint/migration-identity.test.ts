import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const BASELINE_PATH = 'tests/lint/migration-identity.baseline.json';
const NUMBERED = /\/migrations\/\d{3}-[^/]+\.ts$/;
const EXTRA = /\/migrations\/module-[^/]+\.ts$/;
const EXPORT_NAME = /^migration\d{3}[A-Z][A-Za-z0-9]*$/;

type Identity = [version: number, name: string];

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(relative(process.cwd(), full).split('\\').join('/'));
  }
  return out;
}

function migrationFiles(): string[] {
  return walk('src')
    .filter((file) => !file.endsWith('.test.ts') && (NUMBERED.test(file) || EXTRA.test(file)))
    .sort();
}

function identities(source: string): Identity[] {
  return [...source.matchAll(/version:\s*(\d+),\s*name:\s*'([^']+)'/g)].map((m) => [Number(m[1]), m[2]]);
}

function current(): Record<string, Identity[]> {
  return Object.fromEntries(migrationFiles().map((file) => [file, identities(readFileSync(file, 'utf8'))]));
}

describe('database migrations', () => {
  it('name each numbered export after its number and what the step does', () => {
    const wrong = migrationFiles()
      .filter((file) => NUMBERED.test(file))
      .flatMap((file) =>
        [...readFileSync(file, 'utf8').matchAll(/export const (\w+)\s*:\s*\w*Migration\b/g)]
          .map((m) => m[1])
          .filter((name) => !EXPORT_NAME.test(name))
          .map((name) => `${file}: ${name}`),
      );
    expect(wrong).toEqual([]);
  });

  it('keep the version and name of every released migration', () => {
    const now = current();
    if (process.env.UPDATE_MIGRATION_BASELINE === '1') {
      const prior = existsSync(BASELINE_PATH)
        ? (JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, Identity[]>)
        : {};
      const next: Record<string, Identity[]> = { ...prior };
      for (const [file, list] of Object.entries(now)) {
        const kept = prior[file] ?? [];
        next[file] = [...kept, ...list.filter(([v]) => !kept.some(([pv]) => pv === v))];
      }
      writeFileSync(BASELINE_PATH, `${JSON.stringify(Object.fromEntries(Object.entries(next).sort()), null, 2)}\n`);
    }
    const released = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Record<string, Identity[]>;
    const changed = Object.entries(released).flatMap(([file, list]) =>
      list
        .filter(([version, name]) => !(now[file] ?? []).some(([v, n]) => v === version && n === name))
        .map(([version, name]) => `${file}: version ${version} name ${name}`),
    );
    expect(changed).toEqual([]);
    const unrecorded = Object.entries(now).flatMap(([file, list]) =>
      list
        .filter(([version]) => !(released[file] ?? []).some(([v]) => v === version))
        .map(
          ([version, name]) => `${file}: version ${version} name ${name} (record it with UPDATE_MIGRATION_BASELINE=1)`,
        ),
    );
    expect(unrecorded).toEqual([]);
  });
});
