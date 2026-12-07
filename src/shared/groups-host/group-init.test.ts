import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';

import { DATA_DIR, GROUPS_DIR } from '../config.js';
import { initGroupFilesystem } from './group-init.js';
import type { AgentGroup } from '../types.js';

describe('initGroupFilesystem', () => {
  function makeGroup(prefix: string): AgentGroup {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return {
      id: `${prefix}-id-${stamp}`,
      name: prefix,
      folder: `${prefix}-${stamp}`,
      created_at: new Date().toISOString(),
    };
  }

  it('seeds the instruction file inside the read-only directory, not the group root', () => {
    const group = makeGroup('test-group-seed');
    const groupDir = path.resolve(GROUPS_DIR, group.folder);
    try {
      initGroupFilesystem(group, { instructions: 'This is a test instruction for the group.' });

      const seeded = path.join(groupDir, '.agent-instructions', 'CLAUDE.local.md');
      expect(fs.readFileSync(seeded, 'utf8')).toBe('This is a test instruction for the group.\n');
      expect(fs.existsSync(path.join(groupDir, 'CLAUDE.local.md'))).toBe(false);
    } finally {
      fs.rmSync(groupDir, { recursive: true, force: true });
    }
  });

  it('does not overwrite an existing instruction file', () => {
    const group = makeGroup('test-group-existing');
    const groupDir = path.resolve(GROUPS_DIR, group.folder);
    const instructionsDir = path.join(groupDir, '.agent-instructions');
    fs.mkdirSync(instructionsDir, { recursive: true });
    fs.writeFileSync(path.join(instructionsDir, 'CLAUDE.local.md'), 'Custom rules');
    try {
      initGroupFilesystem(group, { instructions: 'Should be ignored' });

      expect(fs.readFileSync(path.join(instructionsDir, 'CLAUDE.local.md'), 'utf8')).toBe('Custom rules');
    } finally {
      fs.rmSync(groupDir, { recursive: true, force: true });
    }
  });

  it('does not seed a second copy while the root file still awaits migration', () => {
    const group = makeGroup('test-group-unmigrated');
    const groupDir = path.resolve(GROUPS_DIR, group.folder);
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(path.join(groupDir, 'CLAUDE.local.md'), 'old location');
    try {
      initGroupFilesystem(group, { instructions: 'Should be ignored' });

      expect(fs.existsSync(path.join(groupDir, '.agent-instructions', 'CLAUDE.local.md'))).toBe(false);
    } finally {
      fs.rmSync(groupDir, { recursive: true, force: true });
    }
  });

  it('writes no Claude settings file: Claude reads none from the agent-writable home', () => {
    const group = makeGroup('test-group-nosettings');
    const sessionsDir = path.join(DATA_DIR, 'v2-sessions', group.id);
    try {
      initGroupFilesystem(group);
      expect(fs.existsSync(path.join(sessionsDir, '.claude-shared'))).toBe(true);
      expect(fs.existsSync(path.join(sessionsDir, '.claude-shared', 'settings.json'))).toBe(false);
    } finally {
      fs.rmSync(path.resolve(GROUPS_DIR, group.folder), { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });
});
