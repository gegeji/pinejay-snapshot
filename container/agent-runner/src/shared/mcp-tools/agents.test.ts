import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, initTestSessionDb } from '../../core/db/connection.js';
import { getUndeliveredMessages } from '../../core/db/messages-out.js';
import { createAgent } from './agents.js';
import { resultText } from './test-helpers.js';

describe('create_agent', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  it('rejects a missing name and writes nothing', async () => {
    const result = await createAgent.handler({});
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Invalid arguments for create_agent: name');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('writes a create_agent system action carrying the requestId and name', async () => {
    const result = await createAgent.handler({ name: 'Researcher' });
    expect(result.isError).toBeFalsy();
    expect(resultText(result)).toContain('Creating agent "Researcher"');

    const [written] = getUndeliveredMessages();
    expect(written.kind).toBe('system');
    const content = JSON.parse(written.content);
    expect(content.action).toBe('create_agent');
    expect(content.name).toBe('Researcher');
    expect(content.requestId).toBe(written.id);
    expect(content.instructions).toBeNull();
  });

  it('carries the instructions string through when provided', async () => {
    await createAgent.handler({ name: 'Researcher', instructions: 'You track an ongoing inquiry.' });
    const [written] = getUndeliveredMessages();
    expect(JSON.parse(written.content).instructions).toBe('You track an ongoing inquiry.');
  });
});
