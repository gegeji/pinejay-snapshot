import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { composeContainerExtensions, defineContainerExtension, runInputHandlers } from './container-extensions.js';
import type { MessageInRow } from '../core/db/messages-in.js';
import { _setRuntimeEventsDirResolverForTests } from '../core/structured-events.js';
import type { ContainerActiveProvider, ContainerExtensionAPI } from './container-extensions.js';
import { clearContainerToolInFlight, setContainerToolInFlight } from '../core/db/connection.js';
import type { AgentProvider } from './providers/types.js';

const first = defineContainerExtension({
  id: 'first',
  owner: null,
  setup(api) {
    api.registerTurnObserver({ name: 'first-observer', owner: 'first', onTurnStart() {} });
  },
});
const second = defineContainerExtension({
  id: 'second',
  owner: null,
  setup(api) {
    api.registerTurnObserver({ name: 'second-observer', owner: 'second', onTurnEnd() {} });
  },
});

describe('container extension composition', () => {
  it('registers observers by feature', () => {
    const runtime = composeContainerExtensions([first, second]);
    expect(runtime.observers.get('first')?.[0].name).toBe('first-observer');
    expect(runtime.observers.get('second')?.[0].name).toBe('second-observer');
  });
  it('rejects a duplicate id and keeps list order', () => {
    expect(() => composeContainerExtensions([first, first])).toThrow(/Duplicate container extension/);
    expect([...composeContainerExtensions([second, first]).observers.keys()]).toEqual(['second', 'first']);
  });
  it('records the extension and explicit causal identity', () => {
    const pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'container-extension-'));
    _setRuntimeEventsDirResolverForTests(() => pendingDir);
    try {
      let api!: ContainerExtensionAPI;
      composeContainerExtensions([
        defineContainerExtension({
          id: 'probe',
          owner: null,
          setup(value) {
            api = value;
          },
        }),
      ]);
      api.events.record(
        { turnId: 'turn-1', taskId: 'task-1' },
        {
          severity: 'error',
          summary: 'probe failure',
          detail: {
            kind: 'extension.handler-failed',
            componentId: 'wrong',
            hook: 'before_agent_start',
            failureClass: 'internal',
            error: 'broken',
            gated: false,
          },
        },
      );
      const file = fs.readdirSync(pendingDir).find((name) => name.endsWith('.json'));
      expect(file).toBeDefined();
      const row = JSON.parse(fs.readFileSync(path.join(pendingDir, file!), 'utf8'));
      expect(row.task_id).toBe('task-1');
      expect(row.causation_id).toBe('task-1');
      expect(JSON.parse(row.detail_json).componentId).toBe('probe');
    } finally {
      _setRuntimeEventsDirResolverForTests(null);
      fs.rmSync(pendingDir, { recursive: true, force: true });
    }
  });
});

