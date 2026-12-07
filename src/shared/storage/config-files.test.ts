import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CURATION_RULES_FILE, curationRulesPath, ensureConfigFiles } from './config-files.js';
import type { StorageRoots } from './roots.js';

const dirs: string[] = [];

function makeRoots(): StorageRoots {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-config-files-')));
  dirs.push(base);
  const codeRoot = path.join(base, 'checkout');
  const configRoot = path.join(base, 'config');
  fs.mkdirSync(path.join(codeRoot, 'config'), { recursive: true });
  fs.mkdirSync(configRoot, { recursive: true });
  fs.writeFileSync(path.join(codeRoot, 'config', 'curation_rules.template.md'), '# Curation Rules\n\n## 手写规则\n');
  return {
    codeRoot,
    configRoot,
    stateRoot: path.join(base, 'state'),
    workspaceRoot: path.join(base, 'workspace'),
    cacheRoot: path.join(base, 'cache'),
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('curationRulesPath', () => {
  it('resolves inside the config root, never the checkout', () => {
    const roots = makeRoots();

    const resolved = curationRulesPath(roots);

    expect(resolved).toBe(path.join(roots.configRoot, CURATION_RULES_FILE));
    expect(resolved.startsWith(roots.codeRoot)).toBe(false);
  });
});

describe('ensureConfigFiles', () => {
  it('creates the live file from the template when missing', () => {
    const roots = makeRoots();

    const created = ensureConfigFiles(roots);

    expect(created).toEqual([curationRulesPath(roots)]);
    expect(fs.readFileSync(curationRulesPath(roots), 'utf8')).toContain('手写规则');
  });

  it('never overwrites an existing live file', () => {
    const roots = makeRoots();
    fs.writeFileSync(curationRulesPath(roots), 'my own rules\n');

    const created = ensureConfigFiles(roots);

    expect(created).toEqual([]);
    expect(fs.readFileSync(curationRulesPath(roots), 'utf8')).toBe('my own rules\n');
  });

  it('leaves an intentionally emptied file empty', () => {
    const roots = makeRoots();
    fs.writeFileSync(curationRulesPath(roots), '');

    ensureConfigFiles(roots);

    expect(fs.readFileSync(curationRulesPath(roots), 'utf8')).toBe('');
  });

  it('is idempotent across repeated startups', () => {
    const roots = makeRoots();

    expect(ensureConfigFiles(roots)).toHaveLength(1);
    expect(ensureConfigFiles(roots)).toHaveLength(0);
  });

  it('creates the config root directory if it does not exist', () => {
    const roots = makeRoots();
    fs.rmSync(roots.configRoot, { recursive: true });

    ensureConfigFiles(roots);

    expect(fs.existsSync(curationRulesPath(roots))).toBe(true);
  });

  it('fails loudly when the product template is missing', () => {
    const roots = makeRoots();
    fs.rmSync(path.join(roots.codeRoot, 'config', 'curation_rules.template.md'));

    expect(() => ensureConfigFiles(roots)).toThrow(/template missing/);
  });

  it('gives the created file owner-only permissions', () => {
    const roots = makeRoots();

    ensureConfigFiles(roots);

    expect(fs.statSync(curationRulesPath(roots)).mode & 0o077).toBe(0);
  });
});
