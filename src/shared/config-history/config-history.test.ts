import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { classifyInstructionPath, GROUP_INSTRUCTION_FILES } from './allowlist.js';
import { INSTRUCTION_FILE_PATHS } from '../groups-host/agent-instruction-files.js';
import { scanForCredentials } from './credential-scan.js';
import { GroupPathError, instructionHistoryPath } from './group-paths.js';
import { findUnrecordedChanges, recordInstructionSnapshot } from './recorder.js';
import { commitHistoryEntries, listHistoryPaths, readHistoryEntry } from './store.js';
import type { AgentGroup } from '../types.js';

const tmpDirs: string[] = [];
let groupsRoot: string;

vi.mock('../groups-host/group-folder.js', () => ({
  resolveGroupFolderPath: (folder: string) => path.join(groupsRoot, folder),
}));

function tmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function group(id: string, folder = id): AgentGroup {
  return { id, name: id, folder, created_at: '2026-08-14T00:00:00.000Z' };
}

function writeGroupFile(folder: string, relativePath: string, content: string): void {
  const full = path.join(groupsRoot, folder, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

beforeEach(() => {
  groupsRoot = tmp('nanoclaw-groups-');
});

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('instructionHistoryPath', () => {
  it('keys history on the stable id, not the mutable folder', () => {
    expect(instructionHistoryPath(group('chronicle_agent', 'chronicle'), 'CLAUDE.local.md')).toBe(
      'groups/chronicle_agent/CLAUDE.local.md',
    );
  });

  it('rejects a traversal that would plant history under another group', () => {
    expect(() => instructionHistoryPath(group('a'), '../b/CLAUDE.local.md')).toThrow(GroupPathError);
  });

  it('rejects an absolute path', () => {
    expect(() => instructionHistoryPath(group('a'), '/etc/passwd')).toThrow(GroupPathError);
  });

  it('rejects a non-normalized path that would give one file two names', () => {
    expect(() => instructionHistoryPath(group('a'), 'x/./CLAUDE.local.md')).toThrow(/normalized/);
  });
});

describe('classifyInstructionPath', () => {
  it('tracks the same files the composed CLAUDE.md imports from the read-only directory', () => {
    expect([...GROUP_INSTRUCTION_FILES].sort()).toEqual([...INSTRUCTION_FILE_PATHS].sort());
  });

  it('allows the two standing instruction files', () => {
    expect(classifyInstructionPath('.agent-instructions/CLAUDE.local.md').allowed).toBe(true);
    expect(classifyInstructionPath('.agent-instructions/CLAUDE.static.md').allowed).toBe(true);
  });

  it('refuses generated files by name and says why', () => {
    const decision = classifyInstructionPath('CLAUDE.md');
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/regenerated/);
  });

  it('refuses an ordinary workspace file', () => {
    expect(classifyInstructionPath('notes/research.md').allowed).toBe(false);
  });

  it('allows only the extras the operator approved', () => {
    expect(classifyInstructionPath('skills/x/SKILL.md', ['skills/x/SKILL.md']).allowed).toBe(true);
    expect(classifyInstructionPath('skills/y/SKILL.md', ['skills/x/SKILL.md']).allowed).toBe(false);
  });
});

describe('scanForCredentials', () => {
  it.each([
    ['OpenAI key', 'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz012345'],
    ['Anthropic key', 'key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz'],
    ['GitHub token', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['private key block', '-----BEGIN OPENSSH PRIVATE KEY-----'],
    ['telegram bot token', '1000000001:AAHxyzabcdefghijklmnopqrstuvwxyz01234'],
    ['nmem key', 'NMEM_API_KEY=nmem_abcdefghijklmnopqrstuvwxyz012345'], // gitleaks:allow -- Synthetic fixture or example; no live credential.
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzeW50aGV0aWMiOnRydWV9.c3ludGhldGljLXRlc3Qtc2lnbmF0dXJl'], // gitleaks:allow -- Synthetic fixture or example; no live credential.
  ])('flags a %s', (_label, line) => {
    expect(scanForCredentials(`# notes\n${line}\n`).length).toBeGreaterThan(0);
  });

  it('does not flag ordinary instruction prose', () => {
    const text = [
      '# Persona',
      'You are a careful assistant.',
      'The API key is stored in the vault; never print it.',
      'Use the password manager rather than asking the user.',
    ].join('\n');

    expect(scanForCredentials(text)).toEqual([]);
  });

  it('does not flag a vault or env reference', () => {
    expect(scanForCredentials('api_key: ${OPENAI_API_KEY}\n')).toEqual([]);
    expect(scanForCredentials('token = <vault:telegram/bot>\n')).toEqual([]);
  });

  it('still flags a real secret on a line that also has a reference', () => {
    const findings = scanForCredentials('api_key: ${FOO} sk-proj-abcdefghijklmnopqrstuvwxyz012345\n');
    expect(findings.length).toBeGreaterThan(0);
  });

  it('reports the line number and never the matched text', () => {
    const findings = scanForCredentials('ok\nok\nghp_abcdefghijklmnopqrstuvwxyz0123456789\n');
    expect(findings[0]!.line).toBe(3);
    expect(JSON.stringify(findings)).not.toContain('ghp_');
  });
});

describe('commitHistoryEntries', () => {
  it('creates the bare store and records the first commit', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');

    const result = commitHistoryEntries(
      gitDir,
      [{ historyPath: 'groups/a/.agent-instructions/CLAUDE.local.md', content: Buffer.from('hello\n') }],
      { source: 'test', sessionIds: [], summary: 'first' },
    );

    expect(result.changed).toBe(true);
    expect(listHistoryPaths(gitDir)).toEqual(['groups/a/.agent-instructions/CLAUDE.local.md']);
    expect(readHistoryEntry(gitDir, 'groups/a/.agent-instructions/CLAUDE.local.md')?.toString()).toBe('hello\n');
  });

  it('preserves files a later commit does not mention', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    commitHistoryEntries(
      gitDir,
      [{ historyPath: 'groups/a/.agent-instructions/CLAUDE.local.md', content: Buffer.from('a\n') }],
      {
        source: 'test',
        sessionIds: [],
        summary: 'a',
      },
    );

    commitHistoryEntries(
      gitDir,
      [{ historyPath: 'groups/b/.agent-instructions/CLAUDE.local.md', content: Buffer.from('b\n') }],
      {
        source: 'test',
        sessionIds: [],
        summary: 'b',
      },
    );

    expect(listHistoryPaths(gitDir).sort()).toEqual([
      'groups/a/.agent-instructions/CLAUDE.local.md',
      'groups/b/.agent-instructions/CLAUDE.local.md',
    ]);
  });

  it('makes no commit when the bytes are unchanged', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    const entry = [{ historyPath: 'groups/a/.agent-instructions/CLAUDE.local.md', content: Buffer.from('same\n') }];
    const first = commitHistoryEntries(gitDir, entry, { source: 'test', sessionIds: [], summary: 'one' });

    const second = commitHistoryEntries(gitDir, entry, { source: 'test', sessionIds: [], summary: 'two' });

    expect(second.changed).toBe(false);
    expect(second.commit).toBe(first.commit);
  });

  it('records attribution including every candidate session', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    commitHistoryEntries(
      gitDir,
      [{ historyPath: 'groups/a/.agent-instructions/CLAUDE.local.md', content: Buffer.from('x\n') }],
      {
        source: 'concurrent',
        sessionIds: ['sess-1', 'sess-2'],
        summary: 'overlapping edit',
      },
    );

    const message = execFileSync('git', ['log', '-1', '--format=%B'], {
      env: { ...process.env, GIT_DIR: gitDir },
      encoding: 'utf8',
    });
    expect(message).toContain('source: concurrent');
    expect(message).toContain('sessions: sess-1,sess-2');
  });

  it('refuses two entries for the same path in one commit', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');

    expect(() =>
      commitHistoryEntries(
        gitDir,
        [
          { historyPath: 'groups/a/.agent-instructions/CLAUDE.local.md', content: Buffer.from('1\n') },
          { historyPath: 'groups/a/.agent-instructions/CLAUDE.local.md', content: Buffer.from('2\n') },
        ],
        { source: 'test', sessionIds: [], summary: 'dupe' },
      ),
    ).toThrow(/Duplicate history path/);
  });

  it('never creates a working tree', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    commitHistoryEntries(
      gitDir,
      [{ historyPath: 'groups/a/.agent-instructions/CLAUDE.local.md', content: Buffer.from('x\n') }],
      {
        source: 'test',
        sessionIds: [],
        summary: 'x',
      },
    );

    expect(fs.existsSync(path.join(gitDir, 'groups'))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(gitDir), 'groups'))).toBe(false);
  });
});

