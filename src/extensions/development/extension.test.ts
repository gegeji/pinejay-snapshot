import { afterEach, expect, it, vi } from 'vitest';
import { developmentApprovalExtension } from './extension.js';
import { ConditionReminders } from './condition-reminders.js';

const fake = vi.hoisted(() => ({
  store: { recoverExpired: vi.fn(() => []), list: vi.fn((): unknown[] => []), complete: vi.fn(), close: vi.fn() },
  file: `${process.cwd()}/package.json`,
  open: vi.fn(),
}));
vi.mock('./store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./store.js')>()),
  openWorkStore: (...args: unknown[]) => {
    fake.open(...args);
    return fake.store;
  },
  workStorePath: () => fake.file,
}));

afterEach(() => vi.clearAllMocks());

function sweepJobs(processToken?: string, runningBuildContains: (revision: string) => boolean = () => true) {
  const jobs = new Map<string, (context: { rehearsal: boolean; now?: Date }) => void | Promise<void>>();
  const api = new Proxy(
    {
      registerSweepJob: (job: {
        name: string;
        run: (context: { rehearsal: boolean; now?: Date }) => void | Promise<void>;
      }) => {
        jobs.set(job.name, job.run);
      },
      settings: {
        get: (key: string, options?: { source?: string }) =>
          options?.source === 'process' && key === 'NANOCLAW_WORK_AUTHORITY_TOKEN' ? processToken : undefined,
      },
      install: {
        credentialPath: (name: string) => `${process.cwd()}/.no-such-credential-dir/${name}`,
        runningBuildMatches: async (revisions: readonly string[]) =>
          new Map(revisions.map((revision) => [revision, runningBuildContains(revision) || null])),
      },
    } as Record<string, unknown>,
    { get: (base, key: string) => base[key] ?? vi.fn() },
  );
  (developmentApprovalExtension.setup as (api: unknown) => void)(api);
  return jobs;
}

it('runs condition reminders from the sweep and never in a rehearsal', () => {
  const sync = vi.spyOn(ConditionReminders.prototype, 'sync').mockImplementation(() => {});
  const run = sweepJobs().get('development-condition-reminders');
  expect(run).toBeDefined();
  const now = new Date('2025-01-01T00:00:00Z');
  run!({ rehearsal: true, now });
  expect(sync).not.toHaveBeenCalled();
  run!({ rehearsal: false, now });
  expect(sync).toHaveBeenCalledTimes(1);
  sync.mockRestore();
});

it('expires overdue executions from the sweep, closing the store, and never in a rehearsal', () => {
  const run = sweepJobs().get('development-execution-expiry');
  expect(run).toBeDefined();
  run!({ rehearsal: true });
  expect(fake.store.recoverExpired).not.toHaveBeenCalled();
  run!({ rehearsal: false });
  expect(fake.store.recoverExpired).toHaveBeenCalledTimes(1);
  expect(fake.store.close).toHaveBeenCalledTimes(1);
});

it('leaves expiry to the next sweep while another writer holds the store, and still reports other failures', () => {
  const run = sweepJobs().get('development-execution-expiry')!;
  fake.store.recoverExpired.mockImplementationOnce(() => {
    throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  });
  expect(() => run({ rehearsal: false })).not.toThrow();
  expect(fake.store.close).toHaveBeenCalledTimes(1);
  fake.store.recoverExpired.mockImplementationOnce(() => {
    throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
  });
  expect(() => run({ rehearsal: false })).toThrow('disk I/O error');
  expect(fake.store.close).toHaveBeenCalledTimes(2);
});

it('closes items the running build holds from the sweep, and never in a rehearsal', async () => {
  const sha = 'a'.repeat(40);
  fake.store.list.mockReturnValue([{ id: 'DEV-1', kind: 'bug', revision: sha, verificationRevision: sha }]);
  const contains = vi.fn(() => true);
  const run = sweepJobs(undefined, contains).get('development-integration');
  expect(run).toBeDefined();
  await run!({ rehearsal: true });
  expect(fake.store.complete).not.toHaveBeenCalled();
  expect(contains).not.toHaveBeenCalled();
  await run!({ rehearsal: false });
  expect(contains).toHaveBeenCalledWith(sha);
  expect(fake.store.complete).toHaveBeenCalledWith('DEV-1', sha, undefined, null, null);
  expect(fake.store.close).toHaveBeenCalledTimes(1);
});

it('reports an unreadable build record and a refused closing without changing items', async () => {
  const sha = 'a'.repeat(40);
  fake.store.list.mockReturnValue([{ id: 'DEV-1', kind: 'bug', revision: sha, verificationRevision: sha }]);
  const unreadable = sweepJobs(undefined, () => {
    throw new Error('The build record names no commit');
  }).get('development-integration')!;
  await expect(unreadable({ rehearsal: false })).rejects.toThrow('names no commit');
  expect(fake.store.complete).not.toHaveBeenCalled();
  fake.store.complete.mockImplementationOnce(() => {
    throw new Error('Completion requires independent passing verification of the integrated revision');
  });
  await expect(sweepJobs().get('development-integration')!({ rehearsal: false })).rejects.toThrow(
    'DEV-1: Completion requires',
  );
  expect(fake.store.close).toHaveBeenCalledTimes(2);
});

it('reports a refused closing once, not on every sweep', async () => {
  const sha = 'a'.repeat(40);
  fake.store.list.mockReturnValue([{ id: 'DEV-1', kind: 'bug', revision: sha, verificationRevision: sha }]);
  fake.store.complete.mockImplementation(() => {
    throw new Error('Completion requires independent passing verification of the integrated revision');
  });
  const run = sweepJobs().get('development-integration')!;
  await expect(run({ rehearsal: false })).rejects.toThrow('DEV-1: Completion requires');
  await run({ rehearsal: false });
  await run({ rehearsal: false });
  expect(fake.store.complete).toHaveBeenCalledTimes(3);
  fake.store.complete.mockReset();
});

it('opens the store with the Host token from the process environment setting, or explicitly none', () => {
  sweepJobs('host-token').get('development-execution-expiry')!({ rehearsal: false });
  expect(fake.open).toHaveBeenLastCalledWith(process.cwd(), { accessToken: 'host-token' });
  sweepJobs().get('development-execution-expiry')!({ rehearsal: false });
  expect(fake.open).toHaveBeenLastCalledWith(process.cwd(), { accessToken: null });
});
