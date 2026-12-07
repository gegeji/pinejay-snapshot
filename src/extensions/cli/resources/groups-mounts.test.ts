import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../shared/db/sessions.js', () => ({ getSession: vi.fn() }));
vi.mock('../../../core/session/session-manager.js', () => ({ writeSessionMessage: vi.fn() }));
vi.mock('../../../shared/db/connection.js', () => ({
  getDb: vi.fn(),
  hasTable: vi.fn().mockReturnValue(false),
}));

const mockGetMounts = vi.hoisted(() => vi.fn());
const mockSetMounts = vi.hoisted(() => vi.fn());
vi.mock('../../../shared/db/agent-groups.js', () => ({
  getAgentGroup: (id: string) => (mockGetMounts(id) ? { id } : undefined),
  deleteAgentGroupCascade: vi.fn(),
}));
vi.mock('../../../shared/groups-host/group-config.js', () => ({
  getGroupConfig: (id: string) => {
    const mounts = mockGetMounts(id) as { configured: unknown[] } | null;
    return mounts
      ? { additionalMounts: mounts.configured, mcpServers: {}, packages: { apt: [], npm: [] }, skills: 'all' }
      : null;
  },
}));
vi.mock('../../../shared/groups-host/group-config-save.js', () => ({
  saveGroupConfig: (input: { patch: { additionalMounts?: unknown[] } }) =>
    mockSetMounts({ ...input, additionalMounts: input.patch.additionalMounts }),
}));

const mockValidateMount = vi.fn();
vi.mock('../../../shared/mount-security/index.js', () => ({
  validateMount: (...args: unknown[]) => mockValidateMount(...args),
}));

vi.mock('../../../shared/groups-host/config-revisions.js', () => ({
  getCurrentGroupConfigRevisionId: vi.fn().mockReturnValue('rev-1'),
  getCurrentGroupConfig: vi.fn().mockReturnValue(null),
}));

import { dispatch } from '../../../core/cli/dispatch.js';
import { groupsResource } from './groups.js';
import { installCliRegistry } from '../../../core/cli/registry.js';

installCliRegistry({ resources: [groupsResource] });

const EXISTING = { hostPath: '/kb/language', containerPath: 'kb/language', readonly: true };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetMounts.mockReturnValue({ configured: [EXISTING], legacyColumn: [EXISTING] });
  mockValidateMount.mockReturnValue({ allowed: true, reason: '' });
  mockSetMounts.mockResolvedValue({ revisionId: 'rev-2' });
});

const addMount = (args: Record<string, unknown>) =>
  dispatch({ id: '1', command: 'groups-config-add-mount', args: { id: 'course_x', ...args } }, { caller: 'host' });

const removeMount = (args: Record<string, unknown>) =>
  dispatch({ id: '1', command: 'groups-config-remove-mount', args: { id: 'course_x', ...args } }, { caller: 'host' });

