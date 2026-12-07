import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import type { V1ExtractResult, V1Group } from './extract-v1.js';
import { composeGuide, writeGuide } from './guide-compose.js';

const created: string[] = [];

afterEach(() => {
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function v1Group(over: Partial<V1Group> = {}): V1Group {
  return {
    jid: 'tg:-1001',
    name: 'Ops',
    folder: 'ops',
    trigger_pattern: '',
    added_at: '2026-01-01T00:00:00.000Z',
    container_config: null,
    requires_trigger: 1,
    is_main: false,
    inferred_channel_type: 'telegram',
    inferred_is_group: 1,
    ...over,
  };
}

function extractResult(over: Partial<V1ExtractResult> = {}): V1ExtractResult {
  return {
    v1Root: '/tmp/v1',
    outDir: '/tmp/v1/.nanoclaw-migrations/v1-data',
    env: {},
    registeredGroups: [v1Group()],
    sessions: [],
    scheduledTasks: [],
    routerState: {},
    groups: [],
    senderAllowlist: null,
    mountAllowlist: null,
    gitHead: 'abc1234',
    gitMergeBase: null,
    gitUpstreamRef: null,
    appliedSkillMerges: [],
    userAuthoredSkillDirs: [],
    customizedFiles: [],
    channelsInUse: ['telegram'],
    unknownJids: [],
    chatRowCount: 0,
    ownerProposal: { userId: 'telegram:1', source: '.env OWNER_USER_ID', confidence: 'high' },
    requiredChannelSkills: ['/add-telegram'],
    ...over,
  };
}

describe('composeGuide header', () => {
  it('records the v1 root, HEAD and owner proposal', () => {
    const md = composeGuide(extractResult());
    expect(md).toContain('v1 root: `/tmp/v1`');
    expect(md).toContain('v1 HEAD: `abc1234`');
    expect(md).toContain('Owner: `telegram:1` (confidence: high, source: .env OWNER_USER_ID)');
  });

  it('says the owner will be prompted for when inference failed', () => {
    const md = composeGuide(extractResult({ ownerProposal: { userId: null, source: 'none', confidence: 'none' } }));
    expect(md).toContain('(unresolved — will prompt)');
  });
});

describe('composeGuide seed plan', () => {
  it('collapses several messaging groups sharing a folder into one agent group', () => {
    const md = composeGuide(
      extractResult({
        registeredGroups: [
          v1Group({ jid: 'tg:-1001', folder: 'ops', name: 'Ops' }),
          v1Group({ jid: 'tg:-1002', folder: 'ops', name: 'Ops Secondary' }),
          v1Group({ jid: 'tg:-1003', folder: 'lab', name: 'Lab' }),
        ],
      }),
    );
    expect(md).toContain('**Agent groups** (2)');
    expect(md).toContain('**Messaging groups + wirings** (3)');
    expect(md).toContain('- `ops` — Ops');
    expect(md).toContain('- `lab` — Lab');
  });

  it('shows an explicit v1 trigger pattern as pattern mode', () => {
    const md = composeGuide({
      ...extractResult({ registeredGroups: [v1Group({ trigger_pattern: '^!ops' })] }),
    });
    expect(md).toContain('| telegram | `tg:-1001` | `ops` | pattern | `^!ops` |');
  });

  it('maps requires_trigger=0 to the always-engage sentinel pattern', () => {
    const md = composeGuide(extractResult({ registeredGroups: [v1Group({ requires_trigger: 0 })] }));
    expect(md).toContain('| telegram | `tg:-1001` | `ops` | pattern | `.` |');
  });

  it('maps a trigger-required row with no pattern to mention mode', () => {
    const md = composeGuide(extractResult({ registeredGroups: [v1Group({ requires_trigger: 1 })] }));
    expect(md).toContain('| telegram | `tg:-1001` | `ops` | mention | — |');
  });

  it('lists unclassified JIDs, such as a v1 Slack group, as skipped by the seeder', () => {
    const md = composeGuide(
      extractResult({
        registeredGroups: [
          v1Group(),
          v1Group({ jid: 'slack:C0123', folder: 'team', inferred_channel_type: 'unknown' }),
        ],
        unknownJids: ['slack:C0123'],
      }),
    );
    expect(md).toContain('| **UNKNOWN** | `slack:C0123` | `team` |');
    expect(md).toContain('1 JID(s) could not be classified');
    expect(md).toContain('The seeder skips their messaging groups and migrates the rest');
    expect(md).not.toContain('/add-slack');
  });
});

describe('composeGuide skills section', () => {
  it('lists required channel skills as an unchecked checklist', () => {
    const md = composeGuide(extractResult({ requiredChannelSkills: ['/add-telegram', '/add-discord'] }));
    expect(md).toContain('- [ ] `/add-telegram`');
    expect(md).toContain('- [ ] `/add-discord`');
  });

  it('lists previously applied non-channel skills separately from the required ones', () => {
    const md = composeGuide(
      extractResult({
        requiredChannelSkills: ['/add-telegram'],
        appliedSkillMerges: [
          { branch: 'skill/telegram', merge_commit: 'aaa', v2_install: '/add-telegram' },
          { branch: 'skill/dashboard', merge_commit: 'bbb', v2_install: '/add-dashboard' },
        ],
      }),
    );
    expect(md).toContain('**Other previously-applied skills:**');
    expect(md).toContain('- [ ] `/add-dashboard` (was `skill/dashboard`)');
    expect(md.match(/\/add-telegram/g)).toHaveLength(1);
  });

  it('says none when there is nothing to install', () => {
    const md = composeGuide(extractResult({ requiredChannelSkills: [], appliedSkillMerges: [] }));
    expect(md).toContain('## Skills to install (in order)\n\n_(none)_');
  });
});

describe('composeGuide translate section', () => {
  it('promises member rows when the allowlist has explicit entries', () => {
    const md = composeGuide(extractResult({ senderAllowlist: { chats: { 'tg:-1001': { allow: ['tg:1'] } } } }));
    expect(md).toContain('Sender allowlist explicit entries');
  });

  it('tells the operator to set unknown_sender_policy when the allowlist was a wildcard', () => {
    const md = composeGuide(extractResult({ senderAllowlist: { default: { allow: '*' } } }));
    expect(md).toContain('unknown_sender_policy');
  });
});

describe('composeGuide rebuild and deferred sections', () => {
  it('ranks customized files by churn and truncates the tail', () => {
    const files = Array.from({ length: 22 }, (_, i) => ({
      path: `src/file-${i}.ts`,
      additions: i,
      deletions: 0,
    }));
    const md = composeGuide(extractResult({ customizedFiles: files }));
    expect(md).toContain('- `src/file-21.ts` (+21 / -0)');
    expect(md).toContain('… and 2 more');
    expect(md).not.toContain('- `src/file-0.ts`');
  });

  it('states there is nothing to rebuild when no files changed', () => {
    expect(composeGuide(extractResult())).toContain('_No user-authored source customizations detected._');
  });

  it('defers scheduled tasks and v1 chat rows with counts', () => {
    const md = composeGuide(extractResult({ scheduledTasks: [{}, {}], chatRowCount: 17 }));
    expect(md).toContain('**2 scheduled task(s)**');
    expect(md).toContain('**17 chat metadata row(s)**');
  });

  it('says nothing is deferred when there are no tasks or chat rows', () => {
    expect(composeGuide(extractResult())).toContain('_(nothing deferred)_');
  });
});

describe('writeGuide', () => {
  it('writes guide.md under .nanoclaw-migrations in the v1 tree', () => {
    const v1Root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-guide-'));
    created.push(v1Root);
    const ex = extractResult({ v1Root, outDir: path.join(v1Root, '.nanoclaw-migrations', 'v1-data') });

    const written = writeGuide(ex);

    expect(written).toBe(path.join(v1Root, '.nanoclaw-migrations', 'guide.md'));
    const body = fs.readFileSync(written, 'utf-8');
    const stripGenerated = (s: string) => s.replace(/^Generated: .*$/m, 'Generated: <ts>');
    expect(stripGenerated(body)).toBe(stripGenerated(composeGuide(ex)));
    expect(body).toContain('# NanoClaw v1→v2 Migration Guide');
  });
});
