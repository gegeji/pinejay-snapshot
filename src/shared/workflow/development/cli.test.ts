import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workItemsCommand } from './cli.js';
import { openWorkStore, proposalReferences } from '../../../extensions/development/store.js';
import type { NewWorkItem } from '../../../extensions/development/types.js';
import { sessionStart, topicDone } from '../commands.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

function approve(store: ReturnType<typeof openWorkStore>, id: string) {
  const item = store.get(id).item;
  const pending =
    item.approval?.status === 'pending'
      ? item
      : store.design(
          id,
          { size: 'small', scope: ['src/'], plan: 'fix the issue', topic: 'fix-message' },
          'request review',
        );
  return store.decideApproval(id, pending.approval!.id, 'approved', 'owner');
}
function approveOnWebsite(id: string) {
  const store = openWorkStore(root, { accessToken: null });
  try {
    return approve(store, id);
  } finally {
    store.close();
  }
}
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-items-cli-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '--allow-empty',
      '-m',
      'baseline',
    ],
    { cwd: root, stdio: 'ignore' },
  );
  fs.mkdirSync(path.join(root, 'coordination'));
  fs.writeFileSync(
    path.join(root, 'coordination/topics.json'),
    JSON.stringify({
      topics: [
        {
          slug: 'fix-message',
          status: 'active',
          branch: 'main',
          plan: null,
          scope: [],
          startedAt: new Date().toISOString(),
          worktree: null,
          closePlan: null,
        },
      ],
    }),
  );
  vi.spyOn(console, 'log').mockImplementation(() => {});
  fs.writeFileSync(
    path.join(root, '.gitignore'),
    `${fs.readFileSync(path.resolve('.gitignore'), 'utf8')}\ndata/\ncoordination/\n`,
  );
  execFileSync('git', ['add', '.gitignore'], { cwd: root });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-m',
      'fixture ignores',
    ],
    { cwd: root, stdio: 'ignore' },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(`${root}-input.json`, { force: true });
});
async function command(action: string, data?: unknown, id?: string, flags: string[] = []) {
  const file = `${root}-input.json`;
  if (data) fs.writeFileSync(file, JSON.stringify(data));
  const code = await workItemsCommand(
    ['work-items', action, ...(data ? ['--input', file] : []), ...(id ? ['--id', id] : []), ...flags],
    root,
  );
  const result = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0] as string);
  return { code, ...result };
}
function startSession(intent: string): string {
  const result = sessionStart({ cwd: root }, { tool: 'claude', intent, topic: null, branch: 'main' });
  return (result.details as { session: { id: string } }).session.id;
}
it('starts without a token budget and accepts a report of any usage', async () => {
  const created = await command('create', {
    id: 'DEV-usage',
    title: '执行用量很大',
    kind: 'feature',
    module: '开发事项库',
    purpose: '用量不再挂起事项',
    impact: '执行一次超过五万',
    description: '提交大用量报告',
    acceptance: ['用量很大时事项照常推进'],
  });
  expect(created.code).toBe(0);
  const designed = await command(
    'design',
    {
      design: { size: 'small', brief: 'Drop the budget.', scope: ['source.ts'], plan: 'drop it', topic: 'usage' },
      reason: 'assigned',
      authorizedBy: '去掉这个吧',
    },
    'DEV-usage',
  );
  expect(designed.code, designed.error).toBe(0);
  const started = await command('start', { agent: 'implementer', tool: 'claude', tokenBudget: 50 }, 'DEV-usage');
  expect(started.code, started.error).toBe(0);
  expect(started.result).not.toHaveProperty('tokenBudget');
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const submitted = await command(
    'submit',
    {
      report: {
        summary: 'implemented',
        changes: ['budget removed'],
        evidence: ['tests passed'],
        remaining: [],
        revision: sha,
        usage: { inputTokens: 900_000, cachedTokens: 5_000_000, outputTokens: 300_000 },
      },
    },
    'DEV-usage',
  );
  expect(submitted.code, submitted.error).toBe(0);
  expect(submitted.result.item).toMatchObject({ status: 'awaiting-verification', revision: sha });
  expect(submitted.result.item.pause).toBeFalsy();
  const execution = await command('execution', undefined, started.result.id);
  expect(execution.code, execution.error).toBe(0);
  expect(JSON.stringify(execution.result)).not.toContain('tokenBudget');
});
it('connects topic report gating, independent verification and Git integration', async () => {
  const created = await command('create', {
    id: 'DEV-test',
    title: '消息保存',
    kind: 'bug',
    module: '消息接收',
    purpose: '保存消息',
    impact: '消息遗漏',
    description: '修复重试',
    acceptance: ['消息只保存一次'],
  });
  expect(created.code).toBe(0);
  approveOnWebsite('DEV-test');
  const started = await command('claim', {
    itemId: 'DEV-test',
    role: 'implementation',
    agent: 'impl',
    session: startSession('implement'),
    topic: 'fix-message',
    worktree: root,
  });
  expect(started.code).toBe(0);
  expect(topicDone({ cwd: root }, { slug: 'fix-message', note: 'done' }).severity).toBe('block');
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const report = {
    summary: 'verified behavior',
    changes: ['重试'],
    evidence: ['模拟故障通过'],
    remaining: [],
    revision: sha,
    usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
  };
  expect((await command('report', { report }, started.result.id)).code).toBe(0);
  const reviewer = await command('claim', {
    itemId: 'DEV-test',
    role: 'verification',
    agent: 'reviewer',
    session: startSession('review'),
    topic: 'fix-message',
    worktree: root,
  });
  const passed = await command(
    'report',
    { report: { ...report, verdict: 'pass', acceptanceEvidence: ['测试输出'] } },
    reviewer.result.id,
  );
  expect(passed.code, passed.error).toBe(0);
  expect(passed.result).toMatchObject({ item: { status: 'done', integratedRevision: sha }, closure: { closed: true } });
  expect((await command('complete', { integratedRevision: sha }, 'DEV-test')).result.status).toBe('done');
});
it('does not claim without a workflow topic or from another checkout', async () => {
  const store = openWorkStore(root, { accessToken: null });
  const item = store.create({
    title: 'fix',
    kind: 'bug',
    module: 'a',
    purpose: 'b',
    impact: 'c',
    description: 'd',
    acceptance: ['e'],
  });
  approve(store, item.id);
  store.close();
  expect(
    (
      await command('claim', {
        itemId: item.id,
        role: 'implementation',
        agent: 'impl',
        session: startSession('implement'),
        topic: 'missing',
        worktree: root,
      })
    ).code,
  ).toBe(2);
  expect(
    (
      await command('claim', {
        itemId: item.id,
        role: 'implementation',
        agent: 'impl',
        session: startSession('implement'),
        topic: 'fix-message',
        worktree: '/wrong',
      })
    ).code,
  ).toBe(2);
});
it('rejects a claim whose session was never issued and records identity corrections', async () => {
  const store = openWorkStore(root, { accessToken: null });
  const item = store.create({
    title: 'fix',
    kind: 'bug',
    module: 'a',
    purpose: 'b',
    impact: 'c',
    description: 'd',
    acceptance: ['e'],
  });
  approve(store, item.id);
  store.close();
  const claim = { itemId: item.id, role: 'implementation', agent: 'impl', topic: 'fix-message', worktree: root };
  const forged = await command('claim', { ...claim, session: 'relation-audit-livelock' });
  expect(forged.code).toBe(2);
  expect(forged.error).toContain('session-start --json');
  const started = await command('claim', { ...claim, session: startSession('implement') });
  expect(started.code).toBe(0);
  const blocked = await command(
    'report',
    {
      blocked: true,
      report: {
        summary: 'stopped',
        changes: [],
        evidence: [],
        remaining: ['resume'],
        revision: null,
        usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
      },
    },
    started.result.id,
  );
  expect(blocked.code).toBe(0);
  const corrected = await command(
    'correct',
    { field: 'session', value: startSession('real'), reason: 'wrong ID at claim', correctedBy: 'owner' },
    started.result.id,
  );
  expect(corrected.code).toBe(0);
  expect(corrected.result.session).toBe(started.result.session);
  expect(corrected.result.corrections).toHaveLength(1);
});

