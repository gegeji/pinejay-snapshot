import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import Database from 'better-sqlite3';

import { runExtract } from './extract-v1.js';

let v1Root: string;
let fakeHome: string;
let realHome: string | undefined;

beforeEach(() => {
  v1Root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-extract-v1-'));
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-extract-home-'));
  realHome = process.env.HOME;
  process.env.HOME = fakeHome;
});

afterEach(() => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  fs.rmSync(v1Root, { recursive: true, force: true });
  fs.rmSync(fakeHome, { recursive: true, force: true });
});

function writeEnv(content: string): void {
  fs.writeFileSync(path.join(v1Root, '.env'), content);
}

function writeHomeConfig(name: string, data: unknown): void {
  const dir = path.join(fakeHome, '.config', 'nanoclaw');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), typeof data === 'string' ? data : JSON.stringify(data));
}

interface GroupRowInput {
  jid: string;
  name?: string;
  folder?: string;
  trigger_pattern?: string;
  container_config?: string | null;
  requires_trigger?: number | null;
  is_main?: number | null;
}

function writeV1Db(groups: GroupRowInput[], extras = true): void {
  const dir = path.join(v1Root, 'store');
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'messages.db'));
  db.exec(`CREATE TABLE registered_groups (
    jid TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    folder TEXT NOT NULL UNIQUE,
    trigger_pattern TEXT NOT NULL,
    added_at TEXT NOT NULL,
    container_config TEXT,
    requires_trigger INTEGER DEFAULT 1,
    is_main INTEGER DEFAULT 0
  )`);
  for (const g of groups) {
    db.prepare(
      `INSERT INTO registered_groups
         (jid, name, folder, trigger_pattern, added_at, container_config, requires_trigger, is_main)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      g.jid,
      g.name ?? 'Group',
      g.folder ?? g.jid.replace(/[^a-z0-9]/gi, '-'),
      g.trigger_pattern ?? '',
      '2026-01-01T00:00:00.000Z',
      g.container_config ?? null,
      g.requires_trigger ?? 1,
      g.is_main ?? 0,
    );
  }
  if (extras) {
    db.exec(`CREATE TABLE sessions (group_folder TEXT, session_id TEXT)`);
    db.prepare('INSERT INTO sessions (group_folder, session_id) VALUES (?, ?)').run('ops', 'sess-1');
    db.exec(`CREATE TABLE scheduled_tasks (
      id TEXT, group_folder TEXT, chat_jid TEXT, prompt TEXT, schedule_type TEXT,
      schedule_value TEXT, context_mode TEXT, status TEXT, created_at TEXT
    )`);
    const task = db.prepare(
      `INSERT INTO scheduled_tasks
         (id, group_folder, chat_jid, prompt, schedule_type, schedule_value, context_mode, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    task.run('t1', 'ops', 'tg:-1001', 'daily digest', 'cron', '0 9 * * *', 'isolated', 'active', 'x');
    task.run('t2', 'ops', 'tg:-1001', 'old task', 'cron', '0 9 * * *', 'isolated', 'completed', 'x');
    db.exec(`CREATE TABLE router_state (key TEXT, value TEXT)`);
    db.prepare('INSERT INTO router_state (key, value) VALUES (?, ?)').run('last_seen', '42');
    db.exec(`CREATE TABLE chats (jid TEXT)`);
    db.prepare('INSERT INTO chats (jid) VALUES (?)').run('tg:-1001');
  }
  db.close();
}

function readArtifact<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(v1Root, '.nanoclaw-migrations', 'v1-data', name), 'utf-8')) as T;
}

