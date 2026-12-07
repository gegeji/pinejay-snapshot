import Database from 'better-sqlite3';
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workItemsCommand } from '../../shared/workflow/development/cli.js';
import { cliMachineClient } from '../../shared/workflow/work-authority-token.js';
import { materialize, type StoredHistoryRow } from './history-diff.js';
import { preCommitTopics, topicDone } from '../../shared/workflow/commands.js';
import { _testOnly_resetInstallPaths } from '../../shared/storage/install-paths.js';
import {
  readStorageRootsConfig,
  storageCredentialPath,
  writeStorageRootsConfig,
} from '../../shared/storage/roots-config.js';
import { ACCESS_TOKEN_FILE, type HttpsAttempt } from './authority-https.js';
import {
  bindWorkStoreAuthority,
  buildAuthorityRemoteCommand,
  handleWorkStoreRpc,
  machineClientTransports,
  openWorkStore,
  readWorkAuthorityClientConfig,
  readWorkAuthorityConfig,
  WORK_AUTHORITY_CLIENT_FILE,
  workStoreAvailable,
  workStorePath,
  snapshotWorkStore,
  type WorkAuthorityConfig,
  type WorkStoreRpcRequest,
  type WorkStoreRpcResponse,
  WorkStore,
  WorkStoreRpcError,
} from './store.js';

const authority: WorkAuthorityConfig = {
  version: 1,
  sshTarget: 'oracle',
  codeRoot: "/data/nanoclaw/code with 'quote",
  sudoUser: 'nanoclaw',
  node: '/usr/local/bin/node',
};

const itemInput = (id: string) => ({
  id,
  title: id,
  kind: 'bug' as const,
  module: 'workflow',
  purpose: 'share one registry',
  impact: 'cross-host claims diverge',
  description: 'use the Oracle authority',
  acceptance: ['one claimant'],
});