it.each(['same commit', 'same tree', 'changed tree'] as const)(
  'closes from an isolated review while shared main is dirty: %s',
  async (integrationKind) => {
    const created = await command('report', {
      id: 'DEV-unified',
      title: 'fix',
      kind: 'bug',
      module: 'workflow',
      purpose: 'coordinate',
      impact: 'blocked',
      description: 'restore transitions',
      acceptance: ['no cross-session blocking'],
    });
    expect(created.code).toBe(0);
    const briefless = await command(
      'design',
      { design: { size: 'small', scope: ['source.ts'], plan: 'p', topic: 'unified' }, reason: 'r' },
      'DEV-unified',
    );
    expect(briefless.code).toBe(2);
    expect(briefless.error).toContain('Design needs a brief');
    const missingPlan = await command(
      'design',
      {
        design: { size: 'small', brief: 'b', scope: ['source.ts'], plan: 'docs/design/missing.md', topic: 'unified' },
        reason: 'r',
      },
      'DEV-unified',
    );
    expect(missingPlan.error).toContain('docs/design/missing.md does not exist');
    expect(
      (
        await command(
          'design',
          {
            design: {
              size: 'small',
              brief: 'Correct the transitions; no decision needed.',
              scope: ['source.ts'],
              plan: 'correct transitions',
              topic: 'unified',
            },
            reason: 'scope confirmed',
          },
          'DEV-unified',
        )
      ).code,
    ).toBe(0);
    approveOnWebsite('DEV-unified');
    const started = await command('start', { agent: 'implementer', tool: 'codex' }, 'DEV-unified');
    expect(started.result.role).toBe('implementation');
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(root, 'other-session.txt'), 'uncommitted work');
    const report = {
      summary: 'implemented',
      changes: ['transitions'],
      evidence: ['target committed'],
      remaining: ['independent verification'],
      revision: sha,
      usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
    };
    expect((await command('submit', { report }, 'DEV-unified')).result.item.status).toBe('awaiting-verification');
    const legacyTopics = fs.readFileSync(path.join(root, 'coordination/topics.json'), 'utf8');
    expect(legacyTopics).not.toContain('unified');
    const verification = await command('verify', { agent: 'independent-reviewer' }, 'DEV-unified');
    expect(verification.code, verification.error).toBe(0);
    const canonical = root;
    const checkout = verification.result.worktree;
    expect(fs.existsSync(path.join(checkout, 'other-session.txt'))).toBe(false);
    try {
      const acceptedReport = {
        ...report,
        remaining: [],
        verdict: 'pass',
        acceptanceEvidence: ['isolated tests passed'],
      };
      expect((await command('report', { report: acceptedReport }, verification.result.id)).error).toContain(
        'recorded checkout',
      );
      root = checkout;
      fs.writeFileSync(path.join(checkout, 'uncommitted-test-input.txt'), 'pollution');
      expect((await command('report', { report: acceptedReport }, verification.result.id)).code).toBe(2);
      fs.unlinkSync(path.join(checkout, 'uncommitted-test-input.txt'));
      expect((await command('report', { report: acceptedReport }, verification.result.id)).code).toBe(0);
      root = canonical;
      let integratedRevision = sha;
      if (integrationKind !== 'same commit') {
        if (integrationKind === 'changed tree') {
          fs.writeFileSync(path.join(root, 'changed.txt'), 'unreviewed change');
          execFileSync('git', ['add', 'changed.txt'], { cwd: root });
        }
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.test',
            '-c',
            'core.hooksPath=/dev/null',
            'commit',
            '--allow-empty',
            '-m',
            'integrate',
          ],
          { cwd: root, stdio: 'ignore' },
        );
        integratedRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
        expect(integratedRevision).not.toBe(sha);
      }
      const closed = await command('close', { integratedRevision }, 'DEV-unified');
      if (integrationKind === 'changed tree') {
        expect(closed.code).toBe(2);
        expect(closed.error).toContain('content changed');
      } else {
        expect(closed.code, closed.error).toBe(0);
        expect(closed.result.status).toBe('done');
        expect(closed.result.verificationRevision).toBe(sha);
      }
      expect(fs.readFileSync(path.join(root, 'other-session.txt'), 'utf8')).toBe('uncommitted work');
    } finally {
      root = canonical;
      execFileSync('git', ['worktree', 'remove', checkout], { cwd: root });
      fs.rmSync(`${checkout}-input.json`, { force: true });
    }
  },
);

