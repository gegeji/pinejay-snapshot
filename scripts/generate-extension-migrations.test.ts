import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  discoverMigrationDirectories,
  GENERATED_FILE,
  renderExtensionMigrations,
  renderForRoot,
} from './generate-extension-migrations.js';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'extension-migrations-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeIndex(extension: string, source: string): void {
  const dir = path.join(root, 'src', 'extensions', extension, 'migrations');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.ts'), source);
}

describe('discoverMigrationDirectories', () => {
  it('lists the extensions that export centralMigrations, sorted by directory name', () => {
    writeIndex('weather-alerts', 'export const centralMigrations: readonly Migration[] = [];\n');
    writeIndex('hermes', 'export const centralMigrations: readonly Migration[] = [];\n');
    writeIndex('feeds', 'export function applyMigrations(): void {}\n');
    fs.mkdirSync(path.join(root, 'src', 'extensions', 'tts'), { recursive: true });

    expect(discoverMigrationDirectories(root)).toEqual(['hermes', 'weather-alerts']);
  });

  it('rejects a declaration it does not recognise instead of skipping the extension', () => {
    writeIndex('hermes', 'const centralMigrations = [];\nexport { centralMigrations };\n');
    expect(() => discoverMigrationDirectories(root)).toThrow(/mentions centralMigrations/);
  });
});

describe('renderExtensionMigrations', () => {
  it('imports each declaration under a camel-case name and lists it in order', () => {
    const text = renderExtensionMigrations(['hermes', 'widget-renderer']);
    expect(text).toContain(
      "import { centralMigrations as widgetRenderer } from '../../extensions/widget-renderer/migrations/index.js';",
    );
    expect(text).toContain(
      "  { directory: 'hermes', migrations: hermes },\n  { directory: 'widget-renderer', migrations: widgetRenderer },\n",
    );
  });

  it('is the file checked in for this repository', () => {
    const repository = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    expect(fs.readFileSync(path.join(repository, GENERATED_FILE), 'utf8')).toBe(renderForRoot(repository));
  });

  it('imports only extension migration modules, never extension runtime code', () => {
    const repository = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const text = fs.readFileSync(path.join(repository, GENERATED_FILE), 'utf8');
    const extensionImports = [...text.matchAll(/from '([^']*extensions[^']*)'/g)].map((match) => match[1]);
    expect(extensionImports.length).toBeGreaterThan(0);
    for (const specifier of extensionImports)
      expect(specifier).toMatch(/^\.\.\/\.\.\/extensions\/[a-z-]+\/migrations\/index\.js$/);
  });
});
