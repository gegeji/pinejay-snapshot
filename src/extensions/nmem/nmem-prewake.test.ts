import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  resolveNmemPolicy: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFile: mocks.execFile };
});
vi.mock('./nmem-policy.js', () => ({ resolveNmemPolicy: mocks.resolveNmemPolicy }));
vi.mock('./runtime-route.js', () => ({ resolveNmemSessionRuntime: () => 'codex' }));
vi.mock('../../shared/db/sessions.js', () => ({ getSession: (id: string) => ({ id, agent_group_id: 'qa_agent' }) }));
vi.mock('../../shared/db/agent-groups.js', () => ({ getAgentGroup: (id: string) => ({ id }) }));

import type { BeforeWakeContext } from '../../shared/contracts/host-hooks.js';
import { nmemSettings } from './host-context.js';
import { nmemWorkingMemoryHook } from './nmem-context.js';

const settings: Record<string, string> = { NMEM_BIN: '/opt/nmem/bin/nmem', NMEM_API_URL: 'http://nmem.test:14242' };
nmemSettings.set({ get: (key) => settings[key], processEnv: () => ({ PATH: '/usr/bin' }) });

function context(agentGroupId: string): BeforeWakeContext {
  return {
    agentGroupId,
    sessionId: `sess-${agentGroupId}`,
    reason: 'sweep',
    messageIds: ['due'],
    target: {
      messageId: 'due',
      kind: 'chat',
      recurrence: null,
      content: '{}',
      route: { platformId: null, channelType: null, threadId: null },
      turnText: () => '',
    },
    claimTurnId: () => null,
  };
}

beforeEach(() => {
  mocks.execFile.mockReset();
  mocks.resolveNmemPolicy.mockReturnValue({ workingMemoryEnabled: true, space: null });
  mocks.execFile.mockImplementation((_bin, _args, _opts, callback) =>
    callback(null, {
      stdout: JSON.stringify({
        agent_profile: { agent_id: 'qa_agent' },
        working_memory: { exists: true, content: '- Prefer the channel policy.' },
      }),
      stderr: '',
    }),
  );
});

describe('nMem working-memory before_wake hook', () => {
  it('returns the working-memory block for the woken turn', async () => {
    const entries = await nmemWorkingMemoryHook.handle([], context('qa_agent'));

    const [bin, args, options] = mocks.execFile.mock.calls[0]!;
    expect(bin).toBe('/opt/nmem/bin/nmem');
    expect(args).toEqual(['--json', 'context', '--source-app', 'codex']);
    expect(options.env).toMatchObject({
      PATH: '/usr/bin',
      NMEM_API_URL: 'http://nmem.test:14242',
      NMEM_AGENT_ID: 'qa_agent',
    });
    expect(entries).toHaveLength(1);
    expect(entries![0]!.label).toBe('nmem-working-memory');
    expect(entries![0]!.text).toContain('nanoclaw:nmem-context:start');
    expect(entries![0]!.text).toContain('Prefer the channel policy.');
  });

  it('adds nothing and never calls nMem when the group has working memory off', async () => {
    mocks.resolveNmemPolicy.mockReturnValue({ workingMemoryEnabled: false, space: null });
    expect(await nmemWorkingMemoryHook.handle([], context('qa_agent_off'))).toBeUndefined();
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it('adds nothing when no row is due', async () => {
    expect(await nmemWorkingMemoryHook.handle([], { ...context('qa_agent'), target: null })).toBeUndefined();
    expect(mocks.execFile).not.toHaveBeenCalled();
  });
});
