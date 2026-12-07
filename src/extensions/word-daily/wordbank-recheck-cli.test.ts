import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../shared/db/sessions.js', () => ({ getSession: () => undefined }));
vi.mock('../approvals/primitive.js', () => ({ requestApproval: vi.fn(), getApprovalHandler: () => undefined }));

import { dispatch } from '../../core/cli/dispatch.js';
import { lookup, register } from '../../core/cli/registry.js';
import type { CliCommand } from '../../shared/contracts/cli-resource.js';
import { splitNclArgv } from '../../shared/contracts/shared/ncl-frame.js';
import { wordDailyHostExtension } from './extension.js';

let dir: string;
let kb: string;

function setUp() {
  const commands = new Map<string, CliCommand>();
  const api = {
    agent: {},
    settings: { get: () => undefined, processEnv: () => ({}) },
    install: { timezone: 'UTC', storageRoots: () => ({ cacheRoot: dir }), knowledgeBasePath: () => kb },
    models: { structuredTurn: async () => ({ items: [] }) },
    messages: {},
    sessions: { query: {} },
    events: { record: () => undefined },
    registerEventKinds: () => undefined,
    contributeContainerConfig: () => undefined,
    registerService: () => undefined,
    registerSweepJob: () => undefined,
    registerBoardRoute: () => undefined,
    contributeInstructionFragment: () => undefined,
    registerContainerService: () => undefined,
    registerCliCommand: (command: CliCommand) => {
      commands.set(command.name, command);
    },
  };
  wordDailyHostExtension.setup(api as never);
  if (!lookup('wordbank-backfill-recheck')) register(commands.get('wordbank-backfill-recheck')! as never);
}

async function ncl(argv: string[], caller: 'host' | 'agent' = 'host') {
  const { positional, args } = splitNclArgv(argv);
  return dispatch(
    { id: 'req-1', command: positional.join('-'), args },
    (caller === 'host' ? { caller: 'host' } : { caller: 'agent', agentGroupId: 'qa_book_x', sessionId: 's' }) as never,
  );
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wordbank-recheck-cli-'));
  kb = path.join(dir, 'kb');
  fs.mkdirSync(path.join(kb, 'language', 'wordbank'), { recursive: true });
  fs.writeFileSync(path.join(kb, 'language', 'wordbank', 'entries.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'ids.txt'), 'e-old\n');
  fs.writeFileSync(
    path.join(dir, 'backup.jsonl'),
    `${JSON.stringify({ id: 'e-old', expression: 'invented phrase', quote: 'An invented phrase.' })}\n`,
  );
  setUp();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('ncl wordbank-backfill recheck', () => {
  it('reads --ids-file and --backup as the command line passes them', async () => {
    const response = (await ncl([
      'wordbank-backfill',
      'recheck',
      '--ids-file',
      path.join(dir, 'ids.txt'),
      '--backup',
      path.join(dir, 'backup.jsonl'),
    ])) as { ok: boolean; data?: { results: { id: string; status: string }[]; before: number | null } };
    expect(response.ok).toBe(true);
    expect(response.data!.results).toEqual([expect.objectContaining({ id: 'e-old', status: 'no-position' })]);
    expect(response.data!.before).toBeNull();
  });

  it('reads --restore without a value as on', async () => {
    const response = (await ncl([
      'wordbank-backfill',
      'recheck',
      '--ids-file',
      path.join(dir, 'ids.txt'),
      '--backup',
      path.join(dir, 'backup.jsonl'),
      '--restore',
    ])) as { ok: boolean; data?: { before: number | null; after: number | null } };
    expect(response.ok).toBe(true);
    expect(response.data).toMatchObject({ before: 0, after: 0 });
  });

  it('says what is missing when a flag is left out', async () => {
    const response = (await ncl(['wordbank-backfill', 'recheck', '--ids-file', path.join(dir, 'ids.txt')])) as {
      ok: boolean;
      error?: { message: string };
    };
    expect(response.ok).toBe(false);
    expect(JSON.stringify(response)).toContain('--backup');
  });
});