describe('development registry authority', () => {
  let directory: string;
  let localFile: string;
  let remoteFile: string;
  function approvedReplica(id: string, design: import('./types.js').WorkItemDesign) {
    const website = new WorkStore(remoteFile);
    if (!website.list().some((item) => item.id === id)) website.create(itemInput(id));
    const pending = website.design(id, design, 'request review');
    website.decideApproval(id, pending.approval!.id, 'approved', 'owner');
    website.close();
    const snapshot = snapshotWorkStore(remoteFile);
    const db = new Database(localFile);
    db.prepare('INSERT OR REPLACE INTO work_items(id,payload) VALUES (?,?)').run(
      id,
      snapshot.items.find((row) => row.id === id)!.payload,
    );
    db.prepare('DELETE FROM work_history WHERE item_id=?').run(id);
    for (const row of snapshot.history.filter((row) => row.itemId === id))
      db.prepare('INSERT INTO work_history(item_id,payload) VALUES (?,?)').run(id, row.payload);
    db.close();
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'work-authority-'));
    localFile = path.join(directory, 'data', 'development.sqlite');
    remoteFile = path.join(directory, 'remote.sqlite');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function localTransport(calls: WorkStoreRpcRequest[] = [], responses: WorkStoreRpcResponse[] = []) {
    return (request: WorkStoreRpcRequest): WorkStoreRpcResponse => {
      calls.push(request);
      const response = handleWorkStoreRpc(remoteFile, request);
      responses.push(response);
      return response;
    };
  }

  it('sends an owner instruction with a design only to an authority that supports it', () => {
    new WorkStore(localFile).close();
    const remote = new WorkStore(remoteFile);
    remote.create(itemInput('OWNED'));
    remote.close();
    const calls: WorkStoreRpcRequest[] = [];
    bindWorkStoreAuthority(localFile, authority, localTransport(calls));
    const design = { size: 'small' as const, brief: 'Fix it.', scope: ['src/'], plan: 'fix', topic: 'owned' };

    calls.length = 0;
    const store = openWorkStore(directory, { accessToken: null, authorityTransport: localTransport(calls) });
    expect(store.design('OWNED', design, 'owner assigned', 'ship it')).toMatchObject({
      status: 'ready',
      authorizedBy: 'ship it',
    });
    expect(calls.filter((call) => call.operation === 'invoke')).toEqual([
      expect.objectContaining({ method: 'design', args: ['OWNED', design, 'owner assigned', 'ship it'] }),
    ]);
    store.close();

    const olderCalls: WorkStoreRpcRequest[] = [];
    const older = openWorkStore(directory, {
      accessToken: null,
      authorityTransport: (request) => {
        olderCalls.push(request);
        if (request.operation === 'query' && request.method === 'features')
          return { operation: 'query', result: ['mainline', 'web-approval', 'classification', 'conditions'] };
        return handleWorkStoreRpc(remoteFile, request);
      },
    });
    expect(() => older.design('OWNED', design, 'owner assigned', 'ship it')).toThrow(
      'does not support owner-authorization',
    );
    expect(olderCalls.some((call) => call.operation === 'invoke')).toBe(false);
    expect(older.design('OWNED', design, 'agent found more')).toMatchObject({
      status: 'designed',
      authorizedBy: null,
    });
    older.close();
  });

  it('records a delegated confirmation through the authority and refuses an older one', () => {
    const remote = new WorkStore(remoteFile);
    remote.create({
      ...itemInput('USER'),
      acceptance: ['one claimant', { text: 'looks right to the owner', check: 'user', label: 'Look at it' }],
    });
    remote.close();
    new WorkStore(localFile).close();
    bindWorkStoreAuthority(localFile, authority, localTransport());
    const calls: WorkStoreRpcRequest[] = [];
    const store = openWorkStore(directory, { accessToken: null, authorityTransport: localTransport(calls) });
    expect(() => store.confirmDelegated('USER', { condition: 'c2', authorizedBy: '', by: 'agent' })).toThrow(
      'authorizedBy',
    );
    expect(() => store.confirmDelegated('USER', { condition: 'c2', authorizedBy: 'yes', by: 'agent' })).toThrow(
      'code conditions pass',
    );
    expect(calls.filter((call) => call.operation === 'invoke').map((call) => call.method)).toEqual([
      'confirmDelegated',
      'confirmDelegated',
    ]);
    store.close();

    const older = openWorkStore(directory, {
      accessToken: null,
      authorityTransport: (request) =>
        request.operation === 'query' && request.method === 'features'
          ? { operation: 'query', result: ['conditions'] }
          : handleWorkStoreRpc(remoteFile, request),
    });
    expect(() => older.unrecordDelegated('USER', { condition: 'c2', by: 'agent', reason: 'x' })).toThrow(
      'does not support delegated-conditions',
    );
    older.close();
  });

  it('defers an item through the authority and refuses an authority without the one-line stages', () => {
    const remote = new WorkStore(remoteFile);
    remote.create(itemInput('LATER'));
    remote.close();
    new WorkStore(localFile).close();
    bindWorkStoreAuthority(localFile, authority, localTransport());
    const store = openWorkStore(directory, { accessToken: null, authorityTransport: localTransport() });
    expect(
      store.transition('LATER', 'deferred', 'worth doing after the panel', undefined, undefined, '2027-01-04'),
    ).toMatchObject({
      status: 'deferred',
      deferral: { reason: 'worth doing after the panel', revisitAt: '2027-01-04T00:00:00.000Z' },
    });
    store.close();

    const older = openWorkStore(directory, {
      accessToken: null,
      authorityTransport: (request) =>
        request.operation === 'query' && request.method === 'features'
          ? { operation: 'query', result: ['conditions', 'review-basis'] }
          : handleWorkStoreRpc(remoteFile, request),
    });
    expect(() => older.transition('LATER', 'deferred', 'again')).toThrow('does not support stages-v2');
    expect(() => older.complete('LATER', 'a'.repeat(40))).toThrow('does not support stages-v2');
    older.close();
  });

  it('rewords a user condition through the authority and refuses an older one', () => {
    const remote = new WorkStore(remoteFile);
    remote.create({
      ...itemInput('USER'),
      acceptance: ['one claimant', { text: 'looks right to the owner', check: 'user', label: 'Look at it' }],
    });
    remote.close();
    new WorkStore(localFile).close();
    bindWorkStoreAuthority(localFile, authority, localTransport());
    const calls: WorkStoreRpcRequest[] = [];
    const store = openWorkStore(directory, { accessToken: null, authorityTransport: localTransport(calls) });
    const wording = {
      condition: 'c2',
      label: 'Check the page',
      text: 'Open the page and see if it reads well',
      reason: 'plain',
      by: 'agent',
    };
    expect(store.relabelUserCondition('USER', wording).acceptance[1]).toMatchObject({
      label: 'Check the page',
      state: 'open',
    });
    expect(calls.filter((call) => call.operation === 'invoke').map((call) => call.method)).toEqual([
      'relabelUserCondition',
    ]);
    store.close();

    const older = openWorkStore(directory, {
      accessToken: null,
      authorityTransport: (request) =>
        request.operation === 'query' && request.method === 'features'
          ? { operation: 'query', result: ['conditions', 'delegated-conditions'] }
          : handleWorkStoreRpc(remoteFile, request),
    });
    expect(() => older.relabelUserCondition('USER', wording)).toThrow('does not support relabel-user-condition');
    older.close();
  });

  it('answers each read with one authority query, copies no snapshot and never falls back after disconnect', () => {
    const local = new WorkStore(localFile);
    local.create(itemInput('LOCAL'));
    local.close();
    const remote = new WorkStore(remoteFile);
    remote.create(itemInput('REMOTE'));
    remote.close();
    const calls: WorkStoreRpcRequest[] = [];
    bindWorkStoreAuthority(localFile, authority, localTransport(calls));

    calls.length = 0;
    const responses: WorkStoreRpcResponse[] = [];
    const store = openWorkStore(directory, { accessToken: null, authorityTransport: localTransport(calls, responses) });
    expect(calls).toEqual([]);
    expect(
      store
        .list()
        .map((item) => item.id)
        .sort(),
    ).toEqual(['LOCAL', 'REMOTE']);
    expect(store.get('LOCAL').item.id).toBe('LOCAL');
    expect(store.get('REMOTE').history).toHaveLength(1);
    expect(calls).toEqual([
      { operation: 'query', method: 'list', args: [{}] },
      { operation: 'query', method: 'get', args: ['LOCAL'] },
      { operation: 'query', method: 'get', args: ['REMOTE'] },
    ]);
    expect(() => store.get('MISSING')).toThrow(/^Unknown work item: MISSING$/);
    store.create(itemInput('FRESH'));
    store.transition('FRESH', 'designed', 'triaged remotely', undefined);
    expect(calls.at(-1)).toMatchObject({ operation: 'invoke', args: ['FRESH', 'designed', 'triaged remotely'] });
    expect(store.get('FRESH').item.status).toBe('designed');
    expect(store.list({ status: 'designed' }).map((item) => item.id)).toEqual(['FRESH']);
    expect(calls.map((call) => call.operation)).toEqual([
      'query',
      'query',
      'query',
      'query',
      'invoke',
      'invoke',
      'query',
      'query',
    ]);
    expect(responses.filter((response) => 'snapshot' in response)).toEqual([]);
    store.close();
    const remoteAfterMutation = new WorkStore(remoteFile);
    expect(remoteAfterMutation.get('FRESH').item).toMatchObject({ id: 'FRESH', status: 'designed' });
    remoteAfterMutation.close();

    let networkDown = false;
    const liveTransport = localTransport();
    const disconnected = openWorkStore(directory, {
      accessToken: null,
      authorityTransport: (request) => {
        if (networkDown) throw new Error('network down');
        return liveTransport(request);
      },
    });
    const before = snapshotWorkStore(localFile);
    networkDown = true;
    expect(() => {
      disconnected.create(itemInput('MUST-NOT-BE-LOCAL'));
    }).toThrow(/outcome may be unknown/i);
    disconnected.close();
    expect(snapshotWorkStore(localFile)).toEqual(before);
  });

  it('answers the panel reads of a bound store through the asynchronous query transport only', async () => {
    const remote = new WorkStore(remoteFile);
    remote.create(itemInput('REMOTE'));
    remote.design(
      'REMOTE',
      { size: 'small', scope: ['src/'], plan: 'review it', topic: 'review', brief: 'review it' },
      'request review',
    );
    remote.close();
    new WorkStore(localFile).close();
    bindWorkStoreAuthority(localFile, authority, localTransport());
    const queries: WorkStoreRpcRequest[] = [];
    const store = openWorkStore(directory, {
      accessToken: null,
      authorityTransport: () => {
        throw new Error('the synchronous transport must not be used');
      },
      authorityQueryTransport: async (request) => {
        queries.push(request);
        return handleWorkStoreRpc(remoteFile, request);
      },
    });
    expect((await store.approvalsAsync()).map((item) => item.id)).toEqual(['REMOTE']);
    expect((await store.listAsync()).map((item) => item.id)).toEqual(['REMOTE']);
    expect((await store.getAsync('REMOTE')).item.id).toBe('REMOTE');
    expect((await store.groupsAsync()).total).toBe(1);
    await expect(store.getAsync('MISSING')).rejects.toThrow(/^Unknown work item: MISSING$/);
    expect(queries.map((request) => request.operation === 'query' && request.method)).toEqual([
      'approvals',
      'list',
      'get',
      'groups',
      'get',
    ]);
    store.close();

    const local = new WorkStore(remoteFile, { readonly: true });
    expect(await local.approvalsAsync()).toEqual(local.approvals());
    expect(await local.groupsAsync()).toEqual(local.groups());
    await expect(local.getAsync('MISSING')).rejects.toThrow(/^Unknown work item: MISSING$/);
    local.close();
  });

  it('returns the JSON error contract when the initial authority snapshot is unreachable', async () => {
    const local = new WorkStore(localFile);
    local.create(itemInput('LOCAL'));
    local.close();
    new WorkStore(remoteFile).close();
    bindWorkStoreAuthority(localFile, authority, localTransport());
    const fakeBin = path.join(directory, 'bin');
    fs.mkdirSync(fakeBin);
    const fakeSsh = path.join(fakeBin, 'ssh');
    fs.writeFileSync(fakeSsh, '#!/bin/sh\nexit 255\n', { mode: 0o700 });
    const previousPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${previousPath ?? ''}`;
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await workItemsCommand(['work-items', 'list', '--json'], directory)).toBe(2);
    } finally {
      process.env.PATH = previousPath;
    }
    expect(JSON.parse(output.mock.calls.at(-1)![0] as string)).toMatchObject({
      ok: false,
      error: expect.stringContaining('Remote development authority oracle failed'),
    });
  });

  it('validates each claim against current authority state across stale clients', () => {
    const local = new WorkStore(localFile);
    const item = local.create(itemInput('CLAIM'));
    approvedReplica(item.id, {
      size: 'small',
      scope: ['src/extensions/development/store.ts'],
      plan: 'share the authority',
      topic: 'authority',
    });
    local.recordSession({ id: 'codex-1789500000000-first', tool: 'codex', cwd: directory, branch: 'main' });
    local.recordSession({ id: 'codex-1789500000001-second', tool: 'codex', cwd: directory, branch: 'main' });
    local.close();
    new WorkStore(remoteFile).close();
    const transport = localTransport();
    bindWorkStoreAuthority(localFile, authority, transport);
    const first = openWorkStore(directory, { accessToken: null, authorityTransport: transport });
    const second = openWorkStore(directory, { accessToken: null, authorityTransport: transport });
    first.claim({
      itemId: item.id,
      role: 'implementation',
      agent: 'first',
      session: 'codex-1789500000000-first',
      topic: 'authority',
      worktree: directory,
    });
    expect(() =>
      second.claim({
        itemId: item.id,
        role: 'implementation',
        agent: 'second',
        session: 'codex-1789500000001-second',
        topic: 'authority',
        worktree: directory,
      }),
    ).toThrow(/already claimed/i);
    first.close();
    second.close();
  });

  it('rejects remote mutations from a readonly store before transport', () => {
    const local = new WorkStore(localFile);
    local.create(itemInput('LOCAL'));
    local.close();
    new WorkStore(remoteFile).close();
    const transport = localTransport();
    bindWorkStoreAuthority(localFile, authority, transport);
    let invoked = 0;
    const readonly = openWorkStore(directory, {
      accessToken: null,
      readonly: true,
      authorityTransport: (request) => {
        invoked += 1;
        return transport(request);
      },
    });
    expect(readonly.list()).toHaveLength(1);
    expect(() => readonly.create(itemInput('NO'))).toThrow(/readonly/i);
    expect(invoked).toBe(1);
    readonly.close();
    expect(() => handleWorkStoreRpc(remoteFile, { operation: 'snapshot' } as unknown as WorkStoreRpcRequest)).toThrow(
      /unsupported work store rpc operation: snapshot/i,
    );
    expect(new WorkStore(remoteFile).list().map((item) => item.id)).toEqual(['LOCAL']);
    expect(() =>
      handleWorkStoreRpc(remoteFile, {
        operation: 'invoke',
        method: 'save',
        args: [],
        readonly: false,
      } as unknown as WorkStoreRpcRequest),
    ).toThrow(/unsupported/i);
    expect(() => handleWorkStoreRpc(localFile, { operation: 'query', method: 'list', args: [] })).toThrow(
      /cannot forward/i,
    );
  });

  it('answers whitelisted read queries from a readonly authority database', () => {
    const remote = new WorkStore(remoteFile);
    remote.create(itemInput('OPEN'));
    remote.create(itemInput('GONE'));
    remote.transition('GONE', 'withdrawn', 'not needed');
    remote.close();
    const query = (method: string, args: unknown[]) =>
      handleWorkStoreRpc(remoteFile, { operation: 'query', method, args } as unknown as WorkStoreRpcRequest);
    expect(query('list', [{ open: true }])).toMatchObject({ operation: 'query', result: [{ id: 'OPEN' }] });
    expect(query('list', [{ open: true }])).not.toHaveProperty('snapshot');
    expect(query('get', ['GONE'])).toMatchObject({ result: { item: { id: 'GONE', status: 'withdrawn' } } });
    expect(query('executions', [{ topic: 'none' }])).toEqual({ operation: 'query', result: [] });
    expect(() => query('get', ['MISSING'])).toThrow(/^Unknown work item: MISSING$/);
    expect(() => query('create', [itemInput('NOT-A-READ')])).toThrow(/unsupported work store rpc query/i);
    expect(() => query('list', {} as unknown as unknown[])).toThrow(/unsupported/i);
    expect(
      new WorkStore(remoteFile)
        .list()
        .map((item) => item.id)
        .sort(),
    ).toEqual(['GONE', 'OPEN']);
  });

  it('projects summaries, returns only unarchived reports and records all archive outcomes in one call', () => {
    const remote = new WorkStore(remoteFile);
    remote.create(itemInput('GONE'));
    remote.transition('GONE', 'withdrawn', 'not needed');
    const finished = [0, 1, 2].map((index) => {
      const id = `REPORT-${index}`;
      remote.create(itemInput(id));
      const pending = remote.design(
        id,
        { size: 'small', scope: ['src/extensions/development/store.ts'], plan: 'archive remotely', topic: 'authority' },
        'request review',
      );
      remote.decideApproval(id, pending.approval!.id, 'approved', 'owner');
      const session = `codex-178950000001${index}-report`;
      remote.recordSession({ id: session, tool: 'codex', cwd: directory, branch: 'main' });
      const execution = remote.claim({
        itemId: id,
        role: 'implementation',
        agent: `worker-${index}`,
        session,
        topic: 'authority',
        worktree: directory,
      });
      remote.finish(execution.id, {
        summary: id,
        changes: ['store'],
        evidence: ['fixture'],
        remaining: [],
        revision: 'a'.repeat(40),
        usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
      });
      return execution.id;
    });
    remote.markArchives([{ id: finished[0], reference: 'src_done', error: null }]);
    remote.close();
    const db = new Database(remoteFile);
    db.prepare("UPDATE work_executions SET payload=json_remove(payload,'$.itemAt') WHERE id=?").run(finished[2]);
    db.prepare("UPDATE work_executions SET payload=json_set(payload,'$.itemSnapshot',json(?)) WHERE id=?").run(
      JSON.stringify({ ...itemInput('REPORT-1'), title: 'as claimed' }),
      finished[1],
    );
    db.close();

    const query = (method: string, args: unknown[]) =>
      handleWorkStoreRpc(remoteFile, { operation: 'query', method, args } as unknown as WorkStoreRpcRequest);
    expect(query('summaries', [{ open: true }])).toEqual({
      operation: 'query',
      result: [0, 1, 2].map((index) => ({
        id: `REPORT-${index}`,
        title: `REPORT-${index}`,
        kind: 'bug',
        status: 'awaiting-verification',
      })),
    });
    const pending = query('pendingReports', []) as { result: Array<{ execution: { id: string }; item: unknown }> };
    expect(pending.result.map((entry) => [entry.execution.id, entry.item === null])).toEqual([
      [finished[1], true],
      [finished[2], false],
    ]);
    expect(pending.result[1].item).toMatchObject({ id: 'REPORT-2' });
    const fresh = new WorkStore(remoteFile);
    fresh.create(itemInput('REPORT-3'));
    fresh.design(
      'REPORT-3',
      { size: 'small', brief: 'Do it.', scope: ['src/'], plan: 'archive remotely', topic: 'authority' },
      'owner',
      'user',
    );
    fresh.recordSession({ id: 'codex-1789500000013-report', tool: 'codex', cwd: directory, branch: 'main' });
    const claimed = fresh.claim({
      itemId: 'REPORT-3',
      role: 'implementation',
      agent: 'worker-3',
      session: 'codex-1789500000013-report',
      topic: 'authority',
      worktree: directory,
    });
    expect(claimed.itemSnapshot).toBeUndefined();
    fresh.finish(claimed.id, {
      summary: 'REPORT-3',
      changes: ['store'],
      evidence: ['fixture'],
      remaining: [],
      revision: 'a'.repeat(40),
      usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
    });
    fresh.amend('REPORT-3', { ...itemInput('REPORT-3'), title: 'renamed after the claim' }, 'rename');
    fresh.close();
    const withFresh = query('pendingReports', []) as { result: Array<{ execution: { id: string }; item: unknown }> };
    expect(withFresh.result.find((entry) => entry.execution.id === claimed.id)?.item).toMatchObject({
      id: 'REPORT-3',
      title: 'REPORT-3',
    });
    handleWorkStoreRpc(remoteFile, {
      operation: 'invoke',
      method: 'markArchives',
      args: [[{ id: claimed.id, reference: 'src_c', error: null }]],
      readonly: false,
    });

    handleWorkStoreRpc(remoteFile, {
      operation: 'invoke',
      method: 'markArchives',
      args: [
        [
          { id: finished[1], reference: 'src_b', error: null },
          { id: finished[2], reference: null, error: 'nmem down' },
        ],
      ],
      readonly: false,
    });
    const archives = new WorkStore(remoteFile, { readonly: true })
      .executions()
      .filter((e) => finished.includes(e.id))
      .map((e) => e.archive);
    expect(archives).toEqual([
      { status: 'synced', reference: 'src_done', error: null },
      { status: 'synced', reference: 'src_b', error: null },
      { status: 'pending', reference: null, error: 'nmem down' },
    ]);
    expect(() =>
      handleWorkStoreRpc(remoteFile, {
        operation: 'invoke',
        method: 'markArchives',
        args: [
          [
            { id: finished[1], reference: 'src_x', error: null },
            { id: 'missing', reference: 'src_y', error: null },
          ],
        ],
        readonly: false,
      }),
    ).toThrow(/Unknown execution: missing/);
    expect(new WorkStore(remoteFile, { readonly: true }).executions({ id: finished[1] })[0].archive.reference).toBe(
      'src_b',
    );
  });

  it('preserves prefix history, server-only items, running executions and issued sessions', () => {
    const local = new WorkStore(localFile);
    const shared = local.create(itemInput('SHARED'));
    local.markMigrated();
    const prefix = snapshotWorkStore(localFile);
    handleWorkStoreRpc(remoteFile, { operation: 'merge', snapshot: prefix, bindingId: `bind-${'0'.repeat(64)}` });
    const remote = new WorkStore(remoteFile);
    remote.create(itemInput('SERVER-ONLY'));
    remote.close();
    const remoteDb = new Database(remoteFile);
    remoteDb.prepare("UPDATE work_metadata SET value='server-later' WHERE key='legacy-import'").run();
    remoteDb.close();
    approvedReplica(shared.id, {
      size: 'small',
      scope: ['src/extensions/development/store.ts'],
      plan: 'bind',
      topic: 'authority',
    });
    local.recordSession({ id: 'codex-1789500000002-local', tool: 'codex', cwd: directory, branch: 'main' });
    const running = local.claim({
      itemId: shared.id,
      role: 'implementation',
      agent: 'worker',
      session: 'codex-1789500000002-local',
      topic: 'authority',
      worktree: directory,
    });
    const reported = local.create(itemInput('REPORTED'));
    approvedReplica(reported.id, {
      size: 'small',
      scope: ['src/extensions/development/store.ts'],
      plan: 'bind reports',
      topic: 'authority',
    });
    local.recordSession({ id: 'codex-1789500000003-report', tool: 'codex', cwd: directory, branch: 'main' });
    const completed = local.claim({
      itemId: reported.id,
      role: 'implementation',
      agent: 'reporter',
      session: 'codex-1789500000003-report',
      topic: 'authority',
      worktree: directory,
    });
    local.finish(completed.id, {
      summary: 'report survives merge',
      changes: ['authority'],
      evidence: ['fixture'],
      remaining: [],
      revision: 'a'.repeat(40),
      usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
    });
    local.markArchives([{ id: completed.id, reference: 'src_report', error: null }]);
    local.close();

    bindWorkStoreAuthority(localFile, authority, localTransport());
    const merged = new WorkStore(remoteFile);
    expect(
      merged
        .list()
        .map((item) => item.id)
        .sort(),
    ).toEqual(['REPORTED', 'SERVER-ONLY', 'SHARED']);
    expect(merged.get(shared.id).history?.map((event) => event.to)).toEqual(['proposed', 'designed', 'ready', 'ready']);
    expect(merged.get(shared.id).executions[0]).toMatchObject({ id: running.id, status: 'running' });
    expect(merged.issuedSession('codex-1789500000002-local')).not.toBeNull();
    merged.close();
    expect(snapshotWorkStore(remoteFile).metadata).toContainEqual({ key: 'legacy-import', value: 'server-later' });
    const reportStore = new WorkStore(remoteFile);
    const report = reportStore.get(reported.id).executions[0];
    expect(report).toMatchObject({
      id: completed.id,
      status: 'completed',
      report: { summary: 'report survives merge' },
      archive: { status: 'synced', reference: 'src_report' },
    });
    reportStore.close();
  });

  it('rolls back a divergent merge and leaves local authority unset', () => {
    const local = new WorkStore(localFile);
    const shared = local.create(itemInput('FORK'));
    const prefix = snapshotWorkStore(localFile);
    handleWorkStoreRpc(remoteFile, { operation: 'merge', snapshot: prefix, bindingId: `bind-${'0'.repeat(64)}` });
    local.transition(shared.id, 'withdrawn', 'local decision');
    local.close();
    const remote = new WorkStore(remoteFile);
    remote.transition(shared.id, 'designed', 'server decision');
    remote.close();
    const before = snapshotWorkStore(remoteFile);

    expect(() => bindWorkStoreAuthority(localFile, authority, localTransport())).toThrow(/divergent history/i);
    expect(snapshotWorkStore(remoteFile)).toEqual(before);
    expect(readWorkAuthorityConfig(localFile)).toBeNull();
  });

  it('keeps correction and pending rearchive state when item history is unchanged', () => {
    const local = new WorkStore(localFile);
    const item = local.create(itemInput('CORRECTION'));
    approvedReplica(item.id, {
      size: 'small',
      scope: ['src/extensions/development/store.ts'],
      plan: 'merge correction',
      topic: 'authority',
    });
    local.recordSession({ id: 'codex-1789500000004-correct', tool: 'codex', cwd: directory, branch: 'main' });
    const execution = local.claim({
      itemId: item.id,
      role: 'implementation',
      agent: 'wrong-agent',
      session: 'codex-1789500000004-correct',
      topic: 'authority',
      worktree: directory,
    });
    local.finish(execution.id, {
      summary: 'done',
      changes: ['authority'],
      evidence: ['fixture'],
      remaining: [],
      revision: 'a'.repeat(40),
      usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
    });
    local.markArchives([{ id: execution.id, reference: 'src_old', error: null }]);
    handleWorkStoreRpc(remoteFile, {
      operation: 'merge',
      snapshot: snapshotWorkStore(localFile),
      bindingId: `bind-${'1'.repeat(64)}`,
    });
    local.correctExecution(execution.id, {
      field: 'agent',
      value: 'real-agent',
      reason: 'claim typo',
      correctedBy: 'owner',
    });
    local.close();

    bindWorkStoreAuthority(localFile, authority, localTransport());
    const merged = new WorkStore(remoteFile).get(item.id).executions[0];
    expect(merged.corrections).toHaveLength(1);
    expect(merged.archive).toEqual({ status: 'pending', reference: 'src_old', error: null });
  });

  it('freezes writers that opened the old local database before binding', () => {
    const oldWriter = new WorkStore(localFile);
    oldWriter.create(itemInput('BEFORE'));
    new WorkStore(remoteFile).close();
    bindWorkStoreAuthority(localFile, authority, localTransport());
    expect(() => oldWriter.create(itemInput('AFTER'))).toThrow(/updated canonical workflow entry/i);
    oldWriter.close();
  });

  it('changes only the transport of a bound store, keeping the write freeze', () => {
    const oldWriter = new WorkStore(localFile);
    new WorkStore(remoteFile).close();
    bindWorkStoreAuthority(localFile, authority, localTransport());
    const withHttps = { ...authority, https: { url: 'https://nano.example.com/work-rpc' } };
    const calls: WorkStoreRpcRequest[] = [];
    expect(bindWorkStoreAuthority(localFile, withHttps, localTransport(calls)).bindingId).toBe('transport-updated');
    expect(calls).toEqual([]);
    expect(readWorkAuthorityConfig(localFile)).toEqual(withHttps);
    expect(bindWorkStoreAuthority(localFile, withHttps, localTransport(calls)).bindingId).toBe('already-bound');
    expect(bindWorkStoreAuthority(localFile, authority, localTransport(calls)).bindingId).toBe('transport-updated');
    expect(readWorkAuthorityConfig(localFile)).toEqual(authority);
    expect(() => bindWorkStoreAuthority(localFile, { ...withHttps, sshTarget: 'other' }, localTransport())).toThrow(
      'already bound to another authority',
    );
    expect(() => oldWriter.create(itemInput('AFTER'))).toThrow(/updated canonical workflow entry/i);
    oldWriter.close();
  });

  it('retries an ambiguous bind idempotently without duplicate history or backups', () => {
    const local = new WorkStore(localFile);
    local.create(itemInput('RETRY'));
    local.close();
    new WorkStore(remoteFile).close();
    let loseReply = true;
    const transport = (request: WorkStoreRpcRequest): WorkStoreRpcResponse => {
      const response = handleWorkStoreRpc(remoteFile, request);
      if (request.operation === 'merge' && loseReply) {
        loseReply = false;
        throw new Error('connection lost after commit');
      }
      return response;
    };
    expect(() => bindWorkStoreAuthority(localFile, authority, transport)).toThrow(/safe to retry/i);
    const first = snapshotWorkStore(remoteFile);
    const result = bindWorkStoreAuthority(localFile, authority, transport);
    expect(snapshotWorkStore(remoteFile).history).toEqual(first.history);
    expect(result.bindingId).toMatch(/^bind-/);
    const remoteBackups = fs
      .readdirSync(directory)
      .filter((name) => name.startsWith('remote.sqlite.authority-backup-'));
    expect(remoteBackups).toHaveLength(1);
  });

  it('reads an RPC request that reaches the workflow entry in delayed chunks', async () => {
    const repo = path.join(directory, 'repo');
    fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    const seeded = new WorkStore(path.join(repo, 'data', 'development.sqlite'));
    seeded.create(itemInput('CHUNKED'));
    seeded.close();
    const checkout = process.cwd();
    const child = spawn(
      process.execPath,
      [
        '--import',
        pathToFileURL(path.join(checkout, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href,
        path.join(checkout, 'scripts', 'workflow-guard.ts'),
        'work-items',
        'rpc',
        '--json',
      ],
      { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    const exit = new Promise<number | null>((resolve) => child.on('close', resolve));
    const request = JSON.stringify({
      operation: 'query',
      method: 'list',
      args: [],
      padding: 'x'.repeat(2 * 1024 * 1024),
    });
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    await pause(1500);
    for (let offset = 0; offset < request.length; offset += 64 * 1024) {
      child.stdin.write(request.slice(offset, offset + 64 * 1024));
      await pause(5);
    }
    child.stdin.end();
    expect(await exit).toBe(0);
    const envelope = JSON.parse(stdout) as { ok: boolean; result: WorkStoreRpcResponse };
    expect(envelope.ok).toBe(true);
    expect(envelope.result).toMatchObject({ operation: 'query', result: [{ id: 'CHUNKED' }] });
  }, 60_000);

  it('runs bound commands through SSH with a constant number of targeted, compressed queries', async () => {
    const run = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
    run(directory, 'init', '-q', '-b', 'main');
    run(directory, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base');
    const head = run(directory, 'rev-parse', 'HEAD');
    const remoteRepo = path.join(directory, 'remote-repo');
    fs.mkdirSync(path.join(remoteRepo, 'data'), { recursive: true });
    execFileSync('git', ['init', '-q', remoteRepo]);
    remoteFile = path.join(remoteRepo, 'data', 'development.sqlite');

    const seed = new WorkStore(remoteFile);
    seed.create(itemInput('OPEN'));
    seed.create(itemInput('GONE'));
    seed.transition('GONE', 'withdrawn', 'not needed');
    const pending = seed.design(
      'OPEN',
      { size: 'small', scope: ['src/extensions/development/store.ts'], plan: 'query remotely', topic: 'authority' },
      'request review',
    );
    seed.decideApproval('OPEN', pending.approval!.id, 'approved', 'owner');
    seed.recordSession({ id: 'codex-1789500000009-remote', tool: 'codex', cwd: directory, branch: 'main' });
    const running = seed.claim({
      itemId: 'OPEN',
      role: 'implementation',
      agent: 'worker',
      session: 'codex-1789500000009-remote',
      topic: 'authority',
      worktree: directory,
    });
    seed.close();
    new WorkStore(localFile).close();
    bindWorkStoreAuthority(localFile, authority, localTransport());

    const checkout = process.cwd();
    const argsLog = path.join(directory, 'ssh-args.log');
    const requestLog = path.join(directory, 'ssh-requests.log');
    const fakeBin = path.join(directory, 'bin');
    fs.mkdirSync(fakeBin);
    const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
    fs.writeFileSync(
      path.join(fakeBin, 'ssh'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> ${quote(argsLog)}`,
        'input=$(cat)',
        `printf '%s\\n' "$input" >> ${quote(requestLog)}`,
        `cd ${quote(remoteRepo)} || exit 1`,
        `printf '%s' "$input" | exec ${quote(process.execPath)} --import ${quote(pathToFileURL(path.join(checkout, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href)} ${quote(path.join(checkout, 'scripts', 'workflow-guard.ts'))} work-items rpc --json`,
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    fs.writeFileSync(path.join(fakeBin, 'nmem'), `#!/bin/sh\necho '{"source_id":"src_fake"}'\n`, { mode: 0o700 });
    const requests = () => {
      const lines = fs.existsSync(requestLog) ? fs.readFileSync(requestLog, 'utf8').trim().split('\n') : [];
      fs.rmSync(requestLog, { force: true });
      return lines.map((line) => JSON.parse(line) as WorkStoreRpcRequest);
    };
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const command = async (...argv: string[]) => {
      const code = await workItemsCommand(['work-items', ...argv, '--json'], directory);
      return { code, envelope: JSON.parse(output.mock.calls.at(-1)![0] as string) as { ok: boolean; result: unknown } };
    };
    const previousPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${previousPath ?? ''}`;
    try {
      expect((await command('help')).code).toBe(0);
      expect(fs.existsSync(argsLog)).toBe(false);

      const listed = await command('list', '--open', '--compact');
      expect(listed.envelope.result).toEqual({
        total: 1,
        items: [expect.objectContaining({ id: 'OPEN', title: 'OPEN', kind: 'bug', status: 'ready', stage: 'todo' })],
      });
      expect(requests()).toEqual([{ operation: 'query', method: 'find', args: [{}] }]);
      expect(fs.readFileSync(argsLog, 'utf8')).toContain('Compression=yes');
      const legacy = await command('list', '--open', '--compact', '--full');
      expect(legacy.envelope.result).toEqual([{ id: 'OPEN', title: 'OPEN', kind: 'bug', status: 'ready' }]);
      expect(requests()).toEqual([{ operation: 'query', method: 'summaries', args: [{ open: true }] }]);

      expect((await command('show', '--id', 'OPEN')).envelope).toMatchObject({
        ok: true,
        result: { item: { id: 'OPEN' }, executions: { running: { id: running.id } } },
      });
      expect(requests()).toEqual([{ operation: 'query', method: 'view', args: ['OPEN'] }]);
      const packet = await command('packet', '--id', 'OPEN');
      expect(packet.envelope.result).toMatchObject({ item: { item: { id: 'OPEN' } }, previous: [{ id: running.id }] });
      expect(JSON.stringify(packet.envelope.result)).not.toContain('itemSnapshot');
      expect(requests()).toEqual([
        { operation: 'query', method: 'view', args: ['OPEN'] },
        { operation: 'query', method: 'executionPage', args: ['OPEN', { limit: 2 }] },
        { operation: 'query', method: 'executionView', args: [running.id, {}] },
      ]);
      expect((await command('next')).envelope.result).toEqual([]);
      expect(requests()).toEqual([{ operation: 'query', method: 'eligible', args: ['implementation'] }]);

      expect(preCommitTopics(directory).map((topic) => topic.slug)).toContain('authority');
      expect(requests()).toEqual([
        { operation: 'query', method: 'executions', args: [{ status: 'running', role: 'implementation' }] },
        { operation: 'query', method: 'issuedSession', args: ['codex-1789500000009-remote'] },
        { operation: 'query', method: 'get', args: ['OPEN'] },
      ]);
      expect(topicDone({ cwd: directory }, { slug: 'authority', note: null }).severity).toBe('block');
      expect(requests()).toEqual([{ operation: 'query', method: 'executions', args: [{ topic: 'authority' }] }]);

      const report = path.join(directory, 'report.json');
      fs.writeFileSync(
        report,
        JSON.stringify({
          report: {
            summary: 'queried remotely',
            changes: ['store'],
            evidence: ['fake ssh'],
            remaining: [],
            revision: head,
            usage: { inputTokens: 1, cachedTokens: 0, outputTokens: 1 },
          },
        }),
      );
      expect((await command('submit', '--id', 'OPEN', '--input', report)).envelope.ok).toBe(true);
      expect(requests().map((request) => [request.operation, 'method' in request ? request.method : ''])).toEqual([
        ['query', 'get'],
        ['query', 'executions'],
        ['invoke', 'finish'],
        ['query', 'historyEntries'],
      ]);

      expect((await command('archive')).envelope.result).toEqual({ synced: [running.id], failed: [] });
      expect(requests()).toEqual([
        { operation: 'query', method: 'pendingReports', args: [] },
        {
          operation: 'invoke',
          method: 'markArchives',
          args: [[{ id: running.id, reference: 'src_fake', error: null }]],
          readonly: false,
        },
      ]);
      expect((await command('archive')).envelope.result).toEqual({ synced: [], failed: [] });
      expect(requests()).toEqual([{ operation: 'query', method: 'pendingReports', args: [] }]);
    } finally {
      process.env.PATH = previousPath;
    }
    const authorityStore = new WorkStore(remoteFile);
    expect(authorityStore.get('OPEN').item.status).toBe('awaiting-verification');
    expect(authorityStore.executions({ id: running.id })[0].status).toBe('completed');
    authorityStore.close();
  }, 120_000);

  it('projects agent views on the client when the authority predates them, with the same bounded result', () => {
    const remote = new WorkStore(remoteFile);
    remote.create({ ...itemInput('OLD'), title: 'Telegram draft stalls' });
    remote.create(itemInput('OTHER'));
    remote.amend('OLD', { ...itemInput('OLD'), title: 'Telegram draft never replaced' }, 'clearer');
    const expected = {
      find: remote.find({ query: 'telegram draft' }),
      view: remote.view('OLD'),
      history: remote.historyEntries('OLD'),
      entry: remote.historyEntry('OLD', 2),
      executions: remote.executionPage('OLD'),
    };
    remote.close();
    new WorkStore(localFile).close();
    bindWorkStoreAuthority(localFile, authority, localTransport());

    const added = new Set(['find', 'view', 'historyEntries', 'historyEntry', 'executionPage', 'executionView']);
    const calls: WorkStoreRpcRequest[] = [];
    const historyWithItems = (id: string) => {
      const db = new Database(remoteFile, { readonly: true });
      try {
        const rows = db.prepare('SELECT payload FROM work_history WHERE item_id=? ORDER BY rowid').all(id) as Array<{
          payload: string;
        }>;
        return materialize(rows.map((row) => JSON.parse(row.payload) as StoredHistoryRow));
      } finally {
        db.close();
      }
    };
    const olderAuthority = (request: WorkStoreRpcRequest): WorkStoreRpcResponse => {
      calls.push(request);
      if (request.operation === 'query' && added.has(request.method))
        throw new WorkStoreRpcError(`Unsupported work store RPC query: ${request.method}`, 'rejected');
      const response = handleWorkStoreRpc(remoteFile, request);
      if (request.operation === 'query' && request.method === 'get')
        return {
          operation: 'query',
          result: {
            ...(response as { result: object }).result,
            history: historyWithItems(request.args[0] as string),
          },
        };
      return response;
    };
    const store = openWorkStore(directory, { accessToken: null, authorityTransport: olderAuthority });
    expect(store.find({ query: 'telegram draft' })).toEqual(expected.find);
    expect(store.view('OLD')).toEqual(expected.view);
    expect(store.historyEntries('OLD')).toEqual(expected.history);
    expect(store.historyEntry('OLD', 2)).toEqual(expected.entry);
    expect(store.executionPage('OLD')).toEqual(expected.executions);
    expect(calls.map((call) => ('method' in call ? call.method : call.operation))).toEqual([
      'find',
      'list',
      'view',
      'get',
      'historyEntries',
      'get',
      'historyEntry',
      'get',
      'executionPage',
      'get',
    ]);
    store.close();
  });

  it('quotes every remote shell value', () => {
    const quotedRoot = path.join(directory, "root with 'quote;touch SHOULD_NOT_EXIST");
    fs.mkdirSync(quotedRoot);
    const command = buildAuthorityRemoteCommand({
      ...authority,
      codeRoot: quotedRoot,
      sudoUser: undefined,
      node: '/bin/echo',
    });
    const output = execFileSync('/bin/sh', ['-c', command], { cwd: directory, encoding: 'utf8' });
    expect(output.trim()).toBe('--import tsx scripts/workflow-guard.ts work-items rpc --json');
    expect(fs.existsSync(path.join(directory, 'SHOULD_NOT_EXIST'))).toBe(false);
    expect(buildAuthorityRemoteCommand(authority)).toContain("sudo -n -H -u 'nanoclaw'");
  });
});

describe('machine client for checkouts without a bound store', () => {
  const url = 'https://authority.example/work-rpc';
  let directory: string;
  let remoteFile: string;
  let clientFile: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'work-client-'));
    remoteFile = path.join(directory, 'authority.sqlite');
    new WorkStore(remoteFile).close();
    clientFile = storageCredentialPath(WORK_AUTHORITY_CLIENT_FILE);
    fs.mkdirSync(path.dirname(clientFile), { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(clientFile, { force: true });
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const writeClient = (value: unknown = { version: 1, https: { url } }) =>
    fs.writeFileSync(clientFile, JSON.stringify(value), { mode: 0o600 });
  const client = () => readWorkAuthorityClientConfig(clientFile);
  const authorityAt = (file: string) => (request: WorkStoreRpcRequest) => handleWorkStoreRpc(file, request);
  const envelope = (file: string, body: string): HttpsAttempt => ({
    kind: 'response',
    status: 200,
    body: JSON.stringify({ ok: true, result: handleWorkStoreRpc(file, JSON.parse(body) as WorkStoreRpcRequest) }),
  });
  const asDeveloperCommand = () => {
    vi.stubEnv('VITEST', '');
    vi.stubEnv('NODE_ENV', 'production');
  };

  it('sends reads and writes of a fresh checkout to the authority without creating a local store', () => {
    writeClient();
    const root = path.join(directory, 'fresh-clone');
    fs.mkdirSync(root);
    expect(cliMachineClient()).toEqual({ version: 1, https: { url } });
    expect(workStoreAvailable(root, client())).toBe(true);
    const store = openWorkStore(root, {
      accessToken: 'nwa_test',
      machineClient: client(),
      authorityTransport: authorityAt(remoteFile),
    });
    store.create(itemInput('DEV-client01'));
    expect(store.list().map((item) => item.id)).toEqual(['DEV-client01']);
    store.close();
    expect(fs.existsSync(workStorePath(root))).toBe(false);
    const authorityView = new WorkStore(remoteFile, { readonly: true });
    expect(authorityView.get('DEV-client01').item.title).toBe('DEV-client01');
    authorityView.close();
  });

  it('uses HTTPS only and reports an undelivered request as not sent instead of trying SSH', async () => {
    const config = { version: 1 as const, https: { url } };
    const posts: string[] = [];
    const unreachable = (_url: string, _token: string, body: string): HttpsAttempt => {
      posts.push(body);
      return { kind: 'error', code: 'ECONNREFUSED', message: 'refused', tlsEstablished: false };
    };
    const { transport, queryTransport } = machineClientTransports(config, {
      token: 'nwa_test',
      post: unreachable,
      postAsync: async (...args) => unreachable(...args),
    });
    expect(() => transport({ operation: 'query', method: 'list', args: [{}] })).toThrow(/no SSH fallback/);
    expect(() =>
      transport({ operation: 'invoke', method: 'create', args: [itemInput('DEV-x')], readonly: false }),
    ).toThrow(/request was not sent/);
    await expect(queryTransport({ operation: 'query', method: 'list', args: [{}] })).rejects.toThrow(/no SSH fallback/);
    expect(posts).toHaveLength(3);
    expect(() => transport({ operation: 'merge', snapshot: snapshotWorkStore(remoteFile), bindingId: 'b' })).toThrow(
      /cannot bind/,
    );

    const ambiguous = machineClientTransports(config, {
      token: 'nwa_test',
      post: () => ({ kind: 'error', code: 'ECONNRESET', message: 'reset', tlsEstablished: true }),
    });
    expect(() =>
      ambiguous.transport({ operation: 'invoke', method: 'create', args: [itemInput('DEV-x')], readonly: false }),
    ).toThrow(/may have run/);

    const working = machineClientTransports(config, {
      token: 'nwa_test',
      post: (_url, _token, body) => envelope(remoteFile, body),
    });
    working.transport({ operation: 'invoke', method: 'create', args: [itemInput('DEV-client02')], readonly: false });
    expect(working.transport({ operation: 'query', method: 'list', args: [{}] })).toMatchObject({ operation: 'query' });
  });

  it('refuses a client without a token and a client file it cannot use', () => {
    expect(() => machineClientTransports({ version: 1, https: { url } }, { token: null })).toThrow(
      new RegExp(ACCESS_TOKEN_FILE),
    );
    for (const bad of [
      { version: 1, https: { url: 'http://authority.example/work-rpc' } },
      { version: 1, https: { url }, sshTarget: 'authority' },
      { version: 2, https: { url } },
    ]) {
      writeClient(bad);
      expect(() => readWorkAuthorityClientConfig(clientFile)).toThrow(new RegExp(WORK_AUTHORITY_CLIENT_FILE));
    }
    fs.writeFileSync(clientFile, '{not json');
    expect(() => readWorkAuthorityClientConfig(clientFile)).toThrow(new RegExp(WORK_AUTHORITY_CLIENT_FILE));
    fs.rmSync(clientFile);
    expect(readWorkAuthorityClientConfig(clientFile)).toBeNull();
  });

  it('keeps a bound local store on its own route when the machine also has a client', () => {
    const root = path.join(directory, 'bound');
    const localFile = workStorePath(root);
    fs.mkdirSync(path.dirname(localFile), { recursive: true });
    new WorkStore(localFile).close();
    bindWorkStoreAuthority(localFile, authority, authorityAt(remoteFile));
    writeClient();
    const store = openWorkStore(root, {
      accessToken: null,
      machineClient: client(),
      authorityTransport: authorityAt(remoteFile),
    });
    store.create(itemInput('DEV-bound01'));
    store.close();
    expect(readWorkAuthorityConfig(localFile)).toEqual(authority);
    expect(() => openWorkStore(path.join(directory, 'other'), { accessToken: null, machineClient: client() })).toThrow(
      /no access token/,
    );
  });

  it("leaves the install's own checkout on its local store", () => {
    writeClient();
    asDeveloperCommand();
    const original = readStorageRootsConfig()!;
    const { configHash: _hash, ...declared } = original;
    const install = fs.realpathSync(fs.mkdirSync(path.join(directory, 'install'), { recursive: true })!);
    writeStorageRootsConfig({ ...declared, codeRoot: install, stateRoot: path.join(directory, 'install-state') });
    _testOnly_resetInstallPaths();
    try {
      expect(workStoreAvailable(install, client())).toBe(false);
      const store = openWorkStore(install, { accessToken: null, machineClient: client() });
      store.create(itemInput('DEV-install01'));
      store.close();
      expect(workStorePath(install)).toBe(path.join(directory, 'install-state', 'development.sqlite'));
      expect(readWorkAuthorityConfig(workStorePath(install))).toBeNull();
    } finally {
      writeStorageRootsConfig(declared);
      _testOnly_resetInstallPaths();
    }
  });

  it('refuses to start a second registry in an unconfigured checkout and keeps an existing local store', () => {
    asDeveloperCommand();
    const fresh = path.join(directory, 'unconfigured');
    fs.mkdirSync(fresh);
    expect(workStoreAvailable(fresh, client())).toBe(false);
    expect(() => openWorkStore(fresh, { accessToken: null, machineClient: client() })).toThrow(
      /has no development registry/,
    );
    expect(fs.existsSync(workStorePath(fresh))).toBe(false);

    const existing = path.join(directory, 'existing');
    fs.mkdirSync(path.join(existing, 'data'), { recursive: true });
    new WorkStore(workStorePath(existing)).close();
    const store = openWorkStore(existing, { accessToken: null });
    store.create(itemInput('DEV-local01'));
    expect(store.list().map((item) => item.id)).toEqual(['DEV-local01']);
    store.close();
  });
});
