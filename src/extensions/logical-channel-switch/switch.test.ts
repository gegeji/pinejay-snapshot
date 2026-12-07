import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { closeDb } from '../../shared/db/index.js';
import { upsertLogicalChannel, getLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { grantRole } from '../../core/permissions/db/user-roles.js';
import { createUser } from '../../core/permissions/db/users.js';
import {
  createPendingLogicalChannelBinding,
  hasInFlightLogicalChannelBinding,
} from './pending-logical-channel-bindings.js';
import { createAgentGroup, getAgentGroup } from '../../shared/db/agent-groups.js';
import { createMessagingGroup } from '../../shared/db/index.js';
import { switchLogicalChannel, listSwitchableChannels } from './index.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const OWNER = 'wechat:alice';
const NOT_OWNER = 'wechat:bob';

function seedOwner(): void {
  createUser({ id: OWNER, kind: 'human', display_name: null, created_at: new Date().toISOString() });
  grantRole({
    user_id: OWNER,
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: new Date().toISOString(),
  });
}

function seedAgentGroup(id: string): void {
  if (getAgentGroup(id)) return;
  createAgentGroup({
    id,
    name: id,
    folder: `groups/${id}`,
    created_at: new Date().toISOString(),
  });
}

function seedLogicalChannel(name: string, agentGroupId: string, id = `lc-${name}`): string {
  seedAgentGroup(agentGroupId);
  upsertLogicalChannel({
    id,
    name,
    kind: 'front',
    agent_group_id: agentGroupId,
    created_at: new Date().toISOString(),
  });
  return id;
}

const WECHAT_DM_ENDPOINT = { channelType: 'wechat', platformId: 'wechat:alice', threadId: null };

describe('switchLogicalChannel', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });
  afterEach(() => closeDb());

  it('writes a new binding when owner switches to an existing logical channel', () => {
    seedOwner();
    seedLogicalChannel('work', 'ag-work');

    const result = switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: 'work',
      requestingUserId: OWNER,
    });

    expect(result).toEqual({ ok: true, previous: null, current: 'work', unchanged: false });
    const binding = getLogicalChannelBinding('wechat', 'wechat:alice', null);
    expect(binding?.logical_channel_id).toBe('lc-work');
  });

  it('returns previous name when overwriting an existing binding', () => {
    seedOwner();
    seedLogicalChannel('work', 'ag-work');
    seedLogicalChannel('personal', 'ag-personal');

    switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: 'work',
      requestingUserId: OWNER,
    });
    const result = switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: 'personal',
      requestingUserId: OWNER,
    });

    expect(result).toEqual({ ok: true, previous: 'work', current: 'personal', unchanged: false });
  });

  it('returns logical_channel_not_found when the name does not exist', () => {
    seedOwner();

    const result = switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: 'nope',
      requestingUserId: OWNER,
    });

    expect(result).toEqual({ ok: false, error: 'logical_channel_not_found', suggestions: [], total: 0 });
    expect(getLogicalChannelBinding('wechat', 'wechat:alice', null)).toBeUndefined();
  });

  it('returns not_owner when the caller is not a global owner', () => {
    seedLogicalChannel('work', 'ag-work');

    const result = switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: 'work',
      requestingUserId: NOT_OWNER,
    });

    expect(result).toEqual({ ok: false, error: 'not_owner' });
    expect(getLogicalChannelBinding('wechat', 'wechat:alice', null)).toBeUndefined();
  });

  it('treats SQL-looking text as a plain name that only compares against stored names', () => {
    seedOwner();
    seedLogicalChannel('work', 'ag-work');

    const result = switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: "work'; DROP TABLE users; --",
      requestingUserId: OWNER,
    });

    expect(result).toMatchObject({ ok: false, error: 'logical_channel_not_found', total: 1 });
    expect(getLogicalChannelBinding('wechat', 'wechat:alice', null)).toBeUndefined();
    expect(listSwitchableChannels(OWNER, WECHAT_DM_ENDPOINT).map((c) => c.name)).toEqual(['work']);
  });

  it('returns ok with previous == current when switching to the same channel', () => {
    seedOwner();
    seedLogicalChannel('work', 'ag-work');

    switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: 'work',
      requestingUserId: OWNER,
    });
    const result = switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: 'work',
      requestingUserId: OWNER,
    });

    expect(result).toEqual({ ok: true, previous: 'work', current: 'work', unchanged: true });
  });

  it('cleans up any pending passive-picker row for the same endpoint after a successful switch', () => {
    seedOwner();
    seedLogicalChannel('work', 'ag-work');
    createMessagingGroup({
      id: 'mg-stub',
      channel_type: 'wechat',
      platform_id: 'wechat:alice',
      name: 'stub',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: new Date().toISOString(),
    });
    createPendingLogicalChannelBinding({
      id: 'pending-1',
      channel_type: 'wechat',
      platform_id: 'wechat:alice',
      thread_id: null,
      messaging_group_id: 'mg-stub',
      original_message: '{}',
      options_json: '{}',
      approver_user_id: OWNER,
      created_at: new Date().toISOString(),
    });
    expect(hasInFlightLogicalChannelBinding('wechat', 'wechat:alice', null)).toBe(true);

    switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: 'work',
      requestingUserId: OWNER,
    });

    expect(hasInFlightLogicalChannelBinding('wechat', 'wechat:alice', null)).toBe(false);
  });

  it('does not run Telegram-topic policy on a WeChat DM (null thread_id)', () => {
    seedOwner();
    seedLogicalChannel('work', 'ag-work');

    const result = switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: 'work',
      requestingUserId: OWNER,
    });

    expect(result.ok).toBe(true);
  });

  it('rejects switching to a system-kind logical channel (not_found, matching listSwitchableChannels)', () => {
    seedOwner();
    seedAgentGroup('ag-work');
    upsertLogicalChannel({
      id: 'lc-sys',
      name: 'sys',
      kind: 'system',
      agent_group_id: 'ag-work',
      created_at: new Date().toISOString(),
    });

    const result = switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: 'sys',
      requestingUserId: OWNER,
    });

    expect(result).toEqual({ ok: false, error: 'logical_channel_not_found', suggestions: [], total: 0 });
    expect(getLogicalChannelBinding('wechat', 'wechat:alice', null)).toBeUndefined();
  });
});

