import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrateAgentInstructionFiles } from './agent-instruction-files.js';

let groupsDir: string;

beforeEach(() => {
  groupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-instruction-migration-'));
});

afterEach(() => {
  fs.rmSync(groupsDir, { recursive: true, force: true });
});

function write(rel: string, content: string): void {
  const full = path.join(groupsDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function read(rel: string): string {
  return fs.readFileSync(path.join(groupsDir, rel), 'utf8');
}

function exists(rel: string): boolean {
  return fs.existsSync(path.join(groupsDir, rel));
}

describe('migrateAgentInstructionFiles', () => {
  it('moves both instruction files into the instruction directory with their content', () => {
    write('a/CLAUDE.local.md', 'persona and memory');
    write('a/CLAUDE.static.md', 'static rules');

    migrateAgentInstructionFiles(groupsDir);

    expect(read('a/.agent-instructions/CLAUDE.local.md')).toBe('persona and memory');
    expect(read('a/.agent-instructions/CLAUDE.static.md')).toBe('static rules');
    expect(exists('a/CLAUDE.local.md')).toBe(false);
    expect(exists('a/CLAUDE.static.md')).toBe(false);
  });

  it('is idempotent and leaves a group without instruction files alone', () => {
    write('a/CLAUDE.local.md', 'x');
    write('b/notes.md', 'unrelated');

    migrateAgentInstructionFiles(groupsDir);
    migrateAgentInstructionFiles(groupsDir);

    expect(read('a/.agent-instructions/CLAUDE.local.md')).toBe('x');
    expect(exists('b/.agent-instructions')).toBe(false);
    expect(read('b/notes.md')).toBe('unrelated');
  });

  it('never overwrites a different target and leaves both files untouched', () => {
    write('a/CLAUDE.local.md', 'root version');
    write('a/.agent-instructions/CLAUDE.local.md', 'protected version');

    migrateAgentInstructionFiles(groupsDir);

    expect(read('a/CLAUDE.local.md')).toBe('root version');
    expect(read('a/.agent-instructions/CLAUDE.local.md')).toBe('protected version');
  });

  it('drops a root copy that is identical to the target and finishes an interrupted move', () => {
    write('a/CLAUDE.static.md', 'same');
    write('a/.agent-instructions/CLAUDE.static.md', 'same');

    migrateAgentInstructionFiles(groupsDir);

    expect(exists('a/CLAUDE.static.md')).toBe(false);
    expect(read('a/.agent-instructions/CLAUDE.static.md')).toBe('same');
  });

  it('continues past a conflict in one group to migrate the others', () => {
    write('a/CLAUDE.local.md', 'one');
    write('a/.agent-instructions/CLAUDE.local.md', 'two');
    write('b/CLAUDE.local.md', 'three');

    migrateAgentInstructionFiles(groupsDir);

    expect(read('b/.agent-instructions/CLAUDE.local.md')).toBe('three');
  });

  it('leaves a symlinked instruction file in place', () => {
    const outside = path.join(groupsDir, 'outside.md');
    fs.writeFileSync(outside, 'outside');
    fs.mkdirSync(path.join(groupsDir, 'a'));
    fs.symlinkSync(outside, path.join(groupsDir, 'a', 'CLAUDE.local.md'));

    migrateAgentInstructionFiles(groupsDir);

    expect(fs.lstatSync(path.join(groupsDir, 'a', 'CLAUDE.local.md')).isSymbolicLink()).toBe(true);
    expect(exists('a/.agent-instructions/CLAUDE.local.md')).toBe(false);
  });
});