it('records a failed verification even when its test left untracked evidence', async () => {
  const store = openWorkStore(root, { accessToken: null });
  const item = store.create({
    title: 'fix',
    kind: 'bug',
    module: 'a',
    purpose: 'b',
    impact: 'c',
    description: 'd',
    acceptance: ['e'],
  });
  approve(store, item.id);
  const run = store.claim({
    itemId: item.id,
    role: 'implementation',
    agent: 'impl',
    session: startSession('impl'),
    topic: 'fix-message',
    worktree: root,
  });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const report = {
    summary: 'implemented',
    changes: [],
    evidence: ['checked'],
    remaining: [],
    revision: sha,
    usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
  };
  store.finish(run.id, report);
  const review = store.claim({
    itemId: item.id,
    role: 'verification',
    agent: 'review',
    session: startSession('review'),
    topic: 'fix-message',
    worktree: root,
  });
  store.close();
  fs.writeFileSync(path.join(root, 'failure-evidence.txt'), 'reproduction');
  const failed = await command(
    'report',
    { report: { ...report, verdict: 'fail', remaining: ['test failed'] } },
    review.id,
  );
  expect(failed.code, failed.error).toBe(0);
  expect(failed.result.item.status).toBe('ready');
  expect((await command('verify', { agent: 'review' }, item.id)).error).toContain('reason');
  const retried = await command('verify', { agent: 'review', reason: 'environment restored; code unchanged' }, item.id);
  expect(retried.code, retried.error).toBe(0);
  expect(retried.result.role).toBe('verification');
  execFileSync('git', ['worktree', 'remove', retried.result.worktree], { cwd: root });
});

