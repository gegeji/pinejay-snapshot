import { describe, expect, it, vi } from 'vitest';

import type { ResponseDisposition, ResponseHandlerContribution } from '../../../shared/contracts/response-handler.js';
import { builtInHostRegistrations } from '../built-in-registrations.js';

import { composeResponseHandlerChain, createResponseDispatcher } from './response-handlers.js';

vi.mock('../../../shared/log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const unclaimed = async () => 'unclaimed' as const;

function contribution(componentId: string, names: string[]): ResponseHandlerContribution {
  return { componentId, handlers: names.map((name) => ({ name, handle: unclaimed })) };
}

const payload = {
  questionId: 'q-1',
  value: 'approve',
  userId: null,
  channelType: 'test',
  platformId: 'platform',
  threadId: null,
};

describe('composeResponseHandlerChain', () => {
  it('composes the built-in handlers in registration order', () => {
    const chain = composeResponseHandlerChain(builtInHostRegistrations.responseHandlers);
    expect(chain.map((entry) => `${entry.componentId}/${entry.name}`)).toEqual(
      builtInHostRegistrations.responseHandlers.flatMap((entry) =>
        entry.handlers.map((handler) => `${entry.componentId}/${handler.name}`),
      ),
    );
    expect(chain.some((entry) => entry.componentId === 'module:logical-channel-switch')).toBe(true);
  });

  it('keeps registration order: components in order, handlers in component order', () => {
    const chain = composeResponseHandlerChain([contribution('b', ['two', 'three']), contribution('a', ['one'])]);
    expect(chain.map((entry) => `${entry.componentId}/${entry.name}`)).toEqual(['b/two', 'b/three', 'a/one']);
  });

  it('returns a frozen chain, so nothing can append to it after composition', () => {
    const chain = composeResponseHandlerChain([contribution('a', ['one'])]);
    expect(Object.isFrozen(chain)).toBe(true);
    expect(() => (chain as unknown as unknown[]).push({})).toThrow();
  });

  it('composes twice without publishing global state', () => {
    const first = composeResponseHandlerChain(builtInHostRegistrations.responseHandlers);
    const second = composeResponseHandlerChain(builtInHostRegistrations.responseHandlers);
    expect(second).toHaveLength(first.length);
  });

  it('rejects a duplicate component', () => {
    expect(() => composeResponseHandlerChain([contribution('a', ['one']), contribution('a', ['two'])])).toThrow(
      /Duplicate response handler component: a/,
    );
  });

  it('rejects a duplicate handler name inside one component', () => {
    expect(() => composeResponseHandlerChain([contribution('a', ['one', 'one'])])).toThrow(
      /Duplicate response handler: a\/one/,
    );
  });

  it('rejects an unnamed handler', () => {
    expect(() => composeResponseHandlerChain([contribution('a', [''])])).toThrow(/Response handler in a has no name/);
  });

  it('rejects a non-callable handler', () => {
    const broken = { componentId: 'a', handlers: [{ name: 'one', handle: undefined as never }] };
    expect(() => composeResponseHandlerChain([broken])).toThrow(/a\/one is not callable/);
  });
});

describe('createResponseDispatcher', () => {
  function handler(name: string, disposition: ResponseDisposition, calls: string[]) {
    return {
      name,
      handle: async () => {
        calls.push(name);
        return disposition;
      },
    };
  }

  it('hands the answer to the first handler that claims it and asks no later one', async () => {
    const calls: string[] = [];
    const dispatch = createResponseDispatcher(
      composeResponseHandlerChain([
        {
          componentId: 'a',
          handlers: [handler('skip', 'unclaimed', calls), handler('claim', 'acknowledge', calls)],
        },
        { componentId: 'b', handlers: [handler('later', 'acknowledge', calls)] },
      ]),
    );
    await expect(dispatch(payload)).resolves.toBe('acknowledge');
    expect(calls).toEqual(['skip', 'claim']);
  });

  it('throws when no handler claims the answer', async () => {
    const dispatch = createResponseDispatcher(composeResponseHandlerChain([contribution('a', ['one'])]));
    await expect(dispatch(payload)).rejects.toThrow(/No response handler claimed question q-1/);
  });

  it('rethrows a handler failure instead of asking the next handler', async () => {
    const calls: string[] = [];
    const dispatch = createResponseDispatcher(
      composeResponseHandlerChain([
        {
          componentId: 'a',
          handlers: [
            {
              name: 'boom',
              handle: async () => {
                throw new Error('boom');
              },
            },
            handler('after', 'acknowledge', calls),
          ],
        },
      ]),
    );
    await expect(dispatch(payload)).rejects.toThrow('boom');
    expect(calls).toEqual([]);
  });
});