describe('runExtract .env filtering', () => {
  it('copies only allowlisted keys and leaves secrets behind', async () => {
    writeEnv(
      [
        'ASSISTANT_NAME="Andy"',
        "TZ='Asia/Shanghai'",
        'ANTHROPIC_API_KEY=sk-ant-secret',
        'CLAUDE_CODE_OAUTH_TOKEN=oauth-secret',
        'TELEGRAM_BOT_TOKEN=123:abc',
        'OWNER_PHONE=15551234567',
        '# comment=ignored',
        'MALFORMED_LINE',
        'CONTAINER_TIMEOUT=',
      ].join('\n'),
    );

    const result = await runExtract(v1Root);

    expect(result.env).toEqual({
      ASSISTANT_NAME: 'Andy',
      TZ: 'Asia/Shanghai',
      OWNER_PHONE: '15551234567',
    });
    const onDisk = readArtifact<Record<string, string>>('env.json');
    expect(onDisk).toEqual(result.env);
    expect(JSON.stringify(onDisk)).not.toContain('sk-ant-secret');
  });

  it('tolerates a v1 install with no .env at all', async () => {
    const result = await runExtract(v1Root);
    expect(result.env).toEqual({});
  });
});

describe('runExtract v1 DB reading', () => {
  it('infers channel type and is_group for every registered group', async () => {
    writeV1Db([
      { jid: 'tg:-1001', folder: 'ops', name: 'Ops', trigger_pattern: '^!ops' },
      { jid: '15551234567@s.whatsapp.net', folder: 'dm', name: 'DM', is_main: 1 },
    ]);

    const result = await runExtract(v1Root);

    expect(result.registeredGroups).toHaveLength(2);
    const ops = result.registeredGroups.find((g) => g.folder === 'ops');
    expect(ops).toMatchObject({ inferred_channel_type: 'telegram', inferred_is_group: 1, trigger_pattern: '^!ops' });
    const dm = result.registeredGroups.find((g) => g.folder === 'dm');
    expect(dm).toMatchObject({ inferred_channel_type: 'whatsapp', inferred_is_group: 0, is_main: true });
    expect(result.channelsInUse.sort()).toEqual(['telegram', 'whatsapp']);
    expect(result.requiredChannelSkills.sort()).toEqual(['/add-telegram', '/add-whatsapp']);
  });

  it('collects unclassifiable JIDs and keeps them out of the required-skill list', async () => {
    writeV1Db([
      { jid: 'sms:+15551234567', folder: 'sms' },
      { jid: 'slack:C0123', folder: 'team' },
      { jid: 'tg:-1001', folder: 'ops' },
    ]);

    const result = await runExtract(v1Root);

    expect(result.unknownJids.sort()).toEqual(['slack:C0123', 'sms:+15551234567']);
    expect(result.channelsInUse).toEqual(['telegram']);
    expect(result.requiredChannelSkills).toEqual(['/add-telegram']);
  });

  it('parses container_config JSON and degrades to null when it is corrupt', async () => {
    writeV1Db([
      { jid: 'tg:-1001', folder: 'ops', container_config: '{"timeout":600}' },
      { jid: 'tg:-1002', folder: 'lab', container_config: '{not json' },
    ]);

    const result = await runExtract(v1Root);

    expect(result.registeredGroups.find((g) => g.folder === 'ops')?.container_config).toEqual({ timeout: 600 });
    expect(result.registeredGroups.find((g) => g.folder === 'lab')?.container_config).toBeNull();
  });

  it('defaults a null requires_trigger to trigger-required', async () => {
    writeV1Db([{ jid: 'tg:-1001', folder: 'ops', requires_trigger: null }]);
    const result = await runExtract(v1Root);
    expect(result.registeredGroups[0].requires_trigger).toBe(1);
  });

  it('reads only active and paused scheduled tasks', async () => {
    writeV1Db([{ jid: 'tg:-1001', folder: 'ops' }]);
    const result = await runExtract(v1Root);
    expect(result.scheduledTasks).toHaveLength(1);
    expect(result.scheduledTasks[0]).toMatchObject({ id: 't1', status: 'active' });
  });

  it('reads sessions, router state and the chat row count', async () => {
    writeV1Db([{ jid: 'tg:-1001', folder: 'ops' }]);
    const result = await runExtract(v1Root);
    expect(result.sessions).toEqual([{ group_folder: 'ops', session_id: 'sess-1' }]);
    expect(result.routerState).toEqual({ last_seen: '42' });
    expect(result.chatRowCount).toBe(1);
  });

  it('still extracts from an older DB that lacks the optional tables', async () => {
    writeV1Db([{ jid: 'tg:-1001', folder: 'ops' }], false);
    const result = await runExtract(v1Root);
    expect(result.registeredGroups).toHaveLength(1);
    expect(result.sessions).toEqual([]);
    expect(result.scheduledTasks).toEqual([]);
    expect(result.routerState).toEqual({});
    expect(result.chatRowCount).toBe(0);
  });

  it('returns an empty bundle when there is no v1 DB', async () => {
    const result = await runExtract(v1Root);
    expect(result.registeredGroups).toEqual([]);
    expect(result.unknownJids).toEqual([]);
  });
});

