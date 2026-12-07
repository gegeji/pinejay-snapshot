import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bindWorkStoreAuthority,
  handleWorkStoreRpc,
  openWorkStore,
  WorkStore,
  WorkStoreRpcError,
  type WorkStoreRpcRequest,
  type WorkStoreRpcResponse,
} from './store.js';
import type { NewWorkItem, WorkItemClassification } from './types.js';

const item = (id: string, extra: Partial<NewWorkItem> = {}): NewWorkItem => ({
  id,
  title: `title ${id}`,
  kind: 'bug',
  module: 'free text',
  purpose: 'p',
  impact: 'i',
  description: 'd',
  acceptance: ['a'],
  ...extra,
});
const SESSION = 'claude-1789500000000-cls1';
const reviewer = { agent: 'reviewer', session: SESSION };
const basis = {
  symptom: 'saving a draft twice loses the first copy',
  origin: 'src/x.ts:10 overwrote the draft',
  fix: 'abcdef1 keeps both copies',
};
const review = (extra: Partial<NonNullable<WorkItemClassification['review']>> = {}) => ({
  verdict: 'current' as const,
  summary: 'still fails on main',
  evidence: ['src/x.ts:10 still calls the old path'],
  revision: 'a'.repeat(40),
  reviewer,
  ...extra,
});

