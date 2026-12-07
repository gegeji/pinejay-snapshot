import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CHRONICLE_SYNCED_FILES, syncChroniclePrompts } from './prompt-sync.js';

let code: string;
let workspace: string;
beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-sync-'));
  code = path.join(base, 'code');
  workspace = path.join(base, 'workspace');
  for (const { folder, file } of CHRONICLE_SYNCED_FILES) {
    const at = path.join(code, 'groups', folder, file);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, `${file} from the checkout`, { mode: 0o644 });
    fs.chmodSync(at, 0o644);
  }
  fs.mkdirSync(workspace);
});
afterEach(() => fs.rmSync(path.dirname(code), { recursive: true, force: true }));

const roots = () => ({ codeRoot: code, workspaceRoot: workspace });
const at = (folder: string, file: string) => path.join(workspace, folder, file);
const read = (folder: string, file: string) => fs.readFileSync(at(folder, file), 'utf8');
const names = (dir: string) => fs.readdirSync(path.join(workspace, dir)).sort();

describe('the synced list', () => {
  it('is explicit: the two prompts the agents are given and the files the repository owns', () => {
    expect(CHRONICLE_SYNCED_FILES.map((f) => `${f.folder}/${f.file}`)).toEqual([
      'chronicle_check_assistant/ASSIST.md',
      'chronicle_compiler/RECORDING.md',
      'chronicle_agent/references/db-schema.md',
      'chronicle_agent/references/protocols.md',
      'chronicle_agent/references/entity-facets.md',
    ]);
    expect(CHRONICLE_SYNCED_FILES.some((f) => f.folder === 'feed_intel')).toBe(false);
  });
});

