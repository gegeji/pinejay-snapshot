import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { STATE_CATEGORIES, automaticallyCleanableCategories, classifyStateCategory } from './state-policy.js';
import { buildStateReport, ruleCategoryIds } from './state-report.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

function ownershipComponentIds(): Set<string> {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'architecture', 'ownership.json'), 'utf8')) as unknown;
  const ids = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (node !== null && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      if (typeof record.id === 'string' && 'mayImport' in record) ids.add(record.id);
      for (const value of Object.values(record)) visit(value);
    }
  };
  visit(raw);
  return ids;
}

describe('state policy table', () => {
  it('gives every category a distinct id', () => {
    const ids = STATE_CATEGORIES.map((category) => category.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('names an owner that exists in architecture/ownership.json', () => {
    const components = ownershipComponentIds();
    const unknown = STATE_CATEGORIES.filter((category) => !components.has(category.owner)).map(
      (category) => `${category.id} -> ${category.owner}`,
    );

    expect(unknown).toEqual([]);
  });

  it('permits automatic deletion only for rebuildable categories', () => {
    const contradictions = STATE_CATEGORIES.filter(
      (category) => category.cleanup === 'rebuildable-cleanup' && !category.rebuildable,
    ).map((category) => category.id);

    expect(contradictions).toEqual([]);
    expect(automaticallyCleanableCategories().length).toBeGreaterThan(0);
  });

  it('states a concrete reason wherever it declines to clean up', () => {
    const thin = STATE_CATEGORIES.filter(
      (category) => category.cleanup === 'retain' && category.rationale.trim().split(/\s+/).length < 6,
    ).map((category) => category.id);

    expect(thin).toEqual([]);
  });

  it('fills in every field, since a blank one silently means "no policy"', () => {
    const incomplete = STATE_CATEGORIES.filter(
      (category) =>
        category.location.trim() === '' ||
        category.activeUseDetection.trim() === '' ||
        category.backupMethod.trim() === '' ||
        category.rationale.trim() === '',
    ).map((category) => category.id);

    expect(incomplete).toEqual([]);
  });

  it('refuses to classify an id it does not define', () => {
    expect(() => classifyStateCategory('not-a-category')).toThrow(/Unknown state category/);
  });
});

describe('report rules and the policy table stay paired', () => {
  it('has a declared category behind every rule', () => {
    const missing = ruleCategoryIds().filter((id) => !STATE_CATEGORIES.some((category) => category.id === id));

    expect(missing).toEqual([]);
  });
});

describe('state report measurement', () => {
  let root: string;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-state-report-'));
    const session = path.join(root, 'data', 'v2-sessions', 'g1', 'sess-1', 'codex');
    fs.mkdirSync(path.join(session, 'cache'), { recursive: true });
    fs.mkdirSync(path.join(session, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(session, 'cache', 'blob.bin'), Buffer.alloc(4096, 1));
    fs.writeFileSync(path.join(session, 'sessions', 'turn.jsonl'), Buffer.alloc(4096, 2));
    fs.writeFileSync(path.join(session, 'logs_2.sqlite'), Buffer.alloc(4096, 3));
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('separates provider cache from the transcripts beside it', () => {
    const report = buildStateReport(root);
    const ids = report.byCategory.map((entry) => entry.categoryId);

    expect(ids).toContain('provider-plugin-cache');
    expect(ids).toContain('session-transcripts');
    expect(ids).toContain('provider-diagnostic-logs');
    expect(report.unclassifiedBytes).toBe(0);
  });

  it('attributes bytes to the group and provider from the path', () => {
    const report = buildStateReport(root);
    const cache = report.byCategory.find((entry) => entry.categoryId === 'provider-plugin-cache');

    expect(cache?.group).toBe('g1');
    expect(cache?.provider).toBe('codex');
  });

  it('counts a hard link once', () => {
    const target = path.join(root, 'data', 'v2-sessions', 'g1', 'sess-1', 'codex', 'cache', 'blob.bin');
    const link = path.join(root, 'data', 'v2-sessions', 'g1', 'sess-1', 'codex', 'cache', 'blob-link.bin');
    const before = buildStateReport(root).totalBytes;
    fs.linkSync(target, link);

    expect(buildStateReport(root).totalBytes).toBe(before);

    fs.rmSync(link);
  });

  it('does not follow symlinks out of the root', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-state-outside-'));
    fs.writeFileSync(path.join(outside, 'big.bin'), Buffer.alloc(65536, 4));
    const before = buildStateReport(root).totalBytes;
    const link = path.join(root, 'data', 'escape');
    fs.symlinkSync(outside, link);

    expect(buildStateReport(root).totalBytes).toBe(before);

    fs.unlinkSync(link);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('reports an unknown directory shape as unclassified rather than absorbing it', () => {
    const stray = path.join(root, 'data', 'brand-new-subsystem');
    fs.mkdirSync(stray, { recursive: true });
    fs.writeFileSync(path.join(stray, 'payload.bin'), Buffer.alloc(8192, 5));

    const report = buildStateReport(root);
    expect(report.unclassifiedBytes).toBeGreaterThan(0);
    expect(report.topUnclassified.some((entry) => entry.path.includes('brand-new-subsystem'))).toBe(true);

    fs.rmSync(stray, { recursive: true, force: true });
  });
});