let directory: string;
let store: WorkStore;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'development-classify-'));
  store = new WorkStore(path.join(directory, 'items.sqlite'));
  store.recordSession({ id: SESSION, tool: 'claude', cwd: directory, branch: 'main' });
});
afterEach(() => {
  store.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('classify', () => {
  it('records module, scope and review without touching status, authorization, design or verification', () => {
    store.create(item('A'));
    const requested = store.design('A', { size: 'small', scope: ['src/'], plan: 'p', topic: 't' }, 'review');
    const approved = store.decideApproval('A', requested.approval!.id, 'approved', 'owner');
    const classified = store.classify(
      'A',
      { moduleKey: 'development-workflow', scope: 'system', review: review() },
      'batch review of development items',
    );
    expect(classified).toMatchObject({
      status: approved.status,
      authorizedBy: approved.authorizedBy,
      design: approved.design,
      approval: approved.approval,
      moduleKey: 'development-workflow',
      scope: 'system',
      review: { verdict: 'current', reviewer, revision: 'a'.repeat(40) },
    });
    expect(classified.review!.reviewedAt).toMatch(/^\d{4}-/);
    const detail = store.get('A');
    expect(detail.history!.at(-1)).toMatchObject({
      from: 'ready',
      to: 'ready',
      reason: 'Classify moduleKey, scope, review: batch review of development items',
    });
  });

  it('keeps omitted fields, clears null fields, and survives amend', () => {
    store.create(item('A'));
    store.classify('A', { moduleKey: 'chronicle', scope: 'module' }, 'r');
    store.classify('A', { scope: null }, 'r');
    expect(store.get('A').item).toMatchObject({ moduleKey: 'chronicle' });
    expect(store.get('A').item.scope).toBeUndefined();
    store.amend('A', { ...item('A'), title: 'renamed' }, 'rename');
    expect(store.get('A').item).toMatchObject({ title: 'renamed', moduleKey: 'chronicle' });
  });

  it('works on closed items so a candidate can be explained after the decision', () => {
    store.create(item('A'));
    store.transition('A', 'withdrawn', 'superseded');
    expect(store.classify('A', { review: review({ verdict: 'stale' }) }, 'r').status).toBe('withdrawn');
  });

  it.each([
    [{}, 'classify needs moduleKey, scope or review'],
    [{ moduleKey: 'Development Workflow' }, 'moduleKey must be a module handbook slug'],
    [{ scope: 'global' }, 'scope must be one of system, module'],
    [{ review: review({ verdict: 'fixed' as never }) }, 'review.verdict must be one of'],
    [{ review: review({ summary: ' ' }) }, 'review.summary is required'],
    [{ review: review({ evidence: [] }) }, 'review.evidence must contain nonempty strings'],
    [{ review: review({ verdict: 'duplicate-candidate' }) }, 'review.duplicateOf is required'],
    [{ review: review({ verdict: 'duplicate-candidate', duplicateOf: 'A' }) }, 'cannot duplicate itself'],
    [{ review: review({ verdict: 'duplicate-candidate', duplicateOf: 'NOPE' }) }, 'Unknown work item: NOPE'],
    [{ review: review({ duplicateOf: 'B' }) }, 'duplicateOf applies only to duplicate-candidate'],
    [{ review: review({ basis }) }, 'review.basis applies only to stale'],
    [{ review: review({ verdict: 'stale', basis: { ...basis, origin: ' ' } }) }, 'review.basis.origin is required'],
    [{ review: review({ revision: 'abc' }) }, 'A full commit SHA is required'],
    [{ review: review({ reviewer: { agent: 'x', session: 'claude-1789500000000-none' } }) }, 'was not issued'],
  ] as Array<[WorkItemClassification, string]>)('rejects %j', (input, message) => {
    store.create(item('A'));
    store.create(item('B'));
    const before = store.get('A');
    expect(() => store.classify('A', input, 'r')).toThrow(message);
    expect(store.get('A')).toEqual(before);
  });

  it('keeps a stale basis, and still accepts and returns a stale review without one', () => {
    store.create(item('A'));
    store.create(item('B'));
    expect(store.classify('A', { review: review({ verdict: 'stale', basis }) }, 'r').review).toMatchObject({
      verdict: 'stale',
      basis,
    });
    const older = store.classify('B', { review: review({ verdict: 'stale' }) }, 'r');
    expect(older.review).not.toHaveProperty('basis');
    expect(store.get('B').item.review).toMatchObject({ verdict: 'stale', summary: 'still fails on main' });
  });

  it('accepts a duplicate candidate that names another item', () => {
    store.create(item('A'));
    store.create(item('B'));
    const result = store.classify('A', { review: review({ verdict: 'duplicate-candidate', duplicateOf: 'B' }) }, 'r');
    expect(result.review).toMatchObject({ verdict: 'duplicate-candidate', duplicateOf: 'B' });
    expect(result.status).toBe('proposed');
  });

  it('gives a mainline a module but never a scope or review', () => {
    store.create(item('ML', { kind: 'mainline', authorizedBy: 'user' }));
    expect(store.classify('ML', { moduleKey: 'development-workflow' }, 'r').moduleKey).toBe('development-workflow');
    expect(() => store.classify('ML', { scope: 'system' }, 'r')).toThrow('A mainline takes no scope or review');
    expect(() => store.classify('ML', { review: review() }, 'r')).toThrow('A mainline takes no scope or review');
  });
});

describe('classify on a bound store', () => {
  let localFile: string;
  let remoteFile: string;
  const config = { version: 1 as const, sshTarget: 'authority', codeRoot: '/srv/code', node: '/usr/bin/node' };
  beforeEach(() => {
    localFile = path.join(directory, 'data', 'development.sqlite');
    remoteFile = path.join(directory, 'remote.sqlite');
    new WorkStore(localFile).close();
    const remote = new WorkStore(remoteFile);
    remote.create(item('A'));
    remote.close();
  });

  it('sends classification to an authority that supports it', () => {
    const transport = (request: WorkStoreRpcRequest): WorkStoreRpcResponse => handleWorkStoreRpc(remoteFile, request);
    bindWorkStoreAuthority(localFile, config, transport);
    const bound = openWorkStore(directory, { accessToken: null, authorityTransport: transport });
    try {
      expect(bound.classify('A', { moduleKey: 'chronicle' }, 'r').moduleKey).toBe('chronicle');
    } finally {
      bound.close();
    }
  });

  it('refuses to send classification to an authority on older code', () => {
    const calls: WorkStoreRpcRequest[] = [];
    const older = (request: WorkStoreRpcRequest): WorkStoreRpcResponse => {
      calls.push(request);
      if (request.operation === 'query' && request.method === 'features')
        return { operation: 'query', result: ['mainline', 'web-approval'] };
      if (request.operation === 'invoke' && request.method === 'classify')
        throw new WorkStoreRpcError('Unsupported work store RPC method: classify', 'rejected');
      return handleWorkStoreRpc(remoteFile, request);
    };
    bindWorkStoreAuthority(localFile, config, older);
    const bound = openWorkStore(directory, { accessToken: null, authorityTransport: older });
    try {
      calls.length = 0;
      expect(() => bound.classify('A', { moduleKey: 'chronicle' }, 'r')).toThrow('does not support classification yet');
      expect(calls.every((call) => call.operation === 'query')).toBe(true);
    } finally {
      bound.close();
    }
  });

  it('sends a stale basis only to an authority that keeps it', () => {
    const calls: WorkStoreRpcRequest[] = [];
    const older = (request: WorkStoreRpcRequest): WorkStoreRpcResponse => {
      calls.push(request);
      if (request.operation === 'query' && request.method === 'features')
        return { operation: 'query', result: ['classification'] };
      return handleWorkStoreRpc(remoteFile, request);
    };
    bindWorkStoreAuthority(localFile, config, older);
    const bound = openWorkStore(directory, { accessToken: null, authorityTransport: older });
    try {
      bound.recordSession({ id: SESSION, tool: 'claude', cwd: directory, branch: 'main' });
      calls.length = 0;
      expect(() => bound.classify('A', { review: review({ verdict: 'stale', basis }) }, 'r')).toThrow(
        'does not support review-basis yet',
      );
      expect(calls.every((call) => call.operation === 'query')).toBe(true);
      expect(bound.classify('A', { review: review({ verdict: 'stale' }) }, 'r').review?.verdict).toBe('stale');
    } finally {
      bound.close();
    }
    const current = (request: WorkStoreRpcRequest): WorkStoreRpcResponse => handleWorkStoreRpc(remoteFile, request);
    const fresh = openWorkStore(directory, { accessToken: null, authorityTransport: current });
    try {
      expect(
        fresh.classify(
          'A',
          { review: review({ verdict: 'stale', basis: { ...basis, fix: 'src/x.ts:12 copies' } }) },
          'r',
        ).review,
      ).toMatchObject({ basis: { fix: 'src/x.ts:12 copies' } });
    } finally {
      fresh.close();
    }
  });
});
