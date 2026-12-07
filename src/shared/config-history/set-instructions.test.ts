import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentGroup } from '../types.js';

let groupsRoot: string;
const groups: AgentGroup[] = [];

vi.mock('../groups-host/group-folder.js', () => ({
  resolveGroupFolderPath: (folder: string) => path.join(groupsRoot, folder),
}));
vi.mock('../db/agent-groups.js', () => ({ getAllAgentGroups: () => groups }));

const { installInstructionHistory, setGroupInstructions, _testOnly_resetInstructionHistory } =
  await import('./service.js');

const tmpDirs: string[] = [];
let gitDir: string;

function tmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const LOCAL = '.agent-instructions/CLAUDE.local.md';

function show(commit: string, file: string): string {
  return execFileSync('git', ['--git-dir', gitDir, 'show', `${commit}:${file}`], { encoding: 'utf8' });
}

beforeEach(() => {
  groupsRoot = tmp('nanoclaw-set-groups-');
  gitDir = path.join(tmp('nanoclaw-set-history-'), 'config.git');
  groups.splice(0, groups.length, {
    id: 'soul_agent',
    name: 'Soul',
    folder: 'soul',
    created_at: '',
  });
  installInstructionHistory(gitDir);
});

afterEach(() => {
  _testOnly_resetInstructionHistory();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('operator write of a group instruction file', () => {
  it('records the old text, writes the new one in place and records it too', () => {
    fs.mkdirSync(path.join(groupsRoot, 'soul', '.agent-instructions'), { recursive: true });
    fs.writeFileSync(path.join(groupsRoot, 'soul', LOCAL), 'old persona\n');
    const result = setGroupInstructions('soul_agent', 'local', 'new persona\n');
    expect(fs.readFileSync(path.join(groupsRoot, 'soul', LOCAL), 'utf8')).toBe('new persona\n');
    expect(result.beforeCommit).not.toBeNull();
    expect(result.afterCommit).not.toBeNull();
    expect(show(result.beforeCommit!, `groups/soul_agent/${LOCAL}`)).toBe('old persona\n');
    expect(show(result.afterCommit!, `groups/soul_agent/${LOCAL}`)).toBe('new persona\n');
    expect(fs.readdirSync(path.join(groupsRoot, 'soul', '.agent-instructions'))).toEqual(['CLAUDE.local.md']);
  });

  it('creates the file when the group has none yet', () => {
    const result = setGroupInstructions('soul_agent', 'static', 'fixed text\n');
    expect(fs.readFileSync(path.join(groupsRoot, 'soul', '.agent-instructions/CLAUDE.static.md'), 'utf8')).toBe(
      'fixed text\n',
    );
    expect(result.beforeCommit).toBeNull();
    expect(result.afterCommit).not.toBeNull();
  });

  it('refuses text that looks like it holds a credential and leaves the file alone', () => {
    fs.mkdirSync(path.join(groupsRoot, 'soul', '.agent-instructions'), { recursive: true });
    fs.writeFileSync(path.join(groupsRoot, 'soul', LOCAL), 'old persona\n');
    expect(() => setGroupInstructions('soul_agent', 'local', `token ghp_${'a'.repeat(36)}\n`)).toThrow(/credential/);
    expect(fs.readFileSync(path.join(groupsRoot, 'soul', LOCAL), 'utf8')).toBe('old persona\n');
  });

  it('refuses a symbolic link instead of writing through it', () => {
    const outside = path.join(tmp('nanoclaw-outside-'), 'target.md');
    fs.writeFileSync(outside, 'outside\n');
    fs.mkdirSync(path.join(groupsRoot, 'soul', '.agent-instructions'), { recursive: true });
    fs.symlinkSync(outside, path.join(groupsRoot, 'soul', LOCAL));
    expect(() => setGroupInstructions('soul_agent', 'local', 'new\n')).toThrow(/symbolic link/);
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside\n');
  });

  it('refuses an unknown group', () => {
    expect(() => setGroupInstructions('nobody', 'local', 'x\n')).toThrow(/No agent group/);
  });
});