describe('recordInstructionSnapshot', () => {
  it('records allowlisted files and reports credential-bearing ones as skipped', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    writeGroupFile('clean', '.agent-instructions/CLAUDE.local.md', '# Persona\nBe careful.\n');
    writeGroupFile(
      'leaky',
      '.agent-instructions/CLAUDE.local.md',
      '# Persona\nOPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz01\n',
    );

    const result = recordInstructionSnapshot({
      gitDir,
      groups: [group('clean'), group('leaky')],
      source: 'snapshot',
      summary: 'first snapshot',
    });

    expect(result.recorded).toEqual([{ groupId: 'clean', relativePath: '.agent-instructions/CLAUDE.local.md' }]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.reason).toMatch(/credential scan/);
    expect(listHistoryPaths(gitDir)).toEqual(['groups/clean/.agent-instructions/CLAUDE.local.md']);
  });

  it('leaves a credential-bearing file untouched on disk', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    const original = '# Persona\nghp_abcdefghijklmnopqrstuvwxyz0123456789\n';
    writeGroupFile('leaky', '.agent-instructions/CLAUDE.local.md', original);

    recordInstructionSnapshot({ gitDir, groups: [group('leaky')], source: 'snapshot', summary: 's' });

    expect(fs.readFileSync(path.join(groupsRoot, 'leaky', '.agent-instructions/CLAUDE.local.md'), 'utf8')).toBe(
      original,
    );
  });

  it('does not report a merely absent file as skipped', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    writeGroupFile('a', '.agent-instructions/CLAUDE.local.md', 'x\n');

    const result = recordInstructionSnapshot({ gitDir, groups: [group('a')], source: 's', summary: 's' });

    expect(result.skipped).toEqual([]);
  });

  it('never records a generated file even when it exists', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    writeGroupFile('a', '.agent-instructions/CLAUDE.local.md', 'x\n');
    writeGroupFile('a', 'CLAUDE.md', 'generated\n');

    recordInstructionSnapshot({ gitDir, groups: [group('a')], source: 's', summary: 's' });

    expect(listHistoryPaths(gitDir)).toEqual(['groups/a/.agent-instructions/CLAUDE.local.md']);
  });

  it('writes history under the id while reading from the folder', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    writeGroupFile('legacy-folder', '.agent-instructions/CLAUDE.local.md', 'x\n');

    recordInstructionSnapshot({
      gitDir,
      groups: [group('stable_id', 'legacy-folder')],
      source: 's',
      summary: 's',
    });

    expect(listHistoryPaths(gitDir)).toEqual(['groups/stable_id/.agent-instructions/CLAUDE.local.md']);
  });
});

