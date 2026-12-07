import { describe, expect, it, vi } from 'vitest';

import type { SuggestedJobDb, SuggestedJobStore } from '../../../shared/contracts/host-capabilities.js';
import { defineHostExtension } from '../../../shared/contracts/host-extension.js';
import { createHostCapabilities } from '../../../shared/extension-host/host-capabilities.js';
import { composeHostExtensions } from '../compose.js';

function store(overrides: Partial<SuggestedJobStore> = {}): SuggestedJobStore {
  return {
    propose: () => ({ outcome: 'proposed', id: 's1' }),
    get: () => undefined,
    accept: () => true,
    dismiss: () => 1,
    ...overrides,
  };
}

function extension(id: string, provided?: SuggestedJobStore) {
  return defineHostExtension({ id, setup: (api) => (provided ? api.provideSuggestedJobs(provided) : undefined) });
}

const compose = (events: unknown[], ...extensions: ReturnType<typeof extension>[]) =>
  composeHostExtensions(extensions, { recordEvent: (event) => (events.push(event), 'event') });

const db = {} as SuggestedJobDb;

describe('provideSuggestedJobs', () => {
  it('has no store when no enabled extension provides one', () => {
    expect(compose([], extension('a')).suggestedJobStore).toBeNull();
  });

  it('exposes the store of the one extension that provides it', () => {
    const propose = vi.fn(() => ({ outcome: 'proposed' as const, id: 'sug-1' }));
    const runtime = compose([], extension('scheduling', store({ propose })));
    const input = {
      id: 'sug-1',
      blueprintId: null,
      prompt: 'p',
      recurrence: '0 8 * * *',
      dedupKey: 'k',
      platformId: null,
      channelType: null,
      threadId: null,
    };
    expect(runtime.suggestedJobStore!.propose(db, input)).toEqual({ outcome: 'proposed', id: 'sug-1' });
    expect(propose).toHaveBeenCalledWith(db, input);
  });

  it('is absent when the providing extension is disabled', () => {
    const runtime = composeHostExtensions([extension('scheduling', store())], {
      disabled: ['scheduling'],
      recordEvent: () => 'event',
    });
    expect(runtime.suggestedJobStore).toBeNull();
  });

  it('refuses two providers', () => {
    expect(() => compose([], extension('a', store()), extension('b', store()))).toThrow(
      /Suggested jobs are provided by both a and b/,
    );
  });

  it('refuses a store with an operation missing', () => {
    const incomplete = { ...store(), dismiss: undefined } as unknown as SuggestedJobStore;
    expect(() => compose([], extension('a', incomplete))).toThrow(/dismiss is missing/);
  });

  it('records a failing operation and rethrows it to the caller', () => {
    const events: Array<{ detail: { kind: string; componentId?: string; hook?: string } }> = [];
    const runtime = compose(
      events as unknown[],
      extension(
        'scheduling',
        store({
          dismiss: () => {
            throw new Error('db locked');
          },
        }),
      ),
    );
    expect(() => runtime.suggestedJobStore!.dismiss(db, 'sug-1')).toThrow('db locked');
    expect(events[0].detail).toMatchObject({
      kind: 'extension.handler-failed',
      componentId: 'scheduling',
      hook: 'suggested-jobs/dismiss',
    });
  });
});

describe('capabilities that need what only an extension or the container runner supplies', () => {
  it('refuses the suggested-job capabilities when no extension provided the store', () => {
    const capabilities = createHostCapabilities();
    expect(() => capabilities.sessions.dismissSuggestedJob('g', 's', 'sug')).toThrow(
      'Host capability suggested jobs is not configured',
    );
    expect(() => capabilities.sessions.query.suggestedJob('g', 's', 'sug')).toThrow(/suggested jobs is not configured/);
  });

  it('refuses the container capabilities until the Host installs them', async () => {
    const capabilities = createHostCapabilities();
    expect(() => capabilities.containers.restartGroup('g', 'why')).toThrow(
      'Host capability containers is not configured',
    );
    expect(() => capabilities.containers.restartSession('g', 's', 'why')).toThrow(/containers is not configured/);
    expect(() => capabilities.containers.buildGroupImage('g')).toThrow(/containers is not configured/);
  });

  it('passes container requests to the installed runner unchanged', async () => {
    const containers = {
      buildGroupImage: vi.fn(async () => undefined),
      restartGroup: vi.fn(() => 2),
      restartSession: vi.fn(),
    };
    const capabilities = createHostCapabilities({ containers });
    await capabilities.containers.buildGroupImage('g');
    expect(capabilities.containers.restartGroup('g', 'why', 'wake')).toBe(2);
    capabilities.containers.restartSession('g', 's', 'why');
    expect(containers.buildGroupImage).toHaveBeenCalledWith('g');
    expect(containers.restartGroup).toHaveBeenCalledWith('g', 'why', 'wake');
    expect(containers.restartSession).toHaveBeenCalledWith('g', 's', 'why', undefined);
  });
});
