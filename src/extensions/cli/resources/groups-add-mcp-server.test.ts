import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../shared/db/sessions.js', () => ({
  getSession: vi.fn(),
}));

vi.mock('../../../core/session/session-manager.js', () => ({
  writeSessionMessage: vi.fn(),
}));

vi.mock('../../../shared/db/connection.js', () => ({
  getDb: vi.fn(),
  hasTable: vi.fn().mockReturnValue(false),
}));

vi.mock('../../../shared/db/agent-groups.js', () => ({
  getAgentGroup: (id: string) => ({ id }),
  deleteAgentGroupCascade: vi.fn(),
}));
vi.mock('../../../shared/groups-host/group-config.js', () => ({
  getGroupConfig: () => ({ mcpServers: {}, packages: { apt: [], npm: [] }, additionalMounts: [], skills: 'all' }),
}));

const mockSave = vi.fn();
vi.mock('../../../shared/groups-host/group-config-save.js', () => ({
  saveGroupConfig: (...args: unknown[]) => mockSave(...args),
}));
vi.mock('../../../shared/groups-host/config-revisions.js', () => ({
  getCurrentGroupConfigRevisionId: () => null,
  getCurrentGroupConfig: () => null,
}));
function savedServers(groupId: string): Record<string, unknown> {
  const [input] = mockSave.mock.calls[0] as [{ agentGroupId: string; patch: { mcpServers: Record<string, unknown> } }];
  expect(input.agentGroupId).toBe(groupId);
  return input.patch.mcpServers;
}

import { dispatch } from '../../../core/cli/dispatch.js';
import { groupsResource } from './groups.js';
import { installCliRegistry } from '../../../core/cli/registry.js';

installCliRegistry({ resources: [groupsResource] });

beforeEach(() => {
  vi.clearAllMocks();
});

async function addMcpServer(args: Record<string, unknown>) {
  return dispatch(
    { id: '1', command: 'groups-config-add-mcp-server', args: { id: 'g1', ...args } },
    { caller: 'host' },
  );
}

describe('groups config add-mcp-server — validation hardening', () => {
  it('rejects a plain-HTTP non-loopback url', async () => {
    const resp = await addMcpServer({ name: 'srv', url: 'http://example.com/mcp' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/https/i);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('allows plain HTTP for loopback hosts', async () => {
    const resp = await addMcpServer({ name: 'srv', url: 'http://127.0.0.1:3001/mcp' });
    expect(resp.ok).toBe(true);
    expect(mockSave).toHaveBeenCalled();
  });

  it('rejects a url with embedded credentials', async () => {
    const resp = await addMcpServer({ name: 'srv', url: 'https://user:pass@example.com/mcp' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/credential/i);
  });

  it('rejects a credential-shaped query key', async () => {
    const resp = await addMcpServer({ name: 'srv', url: 'https://example.com/mcp?authToken=abc' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/credential/i);
  });

  it('allows a non-credential query key', async () => {
    const resp = await addMcpServer({ name: 'srv', url: 'https://example.com/mcp?toolsets=apm' });
    expect(resp.ok).toBe(true);
  });

  it('accepts the streamable-http type alias', async () => {
    const resp = await addMcpServer({ name: 'srv', url: 'https://example.com/mcp', type: 'streamable-http' });
    expect(resp.ok).toBe(true);
  });

  it('rejects a server name with disallowed characters', async () => {
    const resp = await addMcpServer({ name: 'bad name!', command: 'node' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/name/i);
  });

  it('rejects a stdio env key that is not a valid environment variable name', async () => {
    const resp = await addMcpServer({ name: 'srv', command: 'node', env: JSON.stringify({ 'bad-key': 'x' }) });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/environment variable/i);
  });

  it('accepts a valid stdio server', async () => {
    const resp = await addMcpServer({ name: 'srv', command: 'node', args: JSON.stringify(['x']) });
    expect(resp.ok).toBe(true);
    expect(savedServers('g1')).toEqual({
      srv: { command: 'node', args: ['x'], env: {} },
    });
  });

  it('stores optional --instructions on an http server', async () => {
    const resp = await addMcpServer({
      name: 'srv',
      url: 'https://example.com/mcp',
      instructions: 'Prefer this tool over the built-in web search.',
    });
    expect(resp.ok).toBe(true);
    expect(savedServers('g1')).toEqual({
      srv: {
        type: 'http',
        url: 'https://example.com/mcp',
        headers: {},
        instructions: 'Prefer this tool over the built-in web search.',
      },
    });
  });

  it('stores optional --instructions on a stdio server', async () => {
    const resp = await addMcpServer({ name: 'srv', command: 'node', instructions: 'Use sparingly.' });
    expect(resp.ok).toBe(true);
    expect(savedServers('g1')).toEqual({
      srv: { command: 'node', args: [], env: {}, instructions: 'Use sparingly.' },
    });
  });

  it('omits instructions entirely when not provided', async () => {
    const resp = await addMcpServer({ name: 'srv', url: 'https://example.com/mcp' });
    expect(resp.ok).toBe(true);
    const stored = savedServers('g1') as Record<string, object>;
    expect(stored.srv).not.toHaveProperty('instructions');
  });
});