it('closes a large item whose docs/proposals plan still exists and no other item uses, recording it as retained', async () => {
  const commitProposal = (contents: string | null) => {
    const proposalDir = path.join(root, 'docs/proposals');
    fs.mkdirSync(proposalDir, { recursive: true });
    const file = path.join(proposalDir, 'topic.md');
    if (contents === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, contents);
    execFileSync('git', ['add', '-A', 'docs/proposals'], { cwd: root });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.test',
        '-c',
        'core.hooksPath=/dev/null',
        'commit',
        '-m',
        contents === null ? 'fold proposal into module docs' : 'implement change',
      ],
      { cwd: root, stdio: 'ignore' },
    );
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  };
  let store = openWorkStore(root, { accessToken: null });
  const item = store.create({
    title: 'fix',
    kind: 'bug',
    module: 'a',
    purpose: 'b',
    impact: 'c',
    description: 'd',
    acceptance: ['e'],
  });
  store.design(
    item.id,
    {
      size: 'large',
      scope: ['src/a.ts'],
      plan: 'docs/proposals/topic.md',
      planContent: '# Topic proposal',
      topic: 'fix',
    },
    'approved',
  );
  approve(store, item.id);
  const withProposal = commitProposal('# Topic proposal');
  const report = {
    summary: 'implemented',
    changes: ['a'],
    evidence: ['checked'],
    remaining: [],
    revision: withProposal,
    usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
  };
  store.finish(
    store.claim({
      itemId: item.id,
      role: 'implementation',
      agent: 'impl',
      session: startSession('impl'),
      topic: 'fix-message',
      worktree: root,
    }).id,
    report,
  );
  store.finish(
    store.claim({
      itemId: item.id,
      role: 'verification',
      agent: 'reviewer',
      session: startSession('reviewer'),
      topic: 'fix-message',
      worktree: root,
    }).id,
    { ...report, verdict: 'pass', acceptanceEvidence: ['checked'] },
  );
  store.close();

  const closed = await command('complete', { integratedRevision: withProposal }, item.id);
  expect(closed.code, closed.error).toBe(0);
  expect(closed.result).toMatchObject({
    status: 'done',
    proposalRetained: { path: 'docs/proposals/topic.md', referencedBy: [] },
  });
  store = openWorkStore(root, { accessToken: null });
  try {
    expect(store.get(item.id).item.proposalRetained).toEqual({ path: 'docs/proposals/topic.md', referencedBy: [] });
  } finally {
    store.close();
  }
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
const commitFile = (cwd: string, file: string, contents: string | null, message: string) => {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  if (contents === null) fs.rmSync(path.join(cwd, file), { force: true });
  else fs.writeFileSync(path.join(cwd, file), contents);
  git(cwd, 'add', '-A', file);
  git(cwd, 'commit', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
};
function verifiedItem(revision: string, plan?: string, acceptance: NewWorkItem['acceptance'] = ['e']) {
  const store = openWorkStore(root, { accessToken: null });
  try {
    const item = store.create({
      title: `fix ${plan ?? 'small'}`,
      kind: 'bug',
      module: 'a',
      purpose: 'b',
      impact: 'c',
      description: 'd',
      acceptance,
    });
    if (plan)
      store.design(
        item.id,
        { size: 'large', scope: ['src/a.ts'], plan, planContent: '# Shared proposal', topic: 'fix' },
        'approved',
      );
    approve(store, item.id);
    const report = {
      summary: 'implemented',
      changes: ['a'],
      evidence: ['checked'],
      remaining: [],
      revision,
      usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
    };
    for (const role of ['implementation', 'verification'] as const)
      store.finish(
        store.claim({
          itemId: item.id,
          role,
          agent: role,
          session: startSession(`${item.id} ${role}`),
          topic: 'fix-message',
          worktree: root,
        }).id,
        role === 'verification' ? { ...report, verdict: 'pass', acceptanceEvidence: ['checked'] } : report,
      );
    return item.id;
  } finally {
    store.close();
  }
}

it('closes a revision that reached origin/main while the shared main checkout lags, without moving main', async () => {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'work-items-remote-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'work-items-clone-'));
  try {
    git(remote, 'init', '--bare', '-b', 'main');
    git(root, 'remote', 'add', 'origin', remote);
    git(root, 'push', '--quiet', 'origin', 'main');
    git(other, 'clone', '--quiet', remote, '.');
    const merged = commitFile(other, 'src/a.ts', 'merged\n', 'merged on GitHub');
    git(other, 'push', '--quiet', 'origin', 'main');
    const localMain = git(root, 'rev-parse', 'main');
    const id = verifiedItem(merged);

    const closed = await command('close', { integratedRevision: merged }, id);
    expect(closed.code, closed.error).toBe(0);
    expect(closed.result.status).toBe('done');
    expect(git(root, 'rev-parse', 'main')).toBe(localMain);
  } finally {
    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

it('refuses a revision outside main and reports why origin main could not be fetched', async () => {
  git(root, 'remote', 'add', 'origin', path.join(root, 'missing-remote'));
  const base = git(root, 'rev-parse', 'HEAD');
  git(root, 'switch', '--quiet', '-c', 'side');
  const side = commitFile(root, 'src/a.ts', 'side\n', 'unmerged work');
  git(root, 'switch', '--quiet', 'main');
  expect(git(root, 'rev-parse', 'HEAD')).toBe(base);
  const id = verifiedItem(side);

  const refused = await command('close', { integratedRevision: side }, id);
  expect(refused.code).toBe(2);
  expect(refused.error).toContain('is not in origin/main or main');
  expect(refused.error).toContain('fetching origin main failed');
  expect(refused.error).toContain('missing-remote');
});

it('keeps a shared proposal while other open items use it and lets the last user hand it on', async () => {
  const plan = 'docs/proposals/shared.md';
  const withProposal = commitFile(root, plan, '# Shared proposal\n', 'add shared proposal');
  const first = verifiedItem(withProposal, plan);
  const last = verifiedItem(withProposal, plan);
  const store = openWorkStore(root, { accessToken: null });
  const follower = store.create({
    title: 'second step',
    kind: 'debt',
    module: 'a',
    purpose: 'b',
    impact: 'c',
    description: 'd',
    acceptance: ['e'],
  }).id;
  store.close();

  const early = await command('close', { integratedRevision: withProposal }, first);
  expect(early.code, early.error).toBe(0);
  expect(early.result.proposalRetained).toEqual({ path: plan, referencedBy: [last] });

  for (const proposalHandoff of ['DEV-00000000', last, first]) {
    const handoff = await command('close', { integratedRevision: withProposal, proposalHandoff }, last);
    expect(handoff.code, proposalHandoff).toBe(2);
  }

  const handedOff = await command('close', { integratedRevision: withProposal, proposalHandoff: follower }, last);
  expect(handedOff.code, handedOff.error).toBe(0);
  expect(handedOff.result.proposalRetained).toEqual({ path: plan, referencedBy: [], handoffTo: follower });
  const check = openWorkStore(root, { accessToken: null });
  try {
    expect(proposalReferences(check.list(), plan, 'none')).toEqual([follower]);
  } finally {
    check.close();
  }
});

it('counts a mainline that keeps the same large plan as an open user of the proposal', async () => {
  const plan = 'docs/proposals/shared.md';
  const withProposal = commitFile(root, plan, '# Shared proposal\n', 'add shared proposal');
  const step = verifiedItem(withProposal, plan);
  const store = openWorkStore(root, { accessToken: null });
  const mainline = store.create({
    title: 'restructure',
    kind: 'debt',
    module: 'a',
    purpose: 'b',
    impact: 'c',
    description: 'd',
    acceptance: ['e'],
  }).id;
  store.design(
    mainline,
    { size: 'large', scope: ['src/'], plan: `${plan}#steps`, planContent: '# Shared proposal', topic: 'restructure' },
    'approved',
  );
  approve(store, mainline);
  store.declareMainline(mainline, 'owner set this mainline', 'restructure is a mainline');
  expect(store.get(mainline).item.kind).toBe('mainline');
  store.close();

  const closed = await command('close', { integratedRevision: withProposal }, step);
  expect(closed.code, closed.error).toBe(0);
  expect(closed.result.proposalRetained).toEqual({ path: plan, referencedBy: [mainline] });
});

it('re-points revisions lost to a history rewrite and closes on the existing review', async () => {
  const rewritten = commitFile(root, 'src/a.ts', 'rewritten\n', 'rewritten work');
  const [lostVerified, lostObserved] = ['e'.repeat(40), 'f'.repeat(40)];
  const verified = verifiedItem(lostVerified);
  const observed = verifiedItem(lostObserved);
  let store = openWorkStore(root, { accessToken: null });
  const before = { verified: store.get(verified), observed: store.get(observed) };
  store.close();

  const counted = await command('remap-revisions');
  expect(counted.code, counted.error).toBe(0);
  expect(counted.result.counts).toMatchObject({ items: 2, reviewStatuses: 2 });

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'work-items-map-'));
  try {
    const map = path.join(outside, 'map.txt');
    fs.writeFileSync(map, `old new\n${lostVerified} ${rewritten}\n${lostObserved} ${rewritten}\n`);
    fs.writeFileSync(path.join(root, 'map.txt'), fs.readFileSync(map));
    const inside = await command('remap-revisions', { source: { mappingFile: path.join(root, 'map.txt') } });
    expect(inside.code).toBe(2);
    expect(inside.error).toContain('outside the product Git');
    fs.rmSync(path.join(root, 'map.txt'));

    const preview = await command('remap-revisions', { source: { mappingFile: map } });
    expect(preview.code, preview.error).toBe(0);
    expect(preview.result.applied).toBe(false);
    expect(preview.result.planned).toHaveLength(2);
    const peek = openWorkStore(root, { accessToken: null });
    expect(peek.get(verified).item.verificationRevision).toBe(lostVerified);
    peek.close();

    const unapproved = await command('remap-revisions', { source: { mappingFile: map }, apply: true, reason: 'r' });
    expect(unapproved.code).toBe(2);
    expect(unapproved.error).toContain('approvedBy');

    const applied = await command('remap-revisions', {
      source: { mappingFile: map },
      apply: true,
      approvedBy: 'owner: apply the reviewed map',
      reason: 'history rewritten for the open-source release',
    });
    expect(applied.code, applied.error).toBe(0);
    expect(applied.result.items.sort()).toEqual([verified, observed].sort());
    expect(applied.result.counts.items).toBe(0);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }

  store = openWorkStore(root, { accessToken: null });
  const after = { verified: store.get(verified), observed: store.get(observed) };
  store.close();
  const tree = git(root, 'rev-parse', `${rewritten}^{tree}`);
  expect(after.verified.item).toMatchObject({ revision: rewritten, verificationRevision: rewritten });
  expect(after.verified.item.revisionRewrites).toEqual([
    expect.objectContaining({
      from: lostVerified,
      to: rewritten,
      fields: ['revision', 'verificationRevision'],
      tree,
      source: 'mapping-file',
      approvedBy: 'owner: apply the reviewed map',
      mappingDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    }),
  ]);
  expect(after.verified.item.verificationEpoch).toEqual(before.verified.item.verificationEpoch);
  expect(after.verified.executions).toEqual(before.verified.executions);
  expect(after.observed.item.status).toBe('awaiting-integration');
  expect(after.observed.item.acceptance).toEqual(before.observed.item.acceptance);
  expect(after.observed.executions).toEqual(before.observed.executions);

  const closed = await command('close', { integratedRevision: rewritten }, verified);
  expect(closed.code, closed.error).toBe(0);
  expect(closed.result.status).toBe('done');
  store = openWorkStore(root, { accessToken: null });
  expect(store.get(verified).executions).toHaveLength(before.verified.executions.length);
  store.close();
});

function submittedItem() {
  const store = openWorkStore(root, { accessToken: null });
  try {
    const item = store.create({
      title: 'fix',
      kind: 'bug',
      module: 'a',
      purpose: 'b',
      impact: 'c',
      description: 'd',
      acceptance: ['e'],
    });
    approve(store, item.id);
    store.finish(
      store.claim({
        itemId: item.id,
        role: 'implementation',
        agent: 'impl',
        session: startSession(`${item.id} impl`),
        topic: 'fix-message',
        worktree: root,
      }).id,
      {
        summary: 'implemented',
        changes: ['a'],
        evidence: ['checked'],
        remaining: [],
        revision: git(root, 'rev-parse', 'HEAD'),
        usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
      },
    );
    return item.id;
  } finally {
    store.close();
  }
}
const verificationCheckouts = () =>
  fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('nanoclaw-verification-'));

it('reports the checkout hook failure and leaves no verification checkout behind', async () => {
  commitFile(root, 'src/a.ts', 'work\n', 'implement');
  const id = submittedItem();
  const hooks = fs.mkdtempSync(path.join(os.tmpdir(), 'work-items-hooks-'));
  try {
    fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\necho "checkout hook exploded" >&2\nexit 1\n', {
      mode: 0o755,
    });
    execFileSync('git', ['config', 'core.hooksPath', hooks], { cwd: root });
    const before = verificationCheckouts();

    const failed = await command('verify', { agent: 'review' }, id);
    expect(failed.code).toBe(2);
    expect(failed.error).toContain('Could not prepare the verification checkout');
    expect(failed.error).toContain('checkout hook exploded');
    expect(failed.error).not.toContain('ENOTEMPTY');
    expect(verificationCheckouts()).toEqual(before);
    const worktrees = git(root, 'worktree', 'list', '--porcelain');
    expect(worktrees).not.toContain('nanoclaw-verification-');
    expect(worktrees).not.toContain('prunable');
    const store = openWorkStore(root, { accessToken: null });
    expect(store.get(id).executions.filter((e) => e.role === 'verification')).toHaveLength(0);
    store.close();

    fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const started = await command('verify', { agent: 'review' }, id);
    expect(started.code, started.error).toBe(0);
    expect(fs.existsSync(path.join(started.result.worktree, 'src/a.ts'))).toBe(true);
    execFileSync('git', ['worktree', 'remove', '--force', started.result.worktree], { cwd: root });
  } finally {
    fs.rmSync(hooks, { recursive: true, force: true });
  }
});

