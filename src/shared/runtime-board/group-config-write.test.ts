import { describe, expect, it, vi } from 'vitest';

import {
  computeGroupConfigConfirm,
  groupConfigAuditSummary,
  resolveMcpSecrets,
  validateGroupConfigInput,
  type NormalizedGroupConfigWrite,
} from './group-config-write.js';
import { MCP_REDACTED, redactMcpServers } from '../../core/runtime-board/group-config-read.js';
import type { GroupConfigView } from '../../core/runtime-board/group-config-read.js';

function baseView(over: Partial<GroupConfigView['container']> = {}): GroupConfigView {
  return {
    agentGroupId: 'g1',
    name: 'Group One',
    folder: 'group_one',
    hasConfigRow: true,
    updatedAt: '2026-07-02T00:00:00.000Z',
    container: {
      runtimeRoutes: null,
      effort: null,
      imageTag: null,
      assistantName: null,
      maxMessagesPerPrompt: null,
      cliScope: 'group',
      skills: 'all',
      mcpTools: null,
      mcpServers: {},
      packagesApt: [],
      packagesNpm: [],
      additionalMounts: [],
      ...over,
    },
    flags: {
      skillUsageRetentionDays: 90,
      agentlyMailEnabled: false,
    },
    archivedAt: null,
    revision: { id: null, number: null, savedAt: null, savedBy: null },
  };
}

const allowAll = vi.fn(() => ({
  allowed: true,
  reason: 'ok',
  realHostPath: '/real',
  resolvedContainerPath: 'x',
  effectiveReadonly: true,
}));

