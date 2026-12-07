import { describe, it, expect, afterEach } from 'bun:test';
import fs from 'fs';
import path from 'path';
import os from 'os';

import { providerSkillHome, readSkillManifestSnapshot } from './skill-manifest-snapshot.js';

function writeSkill(skillsDir: string, name: string, body: string): void {
  const skillDir = path.join(skillsDir, name);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), body);
}

describe('skill-manifest-snapshot', () => {
  let oldHome: string | undefined;
  let home: string | undefined;

  afterEach(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (home) fs.rmSync(home, { recursive: true, force: true });
    home = undefined;
  });

  it('has no per-provider skill home for a provider without manifest-baked resume (e.g. claude)', () => {
    expect(providerSkillHome('claude')).toBeNull();
    expect(readSkillManifestSnapshot('claude')).toBeNull();
  });

  it('fingerprint changes when a skill body changes, and stays stable when it does not', () => {
    oldHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-manifest-snapshot-'));
    process.env.HOME = home;
    const skillsDir = path.join(home, '.codex', 'skills');
    writeSkill(skillsDir, 'ask', '# Ask\n\nGuided article discussion.\n');

    const first = readSkillManifestSnapshot('codex');
    expect(first).not.toBeNull();
    expect(first?.customSkillCount).toBe(1);

    const unchanged = readSkillManifestSnapshot('codex');
    expect(unchanged?.fingerprint).toBe(first?.fingerprint);

    writeSkill(skillsDir, 'ask', '# Ask\n\nGuided article discussion, revised.\n');
    const changed = readSkillManifestSnapshot('codex');
    expect(changed?.fingerprint).not.toBe(first?.fingerprint);
  });
});