describe('container input hooks', () => {
  const row = (id: string, kind: string) => ({ id, kind }) as MessageInRow;

  it('runs input handlers in extension order, each seeing what the previous kept', async () => {
    const seen: string[][] = [];
    const runtime = composeContainerExtensions([
      defineContainerExtension({
        id: 'a',
        owner: null,
        setup(api) {
          api.on('input', {
            name: 'drop-x',
            handle: (messages, { stage }) => {
              seen.push([stage, ...messages.map((m) => m.id)]);
              return messages.filter((m) => m.kind !== 'x');
            },
          });
        },
      }),
      defineContainerExtension({
        id: 'b',
        owner: null,
        setup(api) {
          api.on('input', {
            name: 'record',
            handle: async (messages, { stage }) => {
              seen.push([stage, ...messages.map((m) => m.id)]);
              return messages;
            },
          });
        },
      }),
    ]);
    const kept = await runInputHandlers(runtime.input, [row('1', 'chat'), row('2', 'x')], 'follow-up');
    expect(kept.map((m) => m.id)).toEqual(['1']);
    expect(seen).toEqual([
      ['follow-up', '1', '2'],
      ['follow-up', '1'],
    ]);
  });

  it('lets input errors reach the loop', async () => {
    const runtime = composeContainerExtensions([
      defineContainerExtension({
        id: 'a',
        owner: null,
        setup(api) {
          api.on('input', {
            name: 'broken',
            handle: () => {
              throw new Error('input broke');
            },
          });
        },
      }),
    ]);
    await expect(runInputHandlers(runtime.input, [row('1', 'chat')], 'turn')).rejects.toThrow('input broke');
  });

  it('rejects the retired before_run hook', () => {
    expect(() =>
      composeContainerExtensions([
        defineContainerExtension({
          id: 'a',
          owner: null,
          setup(api) {
            (api.on as (event: string, handler: unknown) => void)('before_run', {
              name: 'x',
              handle: () => 'proceed',
            });
          },
        }),
      ]),
    ).toThrow(/Unknown container hook: before_run/);
  });

  it('rejects duplicate and malformed hook registrations', () => {
    expect(() =>
      composeContainerExtensions([
        defineContainerExtension({
          id: 'a',
          owner: null,
          setup(api) {
            api.on('input', { name: 'x', handle: (m) => m });
            api.on('input', { name: 'x', handle: (m) => m });
          },
        }),
      ]),
    ).toThrow(/Duplicate container hook: input\/a\/x/);
    expect(() =>
      composeContainerExtensions([
        defineContainerExtension({
          id: 'a',
          owner: null,
          setup(api) {
            api.on('before_agent_start', { name: '', handle: () => undefined });
          },
        }),
      ]),
    ).toThrow(/Invalid before_agent_start handler in a/);
  });

  it('lends extensions the running provider and the tool watchdog', () => {
    let seen: ContainerExtensionAPI | undefined;
    const probe = defineContainerExtension({
      id: 'probe',
      owner: null,
      setup(api) {
        seen = api;
      },
    });
    let active: ContainerActiveProvider | null = null;
    const calls: unknown[][] = [];
    composeContainerExtensions([probe], undefined, {
      provider: () => active,
      watchdog: {
        setToolInFlight: (...args) => calls.push(['set', ...args]),
        clearToolInFlight: () => calls.push(['clear']),
      },
    });
    expect(seen!.provider()).toBeNull();
    active = { name: 'codex', provider: {} as AgentProvider };
    expect(seen!.provider()).toEqual({ name: 'codex', provider: active.provider });
    seen!.watchdog.setToolInFlight('review_fork', 120_000);
    seen!.watchdog.clearToolInFlight();
    expect(calls).toEqual([['set', 'review_fork', 120_000], ['clear']]);

    composeContainerExtensions([probe]);
    expect(seen!.provider()).toBeNull();
    expect(seen!.watchdog.setToolInFlight).toBe(setContainerToolInFlight);
    expect(seen!.watchdog.clearToolInFlight).toBe(clearContainerToolInFlight);
  });
});

describe('container category hooks registration', () => {
  it('registers commands, pipeline kinds, batch hooks and neutral observers with their owner', () => {
    const runtime = composeContainerExtensions([
      defineContainerExtension({
        id: 'a',
        owner: null,
        setup(api) {
          api.registerCommand({ name: 'resume', handle: () => undefined });
          api.on('input_kind', { name: 'pipeline', kinds: ['pipeline_response'] });
          api.on('before_agent_start', { name: 'ingest', handle: () => undefined });
          api.on('agent_before_settle', { name: 'receipt', handle: () => undefined });
          api.on('turn_end', { name: 'usage', handle: () => undefined });
        },
      }),
      defineContainerExtension({
        id: 'b',
        owner: null,
        setup(api) {
          api.on('before_result_delivery', { name: 'dedupe', handle: () => undefined });
          api.on('tool_execution_end', { name: 'collector', handle: () => undefined });
        },
      }),
    ]);
    expect(runtime.commands.get('resume')?.owner).toBe('a');
    expect([...runtime.pipelineKinds]).toEqual(['pipeline_response']);
    expect(runtime.beforeAgentStart.map((handler) => [handler.owner, handler.name])).toEqual([['a', 'ingest']]);
    expect(runtime.agentBeforeSettle.map((handler) => handler.owner)).toEqual(['a']);
    expect(runtime.beforeResultDelivery.map((handler) => handler.owner)).toEqual(['b']);
    expect(runtime.neutralObservers.map((observer) => [observer.owner, observer.type])).toEqual([
      ['a', 'turn_end'],
      ['b', 'tool_execution_end'],
    ]);
  });

  it('rejects duplicate and core command names, a slash in the name and unknown hooks', () => {
    const withCommand = (id: string, name: string) =>
      defineContainerExtension({
        id,
        owner: null,
        setup(api) {
          api.registerCommand({ name, handle: () => undefined });
        },
      });
    expect(() => composeContainerExtensions([withCommand('a', 'x'), withCommand('b', 'x')])).toThrow(
      'Duplicate container command /x: a and b',
    );
    expect(() => composeContainerExtensions([withCommand('a', 'clear')])).toThrow('belongs to the loop');
    expect(() => composeContainerExtensions([withCommand('a', '/x')])).toThrow('omit the slash');
    expect(() =>
      composeContainerExtensions([
        defineContainerExtension({
          id: 'a',
          owner: null,
          setup(api) {
            (api.on as (event: string, handler: unknown) => void)('tool_call', {
              name: 'x',
              handle: () => undefined,
            });
          },
        }),
      ]),
    ).toThrow('Unknown container hook: tool_call');
  });
});