describe('runExtract host config and groups directory', () => {
  it('picks up the v1 sender and mount allowlists from HOME', async () => {
    writeHomeConfig('sender-allowlist.json', { chats: { 'tg:-1001': { allow: ['tg:777'] } } });
    writeHomeConfig('mount-allowlist.json', { paths: ['/Users/someone/notes'] });

    const result = await runExtract(v1Root);

    expect(result.senderAllowlist).toEqual({ chats: { 'tg:-1001': { allow: ['tg:777'] } } });
    expect(result.mountAllowlist).toEqual({ paths: ['/Users/someone/notes'] });
  });

  it('treats a corrupt allowlist as absent instead of failing the extract', async () => {
    writeHomeConfig('sender-allowlist.json', '{ not json');
    const result = await runExtract(v1Root);
    expect(result.senderAllowlist).toBeNull();
    expect(readArtifact('sender-allowlist.json')).toEqual({});
  });

  it('records per-group CLAUDE.md presence and size for the copy-over step', async () => {
    const dir = path.join(v1Root, 'groups', 'ops');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Ops\n');
    fs.mkdirSync(path.join(v1Root, 'groups', 'lab'), { recursive: true });
    fs.writeFileSync(path.join(v1Root, 'groups', 'not-a-dir.txt'), 'ignored');

    const result = await runExtract(v1Root);

    const ops = result.groups.find((g) => g.folder === 'ops');
    expect(ops?.has_claude_md).toBe(true);
    expect(ops?.claude_md_bytes).toBe(6);
    expect(ops?.files).toContain('CLAUDE.md');
    expect(result.groups.find((g) => g.folder === 'lab')).toMatchObject({
      has_claude_md: false,
      claude_md_bytes: 0,
    });
    expect(result.groups.map((g) => g.folder)).not.toContain('not-a-dir.txt');
  });

  it('reports no git state for a v1 tree that is not a git checkout', async () => {
    const result = await runExtract(v1Root);
    expect(result.gitHead).toBe('');
    expect(result.gitMergeBase).toBeNull();
    expect(result.gitUpstreamRef).toBeNull();
    expect(result.appliedSkillMerges).toEqual([]);
    expect(result.customizedFiles).toEqual([]);
  });
});

describe('runExtract artifacts', () => {
  it('writes every file the seeder reads, plus the owner proposal', async () => {
    writeEnv('OWNER_PHONE=15551234567\n');
    writeV1Db([{ jid: 'tg:-1001', folder: 'ops' }]);

    const result = await runExtract(v1Root);

    const outDir = path.join(v1Root, '.nanoclaw-migrations', 'v1-data');
    expect(result.outDir).toBe(outDir);
    expect(fs.readdirSync(outDir).sort()).toEqual([
      'applied-skills.json',
      'env.json',
      'git-customizations.json',
      'groups.json',
      'mount-allowlist.json',
      'owner.json',
      'registered-groups.json',
      'router-state.json',
      'scheduled-tasks.json',
      'sender-allowlist.json',
      'sessions.json',
    ]);
    expect(readArtifact('owner.json')).toEqual({
      userId: 'phone:+15551234567',
      source: '.env OWNER_PHONE',
      confidence: 'high',
    });
  });

  it('is safe to re-run — a second extract overwrites the same artifacts', async () => {
    writeV1Db([{ jid: 'tg:-1001', folder: 'ops' }]);
    await runExtract(v1Root);
    const second = await runExtract(v1Root);
    expect(second.registeredGroups).toHaveLength(1);
    expect(readArtifact<unknown[]>('registered-groups.json')).toHaveLength(1);
  });
});