describe('validateGroupConfigInput — rejects illegal structure (not defaulted away)', () => {
  it('rejects a non-object payload', () => {
    expect(validateGroupConfigInput(null).ok).toBe(false);
    expect(validateGroupConfigInput('x').ok).toBe(false);
  });

  it('rejects an out-of-domain effort / cliScope / authMode', () => {
    expect(validateGroupConfigInput({ effort: 'turbo' }).ok).toBe(false);
    expect(validateGroupConfigInput({ cliScope: 'root' }).ok).toBe(false);
    expect(validateGroupConfigInput({ authMode: 'sso' }).ok).toBe(false);
  });

  it('rejects a non-positive maxMessagesPerPrompt and wrong scalar types', () => {
    expect(validateGroupConfigInput({ maxMessagesPerPrompt: 0 }).ok).toBe(false);
    expect(validateGroupConfigInput({ maxMessagesPerPrompt: 2.5 }).ok).toBe(false);
    expect(validateGroupConfigInput({ provider: 'codex' }).ok).toBe(false);
  });

  it('rejects a malformed mcpServers entry (neither stdio command nor http url)', () => {
    expect(validateGroupConfigInput({ mcpServers: { bad: { foo: 1 } } }).ok).toBe(false);
    expect(validateGroupConfigInput({ mcpServers: { http: { type: 'http' } } }).ok).toBe(false);
    const ok = validateGroupConfigInput({ mcpServers: { m: { command: 'node', args: ['x'] } } });
    expect(ok.ok).toBe(true);
  });

  describe('mcpServers — scheme/credential/charset hardening', () => {
    it('rejects a plain-HTTP non-loopback url', () => {
      const res = validateGroupConfigInput({ mcpServers: { m: { type: 'http', url: 'http://example.com/mcp' } } });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/https/i);
    });

    it('allows plain HTTP for loopback hosts', () => {
      for (const host of ['localhost', '127.0.0.1', '[::1]']) {
        const res = validateGroupConfigInput({
          mcpServers: { m: { type: 'http', url: `http://${host}:3001/mcp` } },
        });
        expect(res.ok).toBe(true);
      }
    });

    it('rejects embedded url credentials', () => {
      const res = validateGroupConfigInput({
        mcpServers: { m: { type: 'http', url: 'https://user:pass@example.com/mcp' } },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/credential/i);
    });

    it('rejects a credential-shaped query key (camelCase-normalized)', () => {
      const res = validateGroupConfigInput({
        mcpServers: { m: { type: 'http', url: 'https://example.com/mcp?authToken=abc' } },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/credential/i);
    });

    it('allows a non-secret query key', () => {
      const res = validateGroupConfigInput({
        mcpServers: { m: { type: 'http', url: 'https://example.com/mcp?toolsets=apm' } },
      });
      expect(res.ok).toBe(true);
    });

    it('accepts the streamable-http type alias', () => {
      const res = validateGroupConfigInput({
        mcpServers: { m: { type: 'streamable-http', url: 'https://example.com/mcp' } },
      });
      expect(res.ok).toBe(true);
    });

    it('rejects a server name with disallowed characters', () => {
      const res = validateGroupConfigInput({ mcpServers: { 'bad name!': { command: 'node' } } });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/name/i);
    });

    it('rejects a stdio env key that is not a valid environment variable name', () => {
      const res = validateGroupConfigInput({
        mcpServers: { m: { command: 'node', env: { 'bad-key': 'x' } } },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/environment variable/i);
    });
  });

  it('rejects a skills value that is neither "all" nor a string[]', () => {
    expect(validateGroupConfigInput({ skills: 'some' }).ok).toBe(false);
    expect(validateGroupConfigInput({ skills: [1, 2] }).ok).toBe(false);
    expect(validateGroupConfigInput({ skills: ['a', ''] }).ok).toBe(false);
    expect(validateGroupConfigInput({ skills: 'all' }).ok).toBe(true);
  });

  it('keeps absent, empty, and invalid built-in MCP tool selections distinct', () => {
    expect(validateGroupConfigInput({}).ok).toBe(true);
    expect(validateGroupConfigInput({ mcpTools: [] })).toMatchObject({ ok: true, value: { json: { mcp_tools: [] } } });
    expect(validateGroupConfigInput({ mcpTools: null })).toMatchObject({
      ok: true,
      value: { json: { mcp_tools: null } },
    });
    expect(validateGroupConfigInput({ mcpTools: ['send_message', 'send_message'] }).ok).toBe(false);
    expect(validateGroupConfigInput({ mcpTools: [''] }).ok).toBe(false);
    expect(validateGroupConfigInput({ mcpTools: 'all' }).ok).toBe(false);
  });

  it('normalizes a valid partial write to DB-shaped keys, present-only', () => {
    const res = validateGroupConfigInput({ effort: 'high', cliScope: 'global', skills: ['x'] });
    expect(res.ok).toBe(true);
    const value = (res as { ok: true; value: NormalizedGroupConfigWrite }).value;
    expect(value.scalars).toEqual({ effort: 'high', cli_scope: 'global' });
    expect(value.json.skills).toEqual(['x']);
    expect(value.json.mcp_servers).toBeUndefined();
    expect(Object.keys(value.flags)).toHaveLength(0);
  });

  it('refuses provider and agentProvider: a route channel sets the runtime', () => {
    expect(validateGroupConfigInput({ provider: 'claude' })).toMatchObject({ ok: false, field: 'provider' });
    expect(validateGroupConfigInput({ agentProvider: 'codex' })).toMatchObject({ ok: false, field: 'agentProvider' });
  });

  it('maps agent_groups flags to 0/1 and validates the retention days', () => {
    const res = validateGroupConfigInput({ agentlyMailEnabled: true, skillUsageRetentionDays: 14 });
    expect(res.ok).toBe(true);
    const value = (res as { ok: true; value: NormalizedGroupConfigWrite }).value;
    expect(value.flags).toEqual({ agently_mail_enabled: 1, skill_usage_retention_days: 14 });
    expect(validateGroupConfigInput({ skillUsageRetentionDays: -1 }).ok).toBe(false);
    expect(validateGroupConfigInput({ skillUsageRetentionDays: 1.5 }).ok).toBe(false);
    expect(validateGroupConfigInput({ agentlyMailEnabled: 'yes' }).ok).toBe(false);
  });

  it('ignores switches of removed features that an old page may still send', () => {
    const retired = validateGroupConfigInput({
      skillManageEnabled: false,
      reviewWriteApprovalEnabled: true,
      curatorEnabled: false,
      curatorCron: '',
      curatorDropAgeDays: -1,
      reviewForkEnabled: 0,
    });
    expect(retired.ok && retired.value.flags).toEqual({});
  });

  it('rejects a blank name and caps length at 200 to match the wizard (2026-07-03 low fix)', () => {
    expect(validateGroupConfigInput({ name: '   ' }).ok).toBe(false);
    expect(validateGroupConfigInput({ name: 'a'.repeat(201) }).ok).toBe(false);
    expect(validateGroupConfigInput({ name: 'a'.repeat(200) }).ok).toBe(true);
  });

  it('runs additionalMounts through the allowlist and rejects a bypass attempt', () => {
    const denied = vi.fn(() => ({ allowed: false, reason: 'Path is not under any allowed root' }));
    const res = validateGroupConfigInput(
      { additionalMounts: [{ hostPath: '/etc', containerPath: 'etc' }] },
      { mountValidator: denied as never },
    );
    expect(res.ok).toBe(false);
    expect((res as { ok: false; error: string }).error).toContain('mount rejected');
    expect(denied).toHaveBeenCalledWith(expect.objectContaining({ hostPath: '/etc' }));
  });

  it('accepts allowlisted mounts and derives containerPath from basename when omitted', () => {
    const res = validateGroupConfigInput(
      { additionalMounts: [{ hostPath: '/home/me/repo', readonly: false }] },
      { mountValidator: allowAll as never },
    );
    expect(res.ok).toBe(true);
    const value = (res as { ok: true; value: NormalizedGroupConfigWrite }).value;
    expect(value.json.additional_mounts).toEqual([
      { hostPath: '/home/me/repo', containerPath: 'repo', readonly: false },
    ]);
  });
});

describe('computeGroupConfigConfirm detects sensitive-field changes', () => {
  it('requires confirm when a route changes channel', () => {
    const codex = { defaultRoute: 'primary', routes: { primary: { channel: 'codex-oauth' as const, model: 'm' } } };
    const current = baseView({ runtimeRoutes: codex });
    const value = validateGroupConfigInput({
      runtimeRoutes: { defaultRoute: 'primary', routes: { primary: { channel: 'claude-oauth', model: 'm' } } },
    }) as { ok: true; value: NormalizedGroupConfigWrite };
    const confirm = computeGroupConfigConfirm(current, value.value);
    expect(confirm.requiresConfirm).toBe(true);
    expect(confirm.changes).toContainEqual({
      kind: 'route-channel',
      target: 'primary',
      before: 'codex-oauth',
      after: 'claude-oauth',
    });
  });

  it('does NOT require confirm when the routes are resubmitted unchanged', () => {
    const codex = { defaultRoute: 'primary', routes: { primary: { channel: 'codex-oauth' as const, model: 'm' } } };
    const current = baseView({ runtimeRoutes: codex });
    const value = validateGroupConfigInput({ runtimeRoutes: codex, effort: 'high' }) as {
      ok: true;
      value: NormalizedGroupConfigWrite;
    };
    expect(computeGroupConfigConfirm(current, value.value).requiresConfirm).toBe(false);
  });

  it('requires confirm and names the widened directory when a mount is added', () => {
    const current = baseView({ additionalMounts: [] });
    const value = validateGroupConfigInput(
      { additionalMounts: [{ hostPath: '/home/me/repo', containerPath: 'repo', readonly: false }] },
      { mountValidator: allowAll as never },
    ) as { ok: true; value: NormalizedGroupConfigWrite };
    const confirm = computeGroupConfigConfirm(current, value.value);
    expect(confirm.requiresConfirm).toBe(true);
    expect(confirm.summary).toContain('扩大容器可见目录');
    expect(confirm.summary).toContain('/home/me/repo');
  });

  it('does not require confirm for a non-sensitive edit (effort / flags)', () => {
    const current = baseView();
    const value = validateGroupConfigInput({ effort: 'high', agentlyMailEnabled: true }) as {
      ok: true;
      value: NormalizedGroupConfigWrite;
    };
    expect(computeGroupConfigConfirm(current, value.value).requiresConfirm).toBe(false);
  });
});

describe('groupConfigAuditSummary records changed fields for the audit row', () => {
  it('lists only the fields that actually changed', () => {
    const current = baseView({ effort: null });
    const value = validateGroupConfigInput({ effort: 'high', agentlyMailEnabled: true }) as {
      ok: true;
      value: NormalizedGroupConfigWrite;
    };
    const summary = groupConfigAuditSummary(current, value.value);
    expect(summary).toContain('effort');
    expect(summary).toContain('agently_mail_enabled');
    expect(summary).not.toContain('runtimeRoutes');
  });
});

const ROUTES = {
  defaultRoute: 'primary',
  routes: {
    primary: { channel: 'codex-oauth' as const, model: 'gpt-5.6-terra' },
    claude: { channel: 'claude-oauth' as const, model: 'claude-sonnet-4-6' },
  },
};

function valid(raw: unknown): NormalizedGroupConfigWrite {
  const res = validateGroupConfigInput(raw, { mountValidator: allowAll as never });
  if (!res.ok) throw new Error(res.error);
  return res.value;
}

describe('model and authentication are route fields (DEV-00000004)', () => {
  it('refuses model and authMode with the field that caused it', () => {
    expect(validateGroupConfigInput({ model: 'opus' })).toMatchObject({ ok: false, field: 'model' });
    expect(validateGroupConfigInput({ authMode: 'oauth' })).toMatchObject({ ok: false, field: 'authMode' });
    expect(validateGroupConfigInput({ authMode: null })).toMatchObject({ ok: false, field: 'authMode' });
  });
});

describe('validation errors point at the field', () => {
  it('names nested route, mount and MCP paths', () => {
    expect(
      validateGroupConfigInput({
        runtimeRoutes: { defaultRoute: 'primary', routes: { primary: { channel: 'codex-oauth' } } },
      }),
    ).toMatchObject({ ok: false, field: 'runtimeRoutes.routes.primary.model' });
    expect(
      validateGroupConfigInput({ runtimeRoutes: { defaultRoute: 'missing', routes: ROUTES.routes } }),
    ).toMatchObject({ ok: false, field: 'runtimeRoutes.defaultRoute' });
    expect(
      validateGroupConfigInput(
        { additionalMounts: [{ hostPath: '/ok' }, { hostPath: '/home/me/.ssh' }] },
        {
          mountValidator: ((m: { hostPath: string }) => ({
            allowed: m.hostPath === '/ok',
            reason: 'not allowlisted',
          })) as never,
        },
      ),
    ).toMatchObject({ ok: false, field: 'additionalMounts.1.hostPath' });
    expect(validateGroupConfigInput({ mcpServers: { tavily: { type: 'http', url: 'ftp://x' } } })).toMatchObject({
      ok: false,
      field: 'mcpServers.tavily.url',
    });
  });
});

describe('confirm covers runtime route switches', () => {
  it('lists channel, outlet, added, removed and default-route changes, and skips a model-only edit', () => {
    const current = baseView({ runtimeRoutes: ROUTES });
    const modelOnly = valid({
      runtimeRoutes: {
        ...ROUTES,
        routes: { ...ROUTES.routes, primary: { ...ROUTES.routes.primary, model: 'gpt-5.6-sol' } },
      },
    });
    expect(computeGroupConfigConfirm(current, modelOnly)).toMatchObject({ requiresConfirm: false, changes: [] });

    const switched = valid({
      runtimeRoutes: {
        defaultRoute: 'claude',
        routes: {
          claude: { channel: 'claude-api-key', model: 'claude-sonnet-4-6', outlet: 'anthropic' },
          spare: { channel: 'codex-oauth', model: 'm' },
        },
      },
    });
    const confirm = computeGroupConfigConfirm(current, switched);
    expect(confirm.requiresConfirm).toBe(true);
    expect(confirm.changes.map((c) => `${c.kind}:${c.target}`).sort()).toEqual([
      'default-route:claude',
      'route-added:spare',
      'route-channel:claude',
      'route-outlet:claude',
      'route-removed:primary',
    ]);
  });

  it('names MCP servers without their bodies', () => {
    const current = baseView({ mcpServers: { nmem: { command: 'nmem' } } });
    const confirm = computeGroupConfigConfirm(
      current,
      valid({ mcpServers: { tavily: { type: 'http', url: 'https://mcp.example.com/' } } }),
    );
    expect(confirm.changes).toEqual([
      { kind: 'mcp-removed', target: 'nmem' },
      { kind: 'mcp-added', target: 'tavily' },
    ]);
  });
});

describe('MCP credentials never round-trip in clear', () => {
  const stored = {
    nmem: { command: 'nmem', env: { NMEM_URL: '${NMEM_URL}', NMEM_TOKEN: 'secret-token' } },
    tavily: { type: 'http', url: 'https://mcp.example.com/', headers: { Authorization: 'Bearer ${TAVILY_KEY}' } },
  };

  it('redacts every value that is not exactly one reference', () => {
    expect(redactMcpServers(stored)).toEqual({
      nmem: { command: 'nmem', env: { NMEM_URL: '${NMEM_URL}', NMEM_TOKEN: MCP_REDACTED } },
      tavily: { ...stored.tavily, headers: { Authorization: MCP_REDACTED } },
    });
    expect(redactMcpServers({ x: { command: 'x', env: { K: 'abc-secret${X}' } } })).toEqual({
      x: { command: 'x', env: { K: MCP_REDACTED } },
    });
  });

  it('restores redacted values from the stored config', () => {
    const value = valid({ mcpServers: redactMcpServers(stored) });
    expect(resolveMcpSecrets(value, stored)).toEqual({ ok: true });
    expect(value.json.mcp_servers).toEqual(stored);
  });

  it('refuses a new literal and a redacted value with nothing stored', () => {
    const literal = valid({ mcpServers: { nmem: { command: 'nmem', env: { NMEM_TOKEN: 'other' } } } });
    expect(resolveMcpSecrets(literal, stored)).toMatchObject({ ok: false, field: 'mcpServers.nmem.env.NMEM_TOKEN' });
    const orphan = valid({ mcpServers: { fresh: { command: 'x', env: { KEY: MCP_REDACTED } } } });
    expect(resolveMcpSecrets(orphan, stored)).toMatchObject({ ok: false, field: 'mcpServers.fresh.env.KEY' });
  });

  it('refuses a new value that mixes plain text with a reference', () => {
    const mixed = valid({ mcpServers: { nmem: { command: 'nmem', env: { NMEM_TOKEN: 'abc-secret${X}' } } } });
    expect(resolveMcpSecrets(mixed, stored)).toMatchObject({ ok: false, field: 'mcpServers.nmem.env.NMEM_TOKEN' });
  });
});