describe('groups config add-mount', () => {
  it('refuses a path the allowlist rejects, and writes nothing', async () => {
    mockValidateMount.mockReturnValue({ allowed: false, reason: 'Path matches blocked pattern ".ssh"' });
    const resp = await addMount({ 'host-path': '/home/me/.ssh' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/blocked pattern/);
    expect(mockSetMounts).not.toHaveBeenCalled();
  });

  it('appends a read-only mount through the revisioned writer', async () => {
    const resp = await addMount({ 'host-path': '/kb/epub' });
    expect(resp.ok).toBe(true);
    expect(mockValidateMount).toHaveBeenCalledWith({
      hostPath: '/kb/epub',
      containerPath: 'epub',
      readonly: true,
    });
    const written = mockSetMounts.mock.calls[0][0];
    expect(written.agentGroupId).toBe('course_x');
    expect(written.expectedRevisionId).toBe('rev-1');
    expect(written.additionalMounts).toEqual([
      EXISTING,
      { hostPath: '/kb/epub', containerPath: 'epub', readonly: true },
    ]);
  });

  it('honours --container-path and --readwrite', async () => {
    await addMount({ 'host-path': '/kb/epub', 'container-path': 'kb/epub', readwrite: true });
    expect(mockSetMounts.mock.calls[0][0].additionalMounts).toEqual([
      EXISTING,
      { hostPath: '/kb/epub', containerPath: 'kb/epub', readonly: false },
    ]);
  });

  it('replaces a mount claiming the same container path rather than binding it twice', async () => {
    const resp = await addMount({ 'host-path': '/kb/language-v2', 'container-path': 'kb/language' });
    expect(resp.ok).toBe(true);
    expect(mockSetMounts.mock.calls[0][0].additionalMounts).toEqual([
      { hostPath: '/kb/language-v2', containerPath: 'kb/language', readonly: true },
    ]);
    if (resp.ok) expect((resp.data as { replaced: boolean }).replaced).toBe(true);
  });

  it('reads --readwrite false as read-only rather than inverting it', async () => {
    const resp = await addMount({ 'host-path': '/kb/epub', readwrite: 'false' });
    expect(resp.ok).toBe(true);
    expect(mockSetMounts.mock.calls[0][0].additionalMounts.at(-1).readonly).toBe(true);
  });

  it('reads an explicit --readwrite true as writable', async () => {
    await addMount({ 'host-path': '/kb/epub', readwrite: 'true' });
    expect(mockSetMounts.mock.calls[0][0].additionalMounts.at(-1).readonly).toBe(false);
  });

  it('refuses an unrecognised --readwrite spelling instead of guessing', async () => {
    const resp = await addMount({ 'host-path': '/kb/epub', readwrite: 'maybe' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/--readwrite accepts true or false/);
    expect(mockSetMounts).not.toHaveBeenCalled();
  });

  it('places a new parent ahead of the children already nested under it', async () => {
    const child = { hostPath: '/kb/language/wordbank', containerPath: 'kb/language/wordbank', readonly: false };
    mockGetMounts.mockReturnValue({ configured: [child], legacyColumn: [child] });
    await addMount({ 'host-path': '/kb/language', 'container-path': 'kb/language' });
    expect(mockSetMounts.mock.calls[0][0].additionalMounts).toEqual([
      { hostPath: '/kb/language', containerPath: 'kb/language', readonly: true },
      child,
    ]);
  });

  it('requires --host-path', async () => {
    const resp = await addMount({});
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/--host-path/);
  });

  it('reports a group that does not exist', async () => {
    mockGetMounts.mockReturnValue(null);
    const resp = await addMount({ 'host-path': '/kb/epub' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/Agent group not found/);
  });
});

describe('groups config remove-mount', () => {
  it('removes by container path through the revisioned writer', async () => {
    const resp = await removeMount({ 'container-path': 'kb/language' });
    expect(resp.ok).toBe(true);
    expect(mockSetMounts.mock.calls[0][0].additionalMounts).toEqual([]);
  });

  it('removes by host path', async () => {
    const resp = await removeMount({ 'host-path': '/kb/language' });
    expect(resp.ok).toBe(true);
    expect(mockSetMounts.mock.calls[0][0].additionalMounts).toEqual([]);
  });

  it('refuses a mount that is not there instead of writing an unchanged list', async () => {
    const resp = await removeMount({ 'container-path': 'kb/epub' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/No mount matching/);
    expect(mockSetMounts).not.toHaveBeenCalled();
  });

  it('refuses two selectors at once rather than silently honouring one', async () => {
    const resp = await removeMount({ 'container-path': 'kb/language', 'host-path': '/kb/language' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/only one of/);
    expect(mockSetMounts).not.toHaveBeenCalled();
  });

  it('requires a selector', async () => {
    const resp = await removeMount({});
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/--container-path or --host-path/);
  });
});
