import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AGENT_MEMORY_FILE, ensureMemoryFile, reclaimRootLocalFile } from './agent-instruction-files.js';

let root: string;
let group: string;
let outside: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-link-'));
  group = path.join(root, 'group');
  outside = path.join(root, 'outside.txt');
  fs.mkdirSync(group);
  fs.writeFileSync(outside, 'ORIGINAL\n');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('memory file written by the Host', () => {
  it('does not append through a link at the memory path', () => {
    const memory = path.join(group, AGENT_MEMORY_FILE);
    fs.symlinkSync('../outside.txt', memory);
    fs.writeFileSync(path.join(group, 'CLAUDE.local.md'), 'recovered text\n');

    reclaimRootLocalFile(group);

    expect(fs.readFileSync(outside, 'utf8')).toBe('ORIGINAL\n');
    expect(fs.lstatSync(memory).isFile()).toBe(true);
    expect(fs.readFileSync(memory, 'utf8')).toBe('recovered text\n');
    expect(fs.existsSync(path.join(group, 'CLAUDE.local.md'))).toBe(false);
  });

  it('replaces a link when creating the file and keeps existing content otherwise', () => {
    const memory = path.join(group, AGENT_MEMORY_FILE);
    fs.symlinkSync('../outside.txt', memory);
    ensureMemoryFile(group);
    expect(fs.lstatSync(memory).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(outside, 'utf8')).toBe('ORIGINAL\n');

    fs.writeFileSync(memory, 'kept\n');
    ensureMemoryFile(group);
    expect(fs.readFileSync(memory, 'utf8')).toBe('kept\n');
  });

  it('appends after existing memory', () => {
    fs.writeFileSync(path.join(group, AGENT_MEMORY_FILE), 'first');
    fs.writeFileSync(path.join(group, 'CLAUDE.local.md'), 'second');
    reclaimRootLocalFile(group);
    expect(fs.readFileSync(path.join(group, AGENT_MEMORY_FILE), 'utf8')).toBe('first\n\nsecond\n');
  });

  it('keeps the root file when a directory holds the memory path', () => {
    fs.mkdirSync(path.join(group, AGENT_MEMORY_FILE));
    fs.writeFileSync(path.join(group, 'CLAUDE.local.md'), 'keep me');
    reclaimRootLocalFile(group);
    expect(fs.readFileSync(path.join(group, 'CLAUDE.local.md'), 'utf8')).toBe('keep me');
  });
});