describe('findUnrecordedChanges', () => {
  it('reports a file that changed since it was recorded', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    writeGroupFile('a', '.agent-instructions/CLAUDE.local.md', 'v1\n');
    recordInstructionSnapshot({ gitDir, groups: [group('a')], source: 's', summary: 's' });
    writeGroupFile('a', '.agent-instructions/CLAUDE.local.md', 'v2\n');

    const changed = findUnrecordedChanges(gitDir, [group('a')]);

    expect(changed).toHaveLength(1);
    expect(changed[0]!.relativePath).toBe('.agent-instructions/CLAUDE.local.md');
  });

  it('reports nothing when everything matches', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    writeGroupFile('a', '.agent-instructions/CLAUDE.local.md', 'v1\n');
    recordInstructionSnapshot({ gitDir, groups: [group('a')], source: 's', summary: 's' });

    expect(findUnrecordedChanges(gitDir, [group('a')])).toEqual([]);
  });

  it('treats a never-recorded file as changed', () => {
    const gitDir = path.join(tmp('nanoclaw-hist-'), 'config.git');
    writeGroupFile('a', '.agent-instructions/CLAUDE.local.md', 'only on disk\n');

    expect(findUnrecordedChanges(gitDir, [group('a')])).toHaveLength(1);
  });
});