describe('switchLogicalChannel with free-text names', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });
  afterEach(() => closeDb());

  function switchTo(selector: string) {
    return switchLogicalChannel({ ...WECHAT_DM_ENDPOINT, selector, requestingUserId: OWNER });
  }

  function boundId(): string | undefined {
    return getLogicalChannelBinding('wechat', 'wechat:alice', null)?.logical_channel_id;
  }

  it.each(['web qa 3', 'QA Book: AI Empires', '每日词组', '经济学人 · 5/16', '(测试)Are you Gemini'])(
    'switches to %s by its exact name',
    (name) => {
      seedOwner();
      seedLogicalChannel('work', 'ag-work');
      const id = seedLogicalChannel(name, 'ag-free', 'lc-free');

      expect(switchTo(name)).toMatchObject({ ok: true, current: name });
      expect(boundId()).toBe(id);
    },
  );

  it('switches by the number shown in the list', () => {
    seedOwner();
    seedLogicalChannel('alpha', 'ag-a');
    seedLogicalChannel('beta', 'ag-b');

    const list = listSwitchableChannels(OWNER, WECHAT_DM_ENDPOINT);
    expect(list.map((c) => [c.index, c.name])).toEqual([
      [1, 'alpha'],
      [2, 'beta'],
    ]);
    expect(switchTo('2')).toMatchObject({ ok: true, current: 'beta' });
    expect(boundId()).toBe('lc-beta');
  });

  it('refuses to guess between channels that share a name', () => {
    seedOwner();
    seedLogicalChannel('TE-20990101', 'ag-a', 'lc-te-a');
    seedLogicalChannel('TE-20990101', 'ag-b', 'lc-te-b');

    const result = switchTo('TE-20990101');

    expect(result).toMatchObject({ ok: false, error: 'ambiguous' });
    if (result.ok || result.error !== 'ambiguous') throw new Error('expected ambiguous');
    expect(result.candidates.map((c) => [c.index, c.id])).toEqual([
      [1, 'lc-te-a'],
      [2, 'lc-te-b'],
    ]);
    expect(boundId()).toBeUndefined();

    expect(switchTo('2')).toMatchObject({ ok: true, current: 'TE-20990101' });
    expect(boundId()).toBe('lc-te-b');
  });

  it('reports a number past the end of the list', () => {
    seedOwner();
    seedLogicalChannel('work', 'ag-work');

    expect(switchTo('7')).toEqual({ ok: false, error: 'index_out_of_range', index: 7, total: 1 });
    expect(boundId()).toBeUndefined();
  });

  it('distinguishes two same-named channels when reporting an unchanged switch', () => {
    seedOwner();
    seedLogicalChannel('dup', 'ag-a', 'lc-dup-a');
    seedLogicalChannel('dup', 'ag-b', 'lc-dup-b');

    expect(switchTo('#1')).toMatchObject({ ok: true, unchanged: false });
    expect(switchTo('#2')).toEqual({ ok: true, previous: 'dup', current: 'dup', unchanged: false });
    expect(switchTo('#2')).toMatchObject({ ok: true, unchanged: true });
  });

  it('keeps owner-only access for free-text names', () => {
    seedLogicalChannel('web qa 3', 'ag-qa');

    expect(switchLogicalChannel({ ...WECHAT_DM_ENDPOINT, selector: 'web qa 3', requestingUserId: NOT_OWNER })).toEqual({
      ok: false,
      error: 'not_owner',
    });
    expect(switchLogicalChannel({ ...WECHAT_DM_ENDPOINT, selector: '1', requestingUserId: NOT_OWNER })).toEqual({
      ok: false,
      error: 'not_owner',
    });
    expect(boundId()).toBeUndefined();
  });
});