describe('syncChroniclePrompts', () => {
  it('installs every listed file on the first run, with no backup', () => {
    const results = syncChroniclePrompts(roots());
    expect(results.map((r) => r.action)).toEqual(CHRONICLE_SYNCED_FILES.map(() => 'installed'));
    expect(read('chronicle_check_assistant', 'ASSIST.md')).toBe('ASSIST.md from the checkout');
    expect(read('chronicle_agent', 'references/db-schema.md')).toBe('references/db-schema.md from the checkout');
    expect(names('chronicle_check_assistant')).toEqual(['ASSIST.md']);
  });

  it('installs a copy with the mode of the checkout file', () => {
    fs.chmodSync(path.join(code, 'groups', 'chronicle_check_assistant', 'ASSIST.md'), 0o640);
    syncChroniclePrompts(roots());
    expect(fs.statSync(at('chronicle_check_assistant', 'ASSIST.md')).mode & 0o777).toBe(0o640);
    expect(fs.statSync(at('chronicle_compiler', 'RECORDING.md')).mode & 0o777).toBe(0o644);
  });

  it('leaves a copy with the same content untouched', () => {
    syncChroniclePrompts(roots());
    const before = fs.statSync(at('chronicle_check_assistant', 'ASSIST.md')).mtimeMs;
    expect(syncChroniclePrompts(roots()).map((r) => r.action)).toEqual(CHRONICLE_SYNCED_FILES.map(() => 'unchanged'));
    expect(fs.statSync(at('chronicle_check_assistant', 'ASSIST.md')).mtimeMs).toBe(before);
    expect(names('chronicle_check_assistant')).toEqual(['ASSIST.md']);
  });

  it('keeps a differing copy as a timestamped backup beside it, then replaces it', () => {
    syncChroniclePrompts(roots());
    fs.writeFileSync(at('chronicle_check_assistant', 'ASSIST.md'), 'an older copy');
    fs.writeFileSync(at('chronicle_compiler', 'RECORDING.md'), 'an older recording');
    const results = syncChroniclePrompts(roots(), new Date('2026-11-03T10:15:00Z'));
    const updated = results.find((r) => r.file === 'ASSIST.md')!;
    expect(updated).toMatchObject({ action: 'replaced', backup: 'ASSIST.md (20261103T101500Z).bak' });
    expect(read('chronicle_check_assistant', 'ASSIST.md')).toBe('ASSIST.md from the checkout');
    expect(read('chronicle_check_assistant', updated.backup!)).toBe('an older copy');
    expect(read('chronicle_compiler', 'RECORDING.md (20261103T101500Z).bak')).toBe('an older recording');
    expect(results.filter((r) => r.action === 'replaced')).toHaveLength(2);
    fs.writeFileSync(at('chronicle_agent', 'references/protocols.md'), 'old protocols');
    syncChroniclePrompts(roots(), new Date('2026-11-03T10:16:00Z'));
    expect(names('chronicle_agent/references')).toEqual([
      'db-schema.md',
      'entity-facets.md',
      'protocols.md',
      'protocols.md (20261103T101600Z).bak',
    ]);
    fs.writeFileSync(at('chronicle_check_assistant', 'ASSIST.md'), 'another');
    const again = syncChroniclePrompts(roots(), new Date('2026-11-03T10:15:00Z')).find((r) => r.file === 'ASSIST.md')!;
    expect(again.backup).toBe('ASSIST.md (20261103T101500Z)-2.bak');
    expect(read('chronicle_check_assistant', 'ASSIST.md (20261103T101500Z).bak')).toBe('an older copy');
  });

  it('logs the on-disk backup name when replacing a prompt', () => {
    syncChroniclePrompts(roots());
    fs.writeFileSync(at('chronicle_compiler', 'RECORDING.md'), 'local copy');
    using output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const results = syncChroniclePrompts(roots(), new Date('2026-11-23T19:47:58Z'));
    const backup = results.find((r) => r.file === 'RECORDING.md')!.backup!;
    expect(read('chronicle_compiler', backup)).toBe('local copy');
    expect(output.mock.calls.some(([line]) => String(line).includes(backup))).toBe(true);
  });

  it('sets a withdrawn workspace file aside under a backup name and leaves the shipped files alone', () => {
    syncChroniclePrompts(roots());
    fs.mkdirSync(path.join(workspace, 'chronicle_agent', 'tools'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'chronicle_web_agent', 'tools'), { recursive: true });
    fs.writeFileSync(at('chronicle_agent', 'tools/chronicle-db.sh'), 'old shim');
    fs.writeFileSync(at('chronicle_agent', 'RECORDING.md'), 'old recording');
    fs.writeFileSync(at('chronicle_web_agent', 'tools/chronicle-query.sh'), 'old query shim');
    const results = syncChroniclePrompts(roots(), new Date('2026-11-03T10:16:00Z'));
    expect(results.map((r) => r.action)).toEqual(CHRONICLE_SYNCED_FILES.map(() => 'unchanged'));
    expect(names('chronicle_agent/tools')).toEqual(['chronicle-db.sh (20261103T101600Z).bak']);
    expect(names('chronicle_web_agent/tools')).toEqual(['chronicle-query.sh (20261103T101600Z).bak']);
    expect(read('chronicle_agent', 'tools/chronicle-db.sh (20261103T101600Z).bak')).toBe('old shim');
    expect(read('chronicle_agent', 'RECORDING.md (20261103T101600Z).bak')).toBe('old recording');
    expect(fs.existsSync(at('chronicle_agent', 'RECORDING.md'))).toBe(false);
    expect(read('chronicle_check_assistant', 'ASSIST.md')).toBe('ASSIST.md from the checkout');
  });

  it('leaves the workspace copy alone when the checkout has no such file', () => {
    fs.mkdirSync(path.join(workspace, 'chronicle_check_assistant'));
    fs.writeFileSync(at('chronicle_check_assistant', 'ASSIST.md'), 'workspace only');
    fs.rmSync(path.join(code, 'groups', 'chronicle_check_assistant', 'ASSIST.md'));
    const results = syncChroniclePrompts(roots());
    expect(results.find((r) => r.file === 'ASSIST.md')!.action).toBe('source-missing');
    expect(read('chronicle_check_assistant', 'ASSIST.md')).toBe('workspace only');
    expect(results.find((r) => r.file === 'RECORDING.md')!.action).toBe('installed');
  });

  it('touches nothing when the workspace is the checkout itself, and never other files', () => {
    fs.writeFileSync(path.join(code, 'groups', 'chronicle_check_assistant', 'notes.md'), 'x');
    expect(
      syncChroniclePrompts({ codeRoot: code, workspaceRoot: path.join(code, 'groups') }).map((r) => r.action),
    ).toEqual(CHRONICLE_SYNCED_FILES.map(() => 'unchanged'));
    fs.mkdirSync(path.join(workspace, 'feed_intel'));
    fs.writeFileSync(at('feed_intel', 'feed-config.yaml'), 'silent_threshold: 3');
    syncChroniclePrompts(roots());
    expect(fs.existsSync(at('chronicle_check_assistant', 'notes.md'))).toBe(false);
    expect(read('feed_intel', 'feed-config.yaml')).toBe('silent_threshold: 3');
  });
});