it("installs the target's own dependencies and never writes to the main checkout's", async () => {
  commitFile(root, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n', 'lockfile');
  commitFile(root, 'container/agent-runner/bun.lock', '{}\n', 'runner lockfile');
  commitFile(root, 'src/a.ts', 'work\n', 'implement');
  const id = submittedItem();
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules/main-install'), 'main');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'work-items-bin-'));
  const fakeInstaller = (name: string, body = '') =>
    fs.writeFileSync(
      path.join(bin, name),
      `#!/bin/sh\n${body}mkdir -p node_modules && echo "${name} $*" > node_modules/installed-by\n`,
      { mode: 0o755 },
    );
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
  try {
    fakeInstaller('pnpm');
    fakeInstaller('bun');
    const started = await command('verify', { agent: 'review' }, id);
    expect(started.code, started.error).toBe(0);
    const checkout = started.result.worktree;
    for (const [relative, installer] of [
      ['node_modules', 'pnpm install --frozen-lockfile --prefer-offline'],
      ['container/agent-runner/node_modules', 'bun install --frozen-lockfile'],
    ]) {
      expect(fs.lstatSync(path.join(checkout, relative)).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(checkout, relative, 'installed-by'), 'utf8').trim()).toBe(installer);
    }
    expect(git(checkout, 'status', '--porcelain')).toBe('');
    execFileSync('git', ['worktree', 'remove', '--force', checkout], { cwd: root });
    expect(fs.readdirSync(path.join(root, 'node_modules'))).toEqual(['main-install']);

    fakeInstaller('pnpm', 'echo "ERR_PNPM_OUTDATED_LOCKFILE lockfile is stale" >&2\nexit 1\n');
    const before = verificationCheckouts();
    const failed = await command('verify', { agent: 'review' }, id);
    expect(failed.code).toBe(2);
    expect(failed.error).toContain('Could not prepare the verification checkout');
    expect(failed.error).toContain('pnpm install --frozen-lockfile --prefer-offline failed');
    expect(failed.error).toContain('ERR_PNPM_OUTDATED_LOCKFILE');
    expect(verificationCheckouts()).toEqual(before);
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain('nanoclaw-verification-');
    expect(fs.readdirSync(path.join(root, 'node_modules'))).toEqual(['main-install']);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

it("confirms, waives and takes back a user condition only with the user's words", async () => {
  const revision = commitFile(root, 'src/a.ts', 'delegated\n', 'delegated work');
  const id = verifiedItem(revision, undefined, [
    'd',
    { text: 'owner checks it on their device', check: 'user', label: 'Look at it' },
    { text: 'owner checks the second screen', check: 'user', label: 'Look at it' },
  ]);
  const refused = await command('confirm', { condition: 'c2', by: 'agent' }, id);
  expect(refused.error).toContain('authorizedBy');
  const confirmed = await command('confirm', { condition: 'c2', authorizedBy: 'confirmed, it works', by: 'agent' }, id);
  expect(confirmed.code, confirmed.error).toBe(0);
  const shown = await command('show', undefined, id, ['--part', 'conditions']);
  expect(shown.result.conditions[1]).toMatchObject({
    state: 'met',
    evidence: { origin: { channel: 'delegated', authorizedBy: 'confirmed, it works' } },
  });
  const undone = await command('unrecord', { condition: 'c2', by: 'agent', reason: 'wrong item' }, id);
  expect(undone.code, undone.error).toBe(0);
  const waived = await command(
    'waive',
    { condition: 'c2', authorizedBy: 'skip it', by: 'agent', reason: 'dropped' },
    id,
  );
  expect(waived.code, waived.error).toBe(0);
});

it('keeps an item open after the last entry made for the user, so it can be taken back', async () => {
  const revision = commitFile(root, 'src/a.ts', 'delegated\n', 'delegated work');
  const id = verifiedItem(revision, undefined, [
    'd',
    { text: 'owner checks it on their device', check: 'user', label: 'Look at it' },
  ]);
  const words = { condition: 'c2', authorizedBy: 'confirmed, it works', by: 'agent' };
  const confirmed = await command('confirm', words, id);
  expect(confirmed.result.item.status).toBe('awaiting-integration');
  const undone = await command('unrecord', { condition: 'c2', by: 'agent', reason: 'wrong item' }, id);
  expect(undone.result.item.status).toBe('awaiting-integration');
  await command('confirm', words, id);
  const store = openWorkStore(root, { accessToken: null });
  try {
    expect(store.complete(id, revision).status).toBe('follow-up');
  } finally {
    store.close();
  }
  const again = await command('unrecord', { condition: 'c2', by: 'agent', reason: 'still wrong' }, id);
  expect(again.result.item.status).toBe('follow-up');
  await command('confirm', words, id);
  const closed = await command('close', { integratedRevision: revision }, id);
  expect(closed.code, closed.error).toBe(0);
  const shown = await command('show', undefined, id);
  expect(shown.result.item.status).toBe('done');
});

it('records a production condition once integrated and finishes when it is met, and replaces block and observe', async () => {
  const revision = commitFile(root, 'src/a.ts', 'observed\n', 'observed work');
  const via = '/api/runtime-board/events?kinds=delivery.sent';
  const id = verifiedItem(revision, undefined, ['e', { text: 'delivered at 08:00', check: 'production', via }]);
  const shown = await command('show', undefined, id);
  expect(shown.result.item.status).toBe('awaiting-integration');
  const early = await command('record', { condition: 'c2', evidence: 'ok', by: 'host-a' }, id);
  expect(early.error).toContain('integrated');
  expect((await command('close', { integratedRevision: revision }, id)).result.status).toBe('follow-up');
  const elsewhere = await command('record', { condition: 'c2', evidence: 'ok', by: 'host-a', via: '/api/x' }, id);
  expect(elsewhere.error).toContain('checked through');
  const recorded = await command('record', { condition: 'c2', evidence: 'sent 08:00:02', by: 'host-a' }, id);
  expect(recorded.code, recorded.error).toBe(0);
  expect(recorded.result).toMatchObject({ item: { status: 'done' } });
  expect(recorded.result.item.openConditions).toEqual([]);
  expect(recorded.result.changed).toEqual(expect.any(Array));
  const conditions = await command('show', undefined, id, ['--part', 'conditions']);
  expect(conditions.result.conditions[1]).toMatchObject({ state: 'met', evidence: { via } });

  const open = verifiedItem('9'.repeat(40));
  expect((await command('block', { reason: 'x' }, open)).error).toContain('pause');
  expect((await command('observe', { until: 'x', criteria: [] }, open)).error).toContain('production conditions');
  const paused = await command('pause', { kind: 'waiting-user', reason: 'which store', by: 'agent' }, open);
  expect(paused.result).toMatchObject({ status: 'awaiting-integration', pause: { kind: 'waiting-user' } });
  expect((await command('unpause', { reason: 'decided' }, open)).result.pause).toBeUndefined();
  expect((await command('transition', { status: 'withdrawn', reason: 'gone' }, open)).error).toContain('withdrawal');
  const withdrawn = await command('transition', { status: 'withdrawn', reason: 'gone', withdrawal: 'obsolete' }, open);
  expect(withdrawn.result).toMatchObject({ status: 'withdrawn', withdrawal: { kind: 'obsolete' } });
  expect((await command('migrate-conditions')).result).toMatchObject({ pending: 0, migratedAt: null });
});

it('submits late after the claim expired, extends a running claim and retracts a wrong report', async () => {
  const revision = commitFile(root, 'src/a.ts', 'late\n', 'late work');
  let store = openWorkStore(root, { accessToken: null });
  const item = store.create({
    title: 'late',
    kind: 'bug',
    module: 'a',
    purpose: 'b',
    impact: 'c',
    description: 'd',
    acceptance: ['e'],
  });
  approve(store, item.id);
  const owner = startSession('late owner');
  const execution = store.claim({
    itemId: item.id,
    role: 'implementation',
    agent: 'impl',
    session: owner,
    topic: 'fix-message',
    worktree: root,
  });
  store.close();

  const extended = await command('extend', { minutes: 15, reason: 'slow suite', session: owner }, execution.id);
  expect(extended.code, extended.error).toBe(0);
  expect(extended.result.extensions).toHaveLength(1);
  const deadline = Date.parse(extended.result.deadline);

  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(deadline + 60_000);
    const recovered = await command('recover');
    expect(recovered.result).toEqual([execution.id]);
    const late = await command(
      'submit',
      {
        report: {
          summary: 'implemented',
          changes: ['a'],
          evidence: ['checked'],
          remaining: [],
          revision,
          usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
        },
      },
      item.id,
    );
    expect(late.code, late.error).toBe(0);
    expect(late.result.item).toMatchObject({ status: 'awaiting-verification', revision });
    expect(late.result.execution).toMatchObject({ late: true, status: 'completed' });
    expect(late.result.changed).toContain('revision');
    expect(late.result.execution.itemSnapshot).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }

  const retracted = await command('retract', { reason: 'reported the wrong commit', by: 'impl' }, execution.id);
  expect(retracted.code, retracted.error).toBe(0);
  expect(retracted.result.item).toMatchObject({ status: 'ready', revision: null });
  store = openWorkStore(root, { accessToken: null });
  expect(store.get(item.id).executions[0].retraction?.by).toBe('impl');
  store.close();
});

it('shows compact open items and actionable help without loading every historical report', async () => {
  const help = await command('help');
  expect(help.result.actions.verify).toContain('clean checkout');
  expect(help.result.actions.record).toContain('notBefore');
  expect(help.result.actions.observe).toBeUndefined();
});
it('pages bounded reads with a ready next command and traces history on request', async () => {
  const base = { kind: 'bug', module: 'workflow', purpose: 'p', impact: 'i', description: 'd', acceptance: ['a'] };
  for (const id of ['R1', 'R2', 'R3'])
    expect((await command('create', { ...base, id, title: `reply stall ${id}` })).code).toBe(0);
  const first = await command('find', undefined, undefined, ['--query', 'reply stall', '--limit', '2']);
  expect(first.result).toMatchObject({ total: 3, nextCursor: '2' });
  expect(first.result.more).toBe("pnpm workflow work-items find --query 'reply stall' --limit 2 --cursor 2");
  const raw = vi.mocked(console.log).mock.calls.at(-1)![0] as string;
  expect(raw).not.toContain('\n');
  const rest = await command('find', undefined, undefined, ['--query', 'reply stall', '--limit', '2', '--cursor', '2']);
  expect(rest.result.items).toHaveLength(1);
  expect(rest.result.more).toBeUndefined();
  expect((await command('list', undefined, undefined, ['--query', 'x'])).error).toContain('Use find');
  for (let index = 4; index <= 12; index += 1)
    expect((await command('create', { ...base, id: `R${index}`, title: `other ${index}` })).code).toBe(0);
  expect(await workItemsCommand(['work-items'], root)).toBe(0);
  const bare = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0] as string);
  expect(bare.result).toMatchObject({ total: 12, more: 'pnpm workflow work-items list --cursor 10' });
  const listed = await command('list', undefined, undefined, ['--limit', '2']);
  expect(listed.result.more).toBe('pnpm workflow work-items list --limit 2 --cursor 2');

  const amended = await command('amend', { item: { ...base, title: 'reply stall renamed' }, reason: 'rename' }, 'R1');
  expect(amended.result).toMatchObject({ id: 'R1', changed: ['title', 'reason'] });
  expect(amended.result).not.toHaveProperty('description');
  const history = await command('history', undefined, 'R1');
  expect(history.result.items.map((entry: { seq: number }) => entry.seq)).toEqual([2, 1]);
  const entry = await command('history', undefined, 'R1', ['--seq', '1', '--item']);
  expect(entry.result.item.title).toBe('reply stall R1');
  expect((await command('show', undefined, 'R1', ['--part', 'bogus'])).error).toContain('--part must be one of');
  expect((await command('executions', undefined, 'R1')).result).toEqual({ total: 0, items: [] });
});
it('ranks mainlines only with authorization and shows them as text or JSON', async () => {
  const base = { module: 'workflow', purpose: 'p', impact: 'i', description: 'd', acceptance: ['a'] };
  expect((await command('create', { ...base, id: 'ML', title: 'goal', kind: 'mainline' })).error).toContain(
    'Only the user adds mainlines',
  );
  expect(
    (await command('create', { ...base, id: 'ML', title: 'goal', kind: 'mainline', authorizedBy: 'user' })).code,
  ).toBe(0);
  expect((await command('create', { ...base, id: 'A', title: 'step', kind: 'debt', mainline: 'ML' })).code).toBe(0);
  approveOnWebsite('A');
  const refused = await command('mainline-rank', { id: 'ML', rank: 1, reason: 'first' });
  expect(refused).toMatchObject({ code: 2, ok: false });
  expect(refused.error).toContain('Only the user ranks mainlines');
  expect((await command('mainline-rank', { id: 'ML', rank: 1, authorizedBy: 'user', reason: 'first' })).code).toBe(0);
  expect((await command('next')).result[0].item.id).toBe('A');
  expect(await workItemsCommand(['work-items', 'mainline'], root)).toBe(0);
  const text = vi.mocked(console.log).mock.calls.at(-1)![0] as string;
  expect(text).toContain('Mainline 1 · ML goal');
  expect(text).toContain('next: A [implementation] step');
  expect(await workItemsCommand(['work-items', 'mainline', '--json'], root)).toBe(0);
  const json = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0] as string);
  expect(json.result.mainlines[0]).toMatchObject({ id: 'ML', rank: 1, members: [{ id: 'A', status: 'ready' }] });
  const planFile = `${root}-input.json`;
  fs.writeFileSync(
    planFile,
    JSON.stringify({ mainlines: [{ id: 'ML', rank: 2, authorizedBy: 'user', reason: 'second', members: ['A'] }] }),
  );
  expect(await workItemsCommand(['work-items', 'mainline-apply', '--input', planFile, '--dry-run'], root)).toBe(0);
  const dry = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0] as string);
  expect(dry.result).toEqual({ dryRun: true, actions: [{ action: 'rank', id: 'ML', from: 1, to: 2 }] });
  const check = openWorkStore(root, { accessToken: null });
  expect(check.get('ML').item.rank).toBe(1);
  check.close();
});

