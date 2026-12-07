import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { closeDb } from '../../shared/db/index.js';
import { grantRole } from '../../core/permissions/db/user-roles.js';
import { createUser } from '../../core/permissions/db/users.js';
import { upsertLogicalChannel, getLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { createAgentGroup, getAgentGroup } from '../../shared/db/agent-groups.js';
import { handleWechatTextForCh } from './wechat-ch.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const OWNER = 'wechat:alice';
const NOT_OWNER = 'wechat:bob';

function seedOwner(userId = OWNER): void {
  createUser({ id: userId, kind: 'human', display_name: null, created_at: new Date().toISOString() });
  grantRole({
    user_id: userId,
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

function seedLogicalChannel(name: string, id = `lc-${name}`): void {
  const agId = `ag-${id}`;
  seedAgentGroup(agId);
  upsertLogicalChannel({
    id,
    name,
    kind: 'front',
    agent_group_id: agId,
    created_at: new Date().toISOString(),
  });
}

describe('handleWechatTextForCh', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });
  afterEach(() => closeDb());

  it('returns "not-intercepted" for non-/ch text', () => {
    seedOwner();
    const result = handleWechatTextForCh({ senderId: OWNER, platformId: 'wechat:alice', text: 'hello world' });
    expect(result).toEqual({ kind: 'not-intercepted' });
  });

  it('returns a switch confirmation after synchronously applying an owner /ch <name>', () => {
    seedOwner();
    seedLogicalChannel('work');

    const result = handleWechatTextForCh({ senderId: OWNER, platformId: 'wechat:alice', text: '/ch work' });

    expect(result).toEqual({ kind: 'intercepted', reply: '已绑定到 work' });
    expect(getLogicalChannelBinding('wechat', 'wechat:alice', null)?.logical_channel_id).toBe('lc-work');
  });

  it('returns a channel list on bare /ch', () => {
    seedOwner();
    seedLogicalChannel('work');
    seedLogicalChannel('personal');

    const result = handleWechatTextForCh({ senderId: OWNER, platformId: 'wechat:alice', text: '/ch' });

    expect(result.kind).toBe('intercepted');
    if (result.kind !== 'intercepted') throw new Error('expected intercepted result');
    expect(result.reply).toContain('work');
    expect(result.reply).toContain('personal');
  });

  it('returns not-found text for an unknown channel', () => {
    seedOwner();
    seedLogicalChannel('work');

    const result = handleWechatTextForCh({ senderId: OWNER, platformId: 'wechat:alice', text: '/ch nope' });

    expect(result.kind).toBe('intercepted');
    if (result.kind !== 'intercepted') throw new Error('expected intercepted result');
    expect(result.reply).toContain('"nope"');
    expect(result.reply).not.toContain('work');
    expect(result.reply).toContain('全部 1 个');
  });

  function reply(text: string, senderId = OWNER): string {
    const result = handleWechatTextForCh({ senderId, platformId: senderId, text });
    if (result.kind !== 'intercepted') throw new Error(`expected intercepted result, got ${result.kind}`);
    return result.reply;
  }

  function boundId(platformId = 'wechat:alice'): string | undefined {
    return getLogicalChannelBinding('wechat', platformId, null)?.logical_channel_id;
  }

  it('switches to names with spaces, Chinese, colons, parentheses and middle dots', () => {
    seedOwner();
    const names = ['web qa 3', 'QA Book: AI Empires', '每日词组', '经济学人 · 5/16', '(测试)Are you Gemini'];
    names.forEach((name, i) => seedLogicalChannel(name, `lc-free-${i}`));

    names.forEach((name, i) => {
      expect(reply(`/ch ${name}`)).toContain(`已绑定到 ${name}`);
      expect(boundId()).toBe(`lc-free-${i}`);
    });
  });

  it('accepts case, width and whitespace variants of a name', () => {
    seedOwner();
    seedLogicalChannel('web qa 3', 'lc-qa');
    seedLogicalChannel('经济学人 · 5/16', 'lc-econ');

    expect(reply('/ch  WEB  QA 3 ')).toBe('已绑定到 web qa 3');
    expect(reply('/ch 经济学人・5/16')).toBe('已绑定到 经济学人 · 5/16（之前: web qa 3）');
    expect(reply('/ch ｗｅｂ　ｑａ　３')).toBe('已绑定到 web qa 3（之前: 经济学人 · 5/16）');
    expect(boundId()).toBe('lc-qa');
  });

  it('lists numbered channels and switches by number', () => {
    seedOwner();
    seedLogicalChannel('alpha');
    seedLogicalChannel('beta');
    seedLogicalChannel('gamma');

    const list = reply('/ch');
    expect(list).toContain('1. alpha');
    expect(list).toContain('2. beta');
    expect(list).toContain('3. gamma');

    expect(reply('/ch 2')).toBe('已绑定到 beta');
    expect(boundId()).toBe('lc-beta');
    expect(reply('/ch')).toContain('* 2. beta (当前)');
    expect(reply('/ch 9')).toContain('没有序号 9');
    expect(boundId()).toBe('lc-beta');
  });

  it('prefers a channel literally named as a number over the list number', () => {
    seedOwner();
    seedLogicalChannel('1');
    seedLogicalChannel('2');
    seedLogicalChannel('alpha');

    expect(reply('/ch 1')).toBe('已绑定到 1');
    expect(reply('/ch 3')).toBe('已绑定到 alpha（之前: 1）');
    expect(reply('/ch #2')).toBe('已绑定到 2（之前: alpha）');
  });

  it('lists duplicate names as numbered candidates without switching', () => {
    seedOwner();
    seedLogicalChannel('TE-20990101', 'lc-te-a');
    seedLogicalChannel('TE-20990101', 'lc-te-b');

    const out = reply('/ch TE-20990101');
    expect(out).toContain('"TE-20990101" 匹配到 2 个');
    expect(out).toContain('1. TE-20990101');
    expect(out).toContain('2. TE-20990101');
    expect(boundId()).toBeUndefined();

    expect(reply('/ch 2')).toBe('已绑定到 TE-20990101');
    expect(boundId()).toBe('lc-te-b');
  });

  it('answers a miss with at most five close names instead of the whole list', () => {
    seedOwner();
    for (let i = 1; i <= 72; i++) seedLogicalChannel(`course ${String(i).padStart(2, '0')}`);
    seedLogicalChannel('web qa 3');

    const out = reply('/ch web qa 4');
    expect(out).toContain('73. web qa 3');
    expect(out).not.toContain('course');
    expect(out).toContain('全部 73 个');

    const many = reply('/ch course');
    expect(many.split('\n').filter((line) => /^\s+\d+\. course/.test(line))).toHaveLength(5);
    expect(boundId()).toBeUndefined();
  });

  it('reaches a channel named help by number while /ch help stays the usage text', () => {
    seedOwner();
    seedLogicalChannel('help');

    expect(reply('/ch help')).toContain('/ch <name>');
    expect(boundId()).toBeUndefined();
    expect(reply('/ch #1')).toBe('已绑定到 help');
    expect(boundId()).toBe('lc-help');
  });

  it('still rejects a non-owner who names a free-text channel', () => {
    seedLogicalChannel('web qa 3');

    expect(handleWechatTextForCh({ senderId: NOT_OWNER, platformId: NOT_OWNER, text: '/ch web qa 3' })).toEqual({
      kind: 'rejected',
    });
    expect(handleWechatTextForCh({ senderId: NOT_OWNER, platformId: NOT_OWNER, text: '/ch 1' })).toEqual({
      kind: 'rejected',
    });
    expect(boundId(NOT_OWNER)).toBeUndefined();
  });

  it('rejects a recognized /ch when the sender is no longer an owner', () => {
    seedLogicalChannel('work');

    const result = handleWechatTextForCh({ senderId: NOT_OWNER, platformId: 'wechat:bob', text: '/ch work' });

    expect(result).toEqual({ kind: 'rejected' });
    expect(getLogicalChannelBinding('wechat', 'wechat:bob', null)).toBeUndefined();
  });

  it('returns help for /ch help', () => {
    seedOwner();

    const result = handleWechatTextForCh({ senderId: OWNER, platformId: 'wechat:alice', text: '/ch help' });

    expect(result.kind).toBe('intercepted');
    if (result.kind !== 'intercepted') throw new Error('expected intercepted result');
    expect(result.reply).toMatch(/list|列出/);
    expect(result.reply).toContain('/ch <name>');
  });
});
