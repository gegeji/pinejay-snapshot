import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/nanoclaw-transient-run-conversations-test';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});
vi.mock('../../shared/log.js', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const { initTestDb, closeDb, runMigrations, createAgentGroup } = await import('../../shared/db/index.js');
const { resolveAuditorRunSession, sessionDir, outboundDbPath } = await import('../session/session-manager.js');
const { archiveRunConversations, readCheckRunConversation, transcriptArchiveRoot } =
  await import('./transient-run-conversations.js');
const Database = (await import('better-sqlite3')).default;

const CLAUDE_UUID = '11111111-2222-4333-8444-555555555555';
const OTHER_UUID = '99999999-2222-4333-8444-555555555555';
const GROUP = 'chronicle_auditor';

function claudeLine(text: string): string {
  return JSON.stringify({
    type: 'user',
    uuid: 'u1',
    parentUuid: null,
    promptId: 'p1',
    timestamp: '2026-10-01T10:00:00.000Z',
    sessionId: CLAUDE_UUID,
    message: { role: 'user', content: text },
  });
}

const rolloutLine = JSON.stringify({
  timestamp: '2026-10-01T10:00:05.000Z',
  type: 'event_msg',
  payload: { type: 'agent_message', message: 'synthetic codex answer' },
});

function newSession(runKey: string): string {
  return resolveAuditorRunSession(GROUP, runKey).session.id;
}

function addRollout(sessionId: string): void {
  const dir = path.join(sessionDir(GROUP, sessionId), 'codex', 'sessions', '2026', '10', '01');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rollout-2026-10-01T10-00-00-aaaa.jsonl'), `${rolloutLine}\n`);
}

function addClaude(sessionId: string, uuid = CLAUDE_UUID, suffix = '.jsonl'): void {
  const dir = path.join(TEST_DIR, 'v2-sessions', GROUP, '.claude-shared', 'projects', '-workspace-agent');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${uuid}${suffix}`), `${claudeLine('synthetic claude prompt')}\n`);
  const db = new Database(outboundDbPath(GROUP, sessionId));
  db.prepare(`INSERT OR REPLACE INTO session_state (key, value, updated_at) VALUES (?, ?, datetime('now'))`).run(
    `transcript-history:claude:${uuid}`,
    uuid,
  );
  db.close();
}

const texts = (r: ReturnType<typeof readCheckRunConversation>) => r.items.map((i) => i.text ?? '').join('\n');

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  runMigrations(initTestDb());
  createAgentGroup({
    id: GROUP,
    name: GROUP,
    folder: GROUP,
    created_at: new Date().toISOString(),
  });
});

afterEach(() => {
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('check run conversation', () => {
  it('reads a live session from its Codex rollouts and claimed Claude files, rotated ones included', () => {
    const id = newSession('live');
    addRollout(id);
    addClaude(id, CLAUDE_UUID, '.jsonl.rotated-1790000000000');
    addClaude(newSession('other'), OTHER_UUID);

    const result = readCheckRunConversation(id);
    expect(result).toMatchObject({ source: 'session', reason: null });
    expect(texts(result)).toContain('synthetic codex answer');
    expect(texts(result)).toContain('synthetic claude prompt');
    expect(result.files).toHaveLength(2);
  });

  it('keeps only the records inside a requested time window', () => {
    const id = newSession('window');
    addRollout(id);
    addClaude(id);
    const at = (iso: string) => Date.parse(iso);
    const later = readCheckRunConversation(id, {
      from: at('2026-10-01T10:00:03.000Z'),
      until: at('2026-10-01T10:00:09.000Z'),
    });
    expect(texts(later)).toContain('synthetic codex answer');
    expect(texts(later)).not.toContain('synthetic claude prompt');
    const none = readCheckRunConversation(id, {
      from: at('2026-10-01T11:00:00.000Z'),
      until: at('2026-10-01T11:00:09.000Z'),
    });
    expect(none.items).toEqual([]);
  });

  it('keeps the conversation readable from the archive after the directory is deleted', () => {
    const id = newSession('archived');
    addRollout(id);
    addClaude(id);
    const archived = archiveRunConversations({ id, agent_group_id: GROUP });
    expect(archived).toMatchObject({ status: 'archived', files: 2 });
    expect(archiveRunConversations({ id, agent_group_id: GROUP }).status).toBe('existing');
    const dir = path.join(transcriptArchiveRoot(), GROUP, id);
    expect(fs.readdirSync(dir).sort()).toEqual(['001-codex.jsonl.gz', '002-claude.jsonl.gz', 'manifest.json']);

    fs.rmSync(sessionDir(GROUP, id), { recursive: true });
    const result = readCheckRunConversation(id);
    expect(result).toMatchObject({ source: 'archive', reason: null });
    expect(texts(result)).toContain('synthetic codex answer');
    expect(texts(result)).toContain('synthetic claude prompt');
  });

  it('says why when there is nothing to show', () => {
    expect(readCheckRunConversation(null).reason).toBe('rule_run');

    const gone = newSession('gone');
    fs.rmSync(sessionDir(GROUP, gone), { recursive: true });
    expect(readCheckRunConversation(gone)).toMatchObject({ source: null, reason: 'reclaimed_before_archive' });

    const empty = newSession('empty');
    archiveRunConversations({ id: empty, agent_group_id: GROUP });
    fs.rmSync(sessionDir(GROUP, empty), { recursive: true });
    expect(readCheckRunConversation(empty)).toMatchObject({ source: 'archive', reason: 'no_records' });
    expect(readCheckRunConversation(newSession('no-files'))).toMatchObject({ reason: 'no_records' });
  });

  it('does not trust an archive whose checksum no longer matches', () => {
    const id = newSession('corrupt');
    addRollout(id);
    archiveRunConversations({ id, agent_group_id: GROUP });
    fs.rmSync(sessionDir(GROUP, id), { recursive: true });
    fs.writeFileSync(path.join(transcriptArchiveRoot(), GROUP, id, '001-codex.jsonl.gz'), 'not gzip');

    const result = readCheckRunConversation(id);
    expect(result).toMatchObject({ source: 'archive', reason: 'archive_unreadable', items: [] });
    expect(result.readErrors).toHaveLength(1);
  });

  it('leaves no archive behind when a file cannot be stored', () => {
    const id = newSession('fails');
    addRollout(id);
    fs.mkdirSync(transcriptArchiveRoot(), { recursive: true });
    fs.writeFileSync(path.join(transcriptArchiveRoot(), GROUP), 'blocked');
    expect(() => archiveRunConversations({ id, agent_group_id: GROUP })).toThrow();
    expect(fs.existsSync(sessionDir(GROUP, id))).toBe(true);
  });

  describe('archiving never records a listing it could not complete', () => {
    const projectsDir = () => path.join(TEST_DIR, 'v2-sessions', GROUP, '.claude-shared', 'projects');
    const noManifest = (id: string) => {
      const root = path.join(transcriptArchiveRoot(), GROUP);
      expect(fs.existsSync(path.join(root, id))).toBe(false);
      expect(fs.existsSync(root) ? fs.readdirSync(root).filter((n) => n.startsWith(id)) : []).toEqual([]);
      expect(fs.existsSync(sessionDir(GROUP, id))).toBe(true);
    };

    it('refuses when the Claude record directory cannot be read', () => {
      const id = newSession('claude-dir-denied');
      addClaude(id);
      fs.chmodSync(projectsDir(), 0o000);
      try {
        expect(() => archiveRunConversations({ id, agent_group_id: GROUP })).toThrow(/EACCES|EPERM/);
      } finally {
        fs.chmodSync(projectsDir(), 0o755);
      }
      noManifest(id);
    });

    it('refuses when the Codex rollout directory cannot be read', () => {
      const id = newSession('codex-dir-denied');
      addRollout(id);
      const sessions = path.join(sessionDir(GROUP, id), 'codex', 'sessions');
      fs.chmodSync(sessions, 0o000);
      try {
        expect(() => archiveRunConversations({ id, agent_group_id: GROUP })).toThrow(/EACCES|EPERM/);
      } finally {
        fs.chmodSync(sessions, 0o755);
      }
      noManifest(id);
    });

    it('refuses when the outbound database is damaged', () => {
      const id = newSession('damaged-outbound');
      addClaude(id);
      fs.writeFileSync(outboundDbPath(GROUP, id), 'this is not a database'.repeat(200));
      expect(() => archiveRunConversations({ id, agent_group_id: GROUP })).toThrow();
      noManifest(id);
    });

    it('refuses when a claimed Claude file is not on disk', () => {
      const id = newSession('claimed-missing');
      addClaude(id);
      fs.rmSync(path.join(projectsDir(), '-workspace-agent', `${CLAUDE_UUID}.jsonl`));
      expect(() => archiveRunConversations({ id, agent_group_id: GROUP })).toThrow(/not on disk/);
      noManifest(id);
    });

    it('still archives an empty session whose directory and outbound database are absent', () => {
      const id = newSession('nothing-there');
      fs.rmSync(outboundDbPath(GROUP, id));
      expect(archiveRunConversations({ id, agent_group_id: GROUP })).toMatchObject({ status: 'archived', files: 0 });
    });

    it('keeps the session page lenient about the same failures', () => {
      const id = newSession('lenient-read');
      addRollout(id);
      addClaude(id);
      fs.writeFileSync(outboundDbPath(GROUP, id), 'this is not a database'.repeat(200));
      const result = readCheckRunConversation(id);
      expect(result.source).toBe('session');
      expect(texts(result)).toContain('synthetic codex answer');
    });
  });

  it('returns a truncated conversation for a record with a very large number of entries', () => {
    const id = newSession('huge');
    const dir = path.join(sessionDir(GROUP, id), 'codex', 'sessions', '2026', '10', '01');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'rollout-2026-10-01T10-00-00-bbbb.jsonl'),
      `${Array.from({ length: 400_000 }, () => rolloutLine).join('\n')}\n`,
    );
    const result = readCheckRunConversation(id);
    expect(result).toMatchObject({ source: 'session', reason: null });
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.omittedItems).toBeGreaterThan(0);
    expect(result.items.length + result.omittedItems).toBeGreaterThan(150_000);
  });
});
