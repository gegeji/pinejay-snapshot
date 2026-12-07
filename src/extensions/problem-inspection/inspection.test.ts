import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migration125CreateIssueInspections } from '../../shared/db/migrations/125-issue-inspections.js';
import { migration131AddIssueInspectionModel } from '../../shared/db/migrations/131-issue-inspection-model.js';
import { migration126CreateIssueInspectionCoverage } from '../../shared/db/migrations/126-issue-inspection-coverage.js';
import { projectIssues } from '../../core/runtime-board/query-issues.js';
import type { EventView } from '../../core/runtime-board/types-v2.js';
import { buildInspectionBundle } from './inspection-bundle.js';
import {
  beginInspection,
  completeInspection,
  inspectionLimit,
  inspectionView,
  validateInspection,
} from './inspection-store.js';
import { INSPECTION_GROUP, inspectionSourceMounts, prepareInspectionSource } from './inspection-source.js';

const roots: string[] = [];
const dbs: Database.Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const root of roots.splice(0)) {
    execFileSync('chmod', ['-R', 'u+w', root]);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
function fixture(
  firingIssues: (issue: ReturnType<typeof projectIssues>[number]) => ReturnType<typeof projectIssues> = () => [],
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inspection-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'architecture'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/fixture.ts'), 'throw new Error("synthetic failure");');
  fs.writeFileSync(
    path.join(root, 'architecture/ownership.json'),
    JSON.stringify({
      version: 1,
      sharedInterfaces: [],
      components: [
        {
          id: 'fixture',
          files: ['src/fixture.ts'],
          directories: [],
          mayImport: [],
          designSensitive: [],
          spec: 'docs/design/fixture.md',
        },
      ],
    }),
  );
  const db = new Database(':memory:');
  dbs.push(db);
  migration125CreateIssueInspections.up(db);
  migration126CreateIssueInspectionCoverage.up(db);
  migration131AddIssueInspectionModel.up(db);
  db.exec(
    `CREATE TABLE runtime_events(id TEXT,kind TEXT,severity TEXT,occurred_at TEXT,agent_group_id TEXT,session_id TEXT,task_id TEXT,causation_id TEXT,summary TEXT,detail_json TEXT,created_at TEXT);`,
  );
  const event: EventView = {
    id: 'evt-failure',
    kind: 'agent.sdk-error',
    severity: 'error',
    occurredAt: '2026-01-01T12:00:00.000Z',
    agentGroupId: 'synthetic-group',
    sessionId: 'synthetic-session',
    taskId: 'synthetic-task',
    causationId: 'evt-parent',
    summary: 'Synthetic failure',
    detail: { kind: 'agent.sdk-error', error: 'src/fixture.ts:1', componentId: 'fixture' },
  };
  const events = [
    {
      ...event,
      id: 'evt-parent',
      kind: 'schedule.task-started',
      severity: 'info',
      occurredAt: '2026-01-01T11:59:00.000Z',
      causationId: null,
    },
    event,
    {
      ...event,
      id: 'evt-context',
      kind: 'delivery.cancelled',
      causationId: null,
      occurredAt: '2026-01-01T12:02:00.000Z',
    },
    { ...event, id: 'evt-other', sessionId: 'unrelated', taskId: 'other', occurredAt: '2026-01-01T12:01:00.000Z' },
    { ...event, id: 'evt-old', occurredAt: '2026-01-01T10:00:00.000Z' },
  ];
  for (const e of events)
    db.prepare('INSERT INTO runtime_events VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      e.id,
      e.kind,
      e.severity,
      e.occurredAt,
      e.agentGroupId,
      e.sessionId,
      e.taskId,
      e.causationId,
      e.summary,
      JSON.stringify(e.detail),
      e.occurredAt,
    );
  const issue = projectIssues([event], { nowMs: Date.parse(event.occurredAt), includeAllOccurrences: true })[0];
  const source = { directory: root, revision: 'a'.repeat(40) };
  const local = new Date(event.occurredAt);
  const hh = String(local.getHours()).padStart(2, '0');
  const readLogs = vi.fn(() => ({
    lines: [`[${hh}:01:00.000] synthetic-session throwSite=src/fixture.ts:1`],
    readErrors: [],
  }));
  const bundle = buildInspectionBundle({
    db,
    issue,
    source,
    readLogs,
    firingIssues: firingIssues(issue),
    relatedWork: [
      {
        id: 'DEV-synthetic',
        title: 'agent.sdk-error',
        module: 'fixture',
        description: 'Synthetic work',
        status: 'implementing',
      },
    ],
  });
  return { root, db, event, issue, source, bundle, readLogs };
}
function conclusion(bundle: ReturnType<typeof fixture>['bundle']) {
  return {
    issueKey: bundle.issue.issueKey,
    basis: bundle.basis,
    location: { summary: 'Fixture module', components: ['fixture'] },
    cause: { status: 'unknown', text: 'Failure is recorded; cause is not established.', missing: 'No earlier trace' },
    impact: 'Synthetic task failed',
    relatedWork: ['DEV-synthetic'],
    action: { needed: true, text: 'Check the missing trace' },
    evidence: ['evt-failure'],
    fieldEvidence: {
      location: ['src/fixture.ts'],
      cause: ['evt-failure'],
      impact: ['evt-failure'],
      action: ['evt-failure'],
      relatedWork: ['evt-failure'],
    },
    path: {
      scale: 'module',
      groups: [{ id: 'host', name: 'Fixture module' }],
      nodes: [
        { id: 'task', kind: 'actor', name: 'Synthetic task', state: 'ok', evidence: ['evt-parent'] },
        {
          id: 'entry',
          kind: 'stage',
          name: 'Fixture entry',
          note: 'Checks the request',
          state: 'broken',
          group: 'host',
          rules: [
            { name: 'Read', allowed: true },
            { name: 'Write', allowed: false, hit: true },
          ],
          evidence: ['evt-failure'],
        },
        {
          id: 'store',
          kind: 'store',
          name: 'Fixture store',
          state: 'skipped',
          group: 'host',
          evidence: ['src/fixture.ts'],
        },
      ],
      links: [
        { from: 'task', to: 'entry', label: 'Write', state: 'happened', source: 'event', evidence: ['evt-parent'] },
        { from: 'entry', to: 'store', state: 'skipped', source: 'code', evidence: ['src/fixture.ts'] },
        {
          from: 'entry',
          to: 'task',
          label: 'Rejected',
          state: 'rejected',
          returns: true,
          source: 'event',
          evidence: ['evt-failure'],
        },
      ],
    } as Record<string, unknown>,
  };
}
function systemPath() {
  return {
    scale: 'system',
    groups: [{ id: 'net', name: 'Network' }],
    nodes: [
      {
        id: 'sync',
        kind: 'module',
        name: 'Sync module',
        state: 'ok',
        items: [
          { name: 'Readings', state: 'broken' },
          { name: 'Profile', state: 'broken' },
        ],
        evidence: ['evt-failure'],
      },
      { id: 'site', kind: 'external', name: 'Remote site', state: 'broken', evidence: ['evt-failure'] },
    ],
    links: [
      {
        from: 'sync',
        to: 'site',
        label: 'network error',
        state: 'rejected',
        items: ['Readings', 'Profile'],
        via: 'net',
        break: 'Both stop here',
        source: 'event',
        evidence: ['evt-failure'],
      },
    ],
    timeline: [
      {
        name: 'Readings',
        cadence: 'every 5 min',
        lastOkAt: '2026-01-01T10:12:00Z',
        failingSince: '2026-01-01T10:17:00Z',
      },
      { name: 'Profile', attempts: ['2026-01-01T11:06:00Z', '2026-01-01T12:06:00Z'] },
    ],
  } as Record<string, unknown>;
}
describe('inspection evidence and validation', () => {
  it('collects ancestors and unlinked contextual events but excludes other sessions and old events', () => {
    const { bundle } = fixture();
    expect(bundle.chain.map((e) => e.id)).toEqual(['evt-parent', 'evt-failure']);
    expect(bundle.contextualEvents.map((e) => e.id)).toEqual(['evt-parent', 'evt-failure', 'evt-context']);
    expect(bundle.logs).toHaveLength(1);
    expect(bundle.candidates[0]).toMatchObject({ id: 'fixture', files: ['src/fixture.ts'] });
    expect(bundle.relatedWork.map((w) => w.id)).toEqual(['DEV-synthetic']);
    expect(bundle.limitations.join(' ')).toContain('no verified calendar date');
  });
  it('accepts grounded unknown conclusions and rejects unsupported field evidence, components, basis, and path claims', () => {
    const { bundle } = fixture();
    const valid = conclusion(bundle);
    expect(validateInspection(valid, bundle)).toEqual(valid);
    for (const change of [
      (x: any) => (x.location.components = ['imaginary']),
      (x: any) => (x.basis = { ...x.basis, latestEventId: 'fake' }),
      (x: any) => (x.fieldEvidence.cause = []),
      (x: any) => (x.evidence = ['invented']),
      (x: any) => delete x.cause.missing,
      (x: any) => (x.path.nodes[0].evidence = ['invented']),
      (x: any) => (x.path.links[0].to = 'imaginary'),
      (x: any) => (x.relatedWork = ['DEV-invented']),
    ]) {
      const x = structuredClone(valid);
      change(x);
      expect(() => validateInspection(x, bundle)).toThrow();
    }
  });
  it('keeps page-facing fields short and moves technical detail to details', () => {
    const { bundle } = fixture();
    const valid = { ...conclusion(bundle), details: 'x'.repeat(5000) };
    expect(validateInspection(valid, bundle)).toEqual(valid);
    for (const [change, message] of [
      [(x: any) => (x.cause.text = '因'.repeat(121)), 'cause.text exceeds 120'],
      [(x: any) => (x.path.nodes[1].note = 'a'.repeat(41)), 'path.nodes.note exceeds 40'],
      [(x: any) => (x.path.nodes[1].name = 'docs/design/06-chronicle.md'), 'not a file path'],
      [(x: any) => (x.basis = { ...x.basis, format: 1 }), 'basis'],
    ] as const) {
      const x = structuredClone(valid);
      change(x);
      expect(() => validateInspection(x, bundle)).toThrow(message);
    }
  });
  it('validates the scaled path shape with actionable errors', () => {
    const { bundle } = fixture();
    const system = {
      ...conclusion(bundle),
      path: systemPath(),
      fieldEvidence: { ...conclusion(bundle).fieldEvidence, timeline: ['evt-failure'] },
    };
    expect(validateInspection(system, bundle)).toEqual(system);
    for (const [target, change, message] of [
      ['module', (x: any) => (x.path.scale = 'galaxy'), 'path.scale must be one of'],
      ['module', (x: any) => (x.path.nodes = []), 'path.nodes must be a list of 1 to 12'],
      ['module', (x: any) => x.path.nodes.push({ ...x.path.nodes[0] }), 'unique short id'],
      ['module', (x: any) => (x.path.nodes[0].kind = 'robot'), 'path.nodes.kind'],
      ['module', (x: any) => (x.path.nodes[0].name = 'n'.repeat(21)), 'path.nodes.name exceeds 20'],
      ['module', (x: any) => (x.path.nodes[1].group = 'elsewhere'), 'path.nodes.group'],
      ['module', (x: any) => (x.path.nodes[1].rules[0].allowed = 'yes'), 'path.nodes.rules'],
      ['module', (x: any) => (x.path.nodes[1].rules[0].name = 'src/fixture.ts'), 'not a file path'],
      ['module', (x: any) => (x.path.nodes[1].items = [{ name: 'Item', state: 'ok' }]), 'items or rules'],
      ['module', (x: any) => (x.path.links[0].from = 'ghost'), 'two different ids from path.nodes'],
      ['module', (x: any) => (x.path.links[0].to = 'task'), 'two different ids from path.nodes'],
      ['module', (x: any) => (x.path.links[0].state = 'ok'), 'path.links.state'],
      ['module', (x: any) => (x.path.links[0].label = 'l'.repeat(21)), 'path.links.label exceeds 20'],
      ['module', (x: any) => (x.path.links[1].evidence = ['evt-failure']), 'code link must cite the source file'],
      ['module', (x: any) => (x.path.links[0].evidence = ['src/fixture.ts']), 'event link must cite a runtime event'],
      ['module', (x: any) => (x.path.links[0].via = 'host'), 'without nodes'],
      ['system', (x: any) => (x.path.links[0].items = ['Readings', 'Treatments']), 'items of the from node'],
      ['system', (x: any) => (x.path.links[0].break = 'b'.repeat(21)), 'path.links.break exceeds 20'],
      ['system', (x: any) => (x.path.nodes[0].items[0].state = 'down'), 'path.nodes.items.state'],
      ['system', (x: any) => (x.path.timeline[0].lastOkAt = 'yesterday'), 'path.timeline.lastOkAt must be an ISO time'],
      ['system', (x: any) => (x.path.timeline[1].attempts = ['12:06']), 'path.timeline.attempts must be an ISO time'],
      ['system', (x: any) => (x.path.timeline[0].cadence = 'c'.repeat(13)), 'path.timeline.cadence exceeds 12'],
      ['system', (x: any) => (x.path.timeline[1] = { name: 'Empty' }), 'at least one time'],
      ['system', (x: any) => delete x.fieldEvidence.timeline, 'Missing or unknown evidence'],
    ] as const) {
      const x = structuredClone(target === 'system' ? system : conclusion(bundle));
      change(x);
      expect(() => validateInspection(x, bundle)).toThrow(message);
    }
  });
  it('offers nearby problems of the same component and shares a merged conclusion with them', () => {
    const near = (issue: any, key: string, at: string) => ({
      ...issue,
      issueKey: key,
      title: `Synthetic ${key}`,
      occurrenceCount: 2,
      occurrences: [{ ...issue.occurrences[0], id: `evt-${key}`, occurredAt: at }],
    });
    const { db, bundle } = fixture((issue) => [
      issue,
      near(issue, 'close', '2026-01-01T13:30:00.000Z'),
      near(issue, 'far', '2026-01-01T15:00:01.000Z'),
      {
        ...near(issue, 'unrelated', '2026-01-01T12:00:00.000Z'),
        owner: 'elsewhere',
        occurrences: [{ ...issue.occurrences[0], id: 'evt-unrelated', detail: {} }],
      },
    ]);
    expect(bundle.relatedIssues.map((r) => r.issueKey)).toEqual(['close']);
    expect(bundle.evidence).toContain('evt-close');
    const merged = { ...conclusion(bundle), mergedIssues: ['close'] };
    expect(() => validateInspection(merged, bundle)).toThrow('Missing or unknown evidence');
    merged.fieldEvidence = { ...merged.fieldEvidence, mergedIssues: ['evt-close'] } as typeof merged.fieldEvidence;
    expect(() => validateInspection({ ...merged, mergedIssues: ['far'] }, bundle)).toThrow('bundle.relatedIssues');
    const now = new Date();
    const run = beginInspection(db, bundle, false, now);
    run.session_id = 'synthetic-inspection-session';
    const stored = completeInspection(db, run, merged, new Date(+now + 1000));
    expect(stored.mergedIssues).toEqual([
      { issueKey: bundle.issue.issueKey, title: bundle.issue.title },
      { issueKey: 'close', title: 'Synthetic close' },
    ]);
    expect(inspectionView(db, 'close', 5)).toMatchObject({
      latest: { issueKey: bundle.issue.issueKey },
      newOccurrences: 3,
      run: null,
    });
    expect(inspectionView(db, 'far', 5).latest).toBeNull();
    const own = structuredClone(bundle);
    own.issue.issueKey = 'close';
    const later = beginInspection(db, own, false, new Date(+now + 2000));
    later.session_id = 'later-session';
    completeInspection(db, later, { ...conclusion(own), issueKey: 'close' }, new Date(+now + 3000));
    expect(inspectionView(db, 'close', 5).latest).toMatchObject({ issueKey: 'close', session: 'later-session' });
  });
  it('lists earlier completed inspections with their model and shows runs without a model as unrecorded', () => {
    const { db, bundle } = fixture();
    const key = bundle.issue.issueKey;
    const now = new Date();
    const finish = (startOffset: number, model: string | null, automatic: boolean, cause: string) => {
      const run = beginInspection(db, bundle, automatic, new Date(+now + startOffset * 86_400_000), model);
      run.session_id = `session-${startOffset}`;
      const value = conclusion(bundle);
      completeInspection(
        db,
        run,
        { ...value, cause: { ...value.cause, text: cause } },
        new Date(+now + startOffset + 1000),
      );
      db.prepare('UPDATE issue_inspections SET task_finished_at=? WHERE id=?').run(now.toISOString(), run.id);
    };
    finish(0, null, false, 'first cause');
    finish(1, 'synthetic-model-a', false, 'second cause');
    finish(2, 'synthetic-model-b', true, 'third cause');
    const view = inspectionView(db, key, bundle.issue.occurrenceCount);
    expect(view.latest?.cause.text).toBe('third cause');
    expect(view.latestBy).toEqual({ automatic: true, model: 'synthetic-model-b' });
    expect(view.history.map((entry) => [entry.summary, entry.model, entry.automatic])).toEqual([
      ['second cause', 'synthetic-model-a', false],
      ['first cause', null, false],
    ]);
    expect(inspectionView(db, 'unknown-key', 1)).toMatchObject({ latest: null, latestBy: null, history: [] });
  });
  it('preserves immutable basis and history and reports subsequent occurrences', () => {
    const { db, bundle } = fixture();
    const now = new Date();
    const run = beginInspection(db, bundle, false, now);
    run.session_id = 'synthetic-inspection-session';
    completeInspection(db, run, conclusion(bundle), new Date(+now + 1000));
    expect(inspectionView(db, bundle.issue.issueKey, bundle.issue.occurrenceCount + 3)).toMatchObject({
      newOccurrences: 3,
      latest: { session: 'synthetic-inspection-session' },
      run: { status: 'completed' },
    });
    expect(() => completeInspection(db, run, conclusion(bundle), new Date(+now + 2000))).toThrow('no longer');
    expect(inspectionLimit(db, bundle.issue.issueKey, false, new Date(+now + 2000))).toBe('running');
    db.prepare('UPDATE issue_inspections SET task_finished_at=? WHERE id=?').run(
      new Date(+now + 2000).toISOString(),
      run.id,
    );
    beginInspection(db, bundle, false, new Date(+now + 3000));
    expect(db.prepare('SELECT count(*) AS n FROM issue_inspections').get()).toEqual({ n: 2 });
  });
  it('deduplicates live work, enforces rolling automatic and calendar global budgets, and carries eligibility into tomorrow', () => {
    const { db, bundle } = fixture();
    const now = new Date('2026-01-01T12:00:00Z');
    const run = beginInspection(db, bundle, true, now);
    expect(inspectionLimit(db, bundle.issue.issueKey, false, now)).toBe('running');
    expect(() => beginInspection(db, bundle, false, now)).toThrow('running');
    db.prepare("UPDATE issue_inspections SET status='failed',task_finished_at='2026-01-01T12:00:00Z' WHERE id=?").run(
      run.id,
    );
    expect(inspectionLimit(db, bundle.issue.issueKey, true, new Date(+now + 3600000))).toBe('issue_daily_limit');
    expect(inspectionLimit(db, bundle.issue.issueKey, false, now)).toBeNull();
    for (let n = 1; n < 20; n++) {
      const copy = structuredClone(bundle);
      copy.issue.issueKey = `issue-${n}`;
      beginInspection(db, copy, false, now);
    }
    expect(inspectionLimit(db, 'fresh', true, now)).toBe('daily_limit');
    expect(inspectionLimit(db, 'fresh', true, new Date('2026-01-02T00:00:00Z'))).toBeNull();
    expect(() => completeInspection(db, run, conclusion(bundle), new Date(+now + 600000))).toThrow('expired');
  });
});
describe('deployment source archive', () => {
  it('exports committed tracked files only, mounts read-only for the inspector only, and retains two revisions', () => {
    const { root } = fixture();
    const repo = path.join(root, 'repo'),
      state = path.join(root, 'state');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Synthetic Test');
    git('config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'committed');
    git('add', '.');
    git('commit', '-qm', 'fixture');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'uncommitted');
    fs.writeFileSync(path.join(repo, '.env'), 'synthetic-secret');
    const source = prepareInspectionSource(repo, state);
    expect(fs.readFileSync(path.join(source.directory, 'tracked.txt'), 'utf8')).toBe('committed');
    expect(fs.existsSync(path.join(source.directory, '.env'))).toBe(false);
    expect(fs.statSync(source.directory).mode & 0o222).toBe(0);
    expect(inspectionSourceMounts(INSPECTION_GROUP, source)).toEqual([
      { hostPath: source.directory, containerPath: '/workspace/source', readonly: true },
    ]);
    expect(inspectionSourceMounts('other', source)).toEqual([]);
    for (let n = 0; n < 2; n++) {
      fs.writeFileSync(path.join(repo, 'tracked.txt'), String(n));
      git('add', 'tracked.txt');
      git('commit', '-qm', `revision-${n}`);
      prepareInspectionSource(repo, state);
    }
    expect(fs.readdirSync(path.join(state, 'inspection-source'))).toHaveLength(2);
    expect(fs.existsSync(source.directory)).toBe(false);
  });
  it('serves a running inspection the source of its own revision after a deploy switches the current one', async () => {
    const { createServer } = await import('node:http');
    const { once } = await import('node:events');
    const { inspectionContainerHandler } = await import('./inspection-routes.js');
    const { root, db, bundle } = fixture();
    const repo = path.join(root, 'repo'),
      state = path.join(root, 'state');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Synthetic Test');
    git('config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'before deploy');
    git('add', '.');
    git('commit', '-qm', 'first');
    const first = prepareInspectionSource(repo, state);
    const runBundle = structuredClone(bundle);
    runBundle.basis.revision = first.revision;
    const run = beginInspection(db, runBundle, false, new Date());
    db.prepare('UPDATE issue_inspections SET session_id=? WHERE id=?').run('inspector-session', run.id);
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'after deploy');
    git('commit', '-qam', 'second');
    let current = prepareInspectionSource(repo, state);
    expect(current.revision).not.toBe(first.revision);
    const server = createServer(
      inspectionContainerHandler({
        db: () => db,
        source: () => current,
        resolveBearerIdentity: () => ({ agentGroupId: INSPECTION_GROUP, sessionId: 'inspector-session' }),
        markDirty: vi.fn(),
        submitWorkReview: vi.fn(),
        workReviewHistory: vi.fn(),
      }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/inspection/runs/${run.id}/source?file=tracked.txt`;
    const read = () => fetch(url, { headers: { Authorization: 'Bearer valid' } });
    try {
      const response = await read();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ text: 'before deploy' });
      for (const n of [3, 4]) {
        fs.writeFileSync(path.join(repo, 'tracked.txt'), String(n));
        git('commit', '-qam', `revision-${n}`);
        current = prepareInspectionSource(repo, state);
      }
      const gone = await read();
      expect(gone.status).toBe(400);
      expect(await gone.json()).toEqual({ error: 'The source snapshot for this run is no longer retained' });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it('rejects a committed source link that could expose installation files', () => {
    const { root } = fixture();
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    fs.symlinkSync('/etc/passwd', path.join(repo, 'outside'));
    git('add', '.');
    git('commit', '-qm', 'link');
    expect(() => prepareInspectionSource(repo, path.join(root, 'state'))).toThrow('external link');
  });
});

describe('scoped inspection HTTP service', () => {
  it('rejects other groups and sessions, registers source evidence, rejects path escape, and persists a real submitted conclusion', async () => {
    const { createServer } = await import('node:http');
    const { once } = await import('node:events');
    const { inspectionContainerHandler } = await import('./inspection-routes.js');
    const { db, bundle, source } = fixture();
    const run = beginInspection(db, bundle, false, new Date());
    db.prepare('UPDATE issue_inspections SET session_id=? WHERE id=?').run('inspector-session', run.id);
    const server = createServer(
      inspectionContainerHandler({
        db: () => db,
        source: () => source,
        resolveBearerIdentity: (token) =>
          token === 'valid'
            ? { agentGroupId: INSPECTION_GROUP, sessionId: 'inspector-session' }
            : token === 'other-session'
              ? { agentGroupId: INSPECTION_GROUP, sessionId: 'other-session' }
              : { agentGroupId: 'other-group', sessionId: 'inspector-session' },
        markDirty: vi.fn(),
        submitWorkReview: vi.fn(),
        workReviewHistory: vi.fn(),
      }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/inspection/runs/${run.id}`;
    const request = (suffix = '', token = 'valid', init: RequestInit = {}) =>
      fetch(base + suffix, {
        ...init,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      });
    try {
      expect((await request('', 'bad')).status).toBe(403);
      expect((await request('', 'other-session')).status).toBe(404);
      const evidence = await (await request()).json();
      expect((evidence as { basis: unknown }).basis).toEqual(bundle.basis);
      expect((await request('/source?file=..%2Fprivate')).status).toBe(400);
      fs.writeFileSync(path.join(source.directory, 'src/extra.ts'), 'export const extra = true;');
      expect((await request('/source?file=src%2Fextra.ts')).status).toBe(200);
      const updated = await (await request()).json();
      expect((updated as { evidence: unknown }).evidence).toContain('src/extra.ts');
      const result = await request('/conclusion', 'valid', {
        method: 'POST',
        body: JSON.stringify(conclusion(bundle)),
      });
      expect(await result.json()).toEqual({ ok: true });
      expect(inspectionView(db, bundle.issue.issueKey, 1).latest?.session).toBe('inspector-session');
      expect((await request()).status).toBe(409);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