it('classifies against the checkout module documents and keeps reviewed items in next', async () => {
  fs.mkdirSync(path.join(root, 'docs/design'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs/design/25-development-workflow.md'), '# workflow');
  fs.writeFileSync(path.join(root, 'docs/design/README.md'), '# index');
  const base = { module: 'workflow', purpose: 'p', impact: 'i', description: 'd', acceptance: ['a'] };
  for (const id of ['A', 'B']) expect((await command('create', { ...base, id, title: id, kind: 'bug' })).code).toBe(0);
  approveOnWebsite('A');
  approveOnWebsite('B');
  expect((await command('next')).result[0].item.id).toBe('A');

  const unknown = await command('classify', { moduleKey: 'README', reason: 'r' }, 'A');
  expect(unknown).toMatchObject({ code: 2, ok: false });
  expect(unknown.error).toContain('Unknown module README');
  expect((await command('classify', { moduleKey: 'development-workflow', reason: 'r' }, 'A')).code).toBe(0);

  const stale = await command(
    'classify',
    {
      agent: 'reviewer',
      tool: 'claude',
      review: { verdict: 'stale', summary: 'script was deleted', evidence: ['commit removed it'] },
      reason: 'batch review',
    },
    'A',
  );
  expect(stale.code).toBe(0);
  expect(stale.result).toMatchObject({ status: 'ready', changed: expect.arrayContaining(['review']) });
  expect((await command('show', undefined, 'A', ['--full'])).result.item).toMatchObject({
    status: 'ready',
    moduleKey: 'development-workflow',
    review: { verdict: 'stale', reviewer: { agent: 'reviewer' } },
  });
  const session = stale.result.review.reviewer.session as string;
  const reused = await command(
    'classify',
    { agent: 'reviewer', session, review: { verdict: 'current', summary: 's', evidence: ['e'] }, reason: 'r' },
    'B',
  );
  expect(reused.result.review.reviewer).toEqual({ agent: 'reviewer', session });

  const next = (await command('next')).result[0];
  expect(next.item.id).toBe('A');
  expect(next.review).toMatchObject({ verdict: 'stale', summary: 'script was deleted' });
});

it('starts an owner-assigned design at once and keeps a self-initiated design waiting for approval', async () => {
  const fields = {
    title: 'fix',
    kind: 'bug',
    module: 'workflow',
    purpose: 'fix',
    impact: 'broken',
    description: 'fix it',
    acceptance: ['works'],
  };
  expect((await command('create', { ...fields, id: 'DEV-owner' })).code).toBe(0);
  expect((await command('create', { ...fields, id: 'DEV-self' })).code).toBe(0);
  const design = { size: 'small', brief: 'Fix it; nothing to decide.', scope: ['source.ts'], plan: 'fix', topic: 'a' };

  const assigned = await command(
    'design',
    { design, reason: 'owner assigned', authorizedBy: '用户：修好后直接上线' },
    'DEV-owner',
  );
  expect(assigned.code, assigned.error).toBe(0);
  expect(assigned.result).toMatchObject({ status: 'ready', authorized: true });
  expect((await command('show', undefined, 'DEV-owner')).result.authorization).toEqual({
    authorized: true,
    by: '用户：修好后直接上线',
  });
  expect(assigned.result.approval).toBeUndefined();
  const started = await command('start', { agent: 'implementer', tool: 'claude' }, 'DEV-owner');
  expect(started.code, started.error).toBe(0);
  expect(started.result.role).toBe('implementation');

  const self = await command('design', { design: { ...design, topic: 'b' }, reason: 'agent found it' }, 'DEV-self');
  expect(self.result).toMatchObject({ status: 'designed', authorized: false, approval: 'pending' });
  const refused = await command('start', { agent: 'implementer', tool: 'claude' }, 'DEV-self');
  expect(refused.code).toBe(2);
  expect((await command('approvals')).result.map((item: { id: string }) => item.id)).toEqual(['DEV-self']);

  const blank = await command('design', { design, reason: 'r', authorizedBy: '  ' }, 'DEV-self');
  expect(blank.code).toBe(2);
  expect(blank.error).toContain('owner instruction');
});
