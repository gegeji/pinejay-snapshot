import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { SessionDigest } from './session-digest.js';

const RUN_FILE = /^(\d{8}-\d{6})\.(json|weekly-bundle\.md)$/;

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function runsDir(stateDir: string): string {
  return path.join(stateDir, 'runs');
}

export function runBundlePath(stateDir: string, runId: string): string {
  return path.join(runsDir(stateDir), `${runId}.weekly-bundle.md`);
}

export function writeRunBundle(stateDir: string, runId: string, markdown: string): { path: string; sha256: string } {
  fs.mkdirSync(runsDir(stateDir), { recursive: true });
  const file = runBundlePath(stateDir, runId);
  fs.writeFileSync(file, markdown, { encoding: 'utf8', flag: 'wx' });
  return { path: file, sha256: sha256(markdown) };
}

export function readRunBundle(stateDir: string, runId: string, legacyGroupDir?: string): string | null {
  const file = runBundlePath(stateDir, runId);
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  if (legacyGroupDir) {
    const legacy = path.join(legacyGroupDir, 'runs', runId, 'weekly-bundle.md');
    if (fs.existsSync(legacy)) return fs.readFileSync(legacy, 'utf8');
  }
  return null;
}

export function freezeSessionDigest(stateDir: string, runId: string, digest: SessionDigest): string {
  fs.mkdirSync(runsDir(stateDir), { recursive: true });
  const text = JSON.stringify(digest);
  fs.writeFileSync(path.join(runsDir(stateDir), `${runId}.json`), text, 'utf8');
  return sha256(text);
}

export function pruneRunState(stateDir: string, cutoffRunId: string): number {
  const dir = runsDir(stateDir);
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    const match = RUN_FILE.exec(name);
    if (!match || match[1] >= cutoffRunId) continue;
    fs.rmSync(path.join(dir, name), { force: true });
    removed += 1;
  }
  return removed;
}

export interface BundleSection {
  readonly name: string;
  readonly lines: readonly string[];
}

export interface SplitBundle {
  readonly preamble: readonly string[];
  readonly sections: readonly BundleSection[];
}

export function splitBundle(markdown: string): SplitBundle {
  const preamble: string[] = [];
  const sections: { name: string; lines: string[] }[] = [];
  for (const line of markdown.split('\n')) {
    const heading = /^## (.+)$/.exec(line);
    if (heading) {
      sections.push({ name: heading[1].trim(), lines: [] });
    } else if (sections.length === 0) {
      preamble.push(line);
    } else {
      sections[sections.length - 1].lines.push(line);
    }
  }
  return {
    preamble: trimBlank(preamble),
    sections: sections.map((s) => ({ name: s.name, lines: trimBlank(s.lines) })),
  };
}

function trimBlank(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start += 1;
  while (end > start && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(start, end);
}

export function sectionState(lines: readonly string[]): 'ok' | 'omission' | 'error' {
  const first = lines.find((line) => line.trim() !== '') ?? '';
  if (/^- (Query|Read) error:/.test(first) || lines.some((line) => /^- Query error:/.test(line))) return 'error';
  if (/^- Omission:/.test(first)) return 'omission';
  return 'ok';
}
