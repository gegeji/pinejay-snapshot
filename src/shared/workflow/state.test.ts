import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';

import {
  appendAudit,
  loadIntegrationsState,
  loadSessionsState,
  loadTopicsState,
  saveSessionsState,
  saveTopicsState,
} from './state.js';

function tempRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-workflow-'));
  fs.mkdirSync(path.join(root, 'coordination'));
  return root;
}

describe('workflow state IO', () => {
  it('loads empty defaults when tracked state files are missing', () => {
    const root = tempRepo();
    expect(loadTopicsState(root)).toEqual({ topics: [] });
    expect(loadIntegrationsState(root)).toEqual({ integrations: [] });
  });

  it('reads a topic written without its optional fields and keeps fields it does not know', () => {
    const root = tempRepo();
    const file = path.join(root, 'coordination', 'topics.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        topics: [
          {
            slug: 'old-topic',
            status: 'closed',
            branch: 'main',
            scope: [],
            startedAt: '2026-05-05T20:00:00+08:00',
            note: 'written by another version',
          },
        ],
      }),
    );
    expect(loadTopicsState(root)).toEqual({
      topics: [
        {
          slug: 'old-topic',
          status: 'closed',
          branch: 'main',
          worktree: null,
          plan: null,
          scope: [],
          startedAt: '2026-05-05T20:00:00+08:00',
          closePlan: null,
          note: 'written by another version',
        },
      ],
    });
  });

  it('sets aside a state file that parses but has the wrong shape, as it does a torn one', () => {
    const root = tempRepo();
    const file = path.join(root, 'coordination', 'local-sessions.json');
    fs.writeFileSync(file, JSON.stringify({ sessions: [{ id: 'codex-1', tool: 'vim' }] }));
    expect(loadSessionsState(root)).toEqual({ sessions: [] });
    expect(fs.existsSync(file)).toBe(false);
    const kept = fs
      .readdirSync(path.join(root, 'coordination'))
      .filter((name) => name.startsWith('local-sessions.json.corrupt-'));
    expect(kept).toHaveLength(1);
  });

  it('round-trips topics and sessions state', () => {
    const root = tempRepo();
    const topics = {
      topics: [
        {
          slug: 'workflow-coordination',
          status: 'active' as const,
          branch: 'main',
          worktree: null,
          plan: 'workflow-coordination-guard.md',
          scope: ['src/shared/workflow/**'],
          startedAt: '2026-05-05T20:00:00+08:00',
          closePlan: 'Commit and verify on trunk.',
        },
      ],
    };
    saveTopicsState(root, topics);
    expect(loadTopicsState(root)).toEqual(topics);

    const sessions = {
      sessions: [
        {
          id: 'codex-1',
          tool: 'codex' as const,
          cwd: root,
          branch: 'main',
          topic: 'workflow-coordination',
          intent: 'test session state',
          heartbeatAt: '2026-05-05T20:00:01+08:00',
        },
      ],
    };
    saveSessionsState(root, sessions);
    expect(loadSessionsState(root)).toEqual(sessions);
  });

  it('writes state atomically, leaving no temp files behind', () => {
    const root = tempRepo();
    saveTopicsState(root, { topics: [] });
    const leftovers = fs.readdirSync(path.join(root, 'coordination')).filter((n) => n.includes('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('recovers from a corrupt state file instead of crashing the guard (WG-5)', () => {
    const root = tempRepo();
    const file = path.join(root, 'coordination', 'topics.json');
    fs.writeFileSync(file, '{"topics":[]}\n  }\n  ]\n}\n');

    expect(loadTopicsState(root)).toEqual({ topics: [] });

    const quarantined = fs
      .readdirSync(path.join(root, 'coordination'))
      .filter((n) => n.startsWith('topics.json.corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, 'coordination', quarantined[0]), 'utf8')).toContain('{"topics":[]}');

    const topics = { topics: [] };
    saveTopicsState(root, topics);
    expect(loadTopicsState(root)).toEqual(topics);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('appends audit records as json lines', () => {
    const root = tempRepo();
    appendAudit(root, {
      event: 'bypass',
      branch: 'main',
      cwd: root,
      reason: 'guard recovery test',
      timestamp: 'caller-controlled',
    });

    const lines = fs
      .readFileSync(path.join(root, 'coordination', 'audit.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    expect(parsed).toMatchObject({
      event: 'bypass',
      branch: 'main',
      cwd: root,
      reason: 'guard recovery test',
    });
    expect(parsed.timestamp).not.toBe('caller-controlled');
    expect(Number.isNaN(Date.parse(parsed.timestamp))).toBe(false);
  });
});