describe('listSwitchableChannels', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });
  afterEach(() => closeDb());

  it('returns [] when the caller is not a global owner', () => {
    seedLogicalChannel('work', 'ag-work');

    const result = listSwitchableChannels(NOT_OWNER, WECHAT_DM_ENDPOINT);

    expect(result).toEqual([]);
  });

  it('returns all front-kind logical channels for an owner', () => {
    seedOwner();
    seedLogicalChannel('work', 'ag-work');
    seedLogicalChannel('personal', 'ag-personal');
    upsertLogicalChannel({
      id: 'lc-sys',
      name: 'sys',
      kind: 'system',
      agent_group_id: 'ag-work',
      created_at: new Date().toISOString(),
    });

    const result = listSwitchableChannels(OWNER, WECHAT_DM_ENDPOINT);

    expect(result.map((r) => r.name).sort()).toEqual(['personal', 'work']);
    expect(result.find((r) => r.name === 'work')?.isCurrent).toBe(false);
  });

  it('tags the current binding with isCurrent=true', () => {
    seedOwner();
    seedLogicalChannel('work', 'ag-work');
    seedLogicalChannel('personal', 'ag-personal');
    switchLogicalChannel({
      ...WECHAT_DM_ENDPOINT,
      selector: 'work',
      requestingUserId: OWNER,
    });

    const result = listSwitchableChannels(OWNER, WECHAT_DM_ENDPOINT);

    expect(result.find((r) => r.name === 'work')?.isCurrent).toBe(true);
    expect(result.find((r) => r.name === 'personal')?.isCurrent).toBe(false);
  });

  it('returns isCurrent=false for every row when no binding exists', () => {
    seedOwner();
    seedLogicalChannel('work', 'ag-work');

    const result = listSwitchableChannels(OWNER, WECHAT_DM_ENDPOINT);

    expect(result.every((r) => r.isCurrent === false)).toBe(true);
  });
});
