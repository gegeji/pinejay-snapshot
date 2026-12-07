import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { closeDb, getDb } from './index.js';
import { claimDeadTargetProbe, clearDeadTarget, getDeadTarget, isDeadTarget, markDeadTarget } from './dead-targets.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
});

describe('dead-targets', () => {
  it('reports not-dead for an unmarked target', () => {
    expect(isDeadTarget('telegram', 'chat-1')).toBe(false);
    expect(getDeadTarget('telegram', 'chat-1')).toBeUndefined();
  });

  it('marks a target dead and reports it as dead', () => {
    markDeadTarget('telegram', 'chat-1', 'forbidden: bot was blocked by the user');
    expect(isDeadTarget('telegram', 'chat-1')).toBe(true);
    const row = getDeadTarget('telegram', 'chat-1');
    expect(row?.reason).toBe('forbidden: bot was blocked by the user');
    expect(row?.marked_at).toBeTruthy();
  });

  it('does not cross-contaminate distinct (channel_type, platform_id) pairs', () => {
    markDeadTarget('telegram', 'chat-1', 'forbidden');
    expect(isDeadTarget('telegram', 'chat-2')).toBe(false);
    expect(isDeadTarget('wechat', 'chat-1')).toBe(false);
  });

  it('re-marking an already-dead target updates reason/marked_at instead of throwing', () => {
    markDeadTarget('telegram', 'chat-1', 'forbidden');
    expect(() => markDeadTarget('telegram', 'chat-1', 'chat not found')).not.toThrow();
    expect(getDeadTarget('telegram', 'chat-1')?.reason).toBe('chat not found');
  });

  it('self-heals — clearDeadTarget removes the mark', () => {
    markDeadTarget('telegram', 'chat-1', 'forbidden');
    expect(isDeadTarget('telegram', 'chat-1')).toBe(true);
    clearDeadTarget('telegram', 'chat-1');
    expect(isDeadTarget('telegram', 'chat-1')).toBe(false);
  });

  it('clearing an unmarked target is a harmless no-op', () => {
    expect(() => clearDeadTarget('telegram', 'chat-does-not-exist')).not.toThrow();
  });
});

describe('claimDeadTargetProbe', () => {
  const DAY = 24 * 60 * 60 * 1000;
  function setMarkedAt(iso: string): void {
    getDb()
      .prepare(`UPDATE dead_delivery_targets SET marked_at = ? WHERE channel_type = ? AND platform_id = ?`)
      .run(iso, 'telegram', 'chat-1');
  }

  it('does not claim an unmarked target or one still in its cooldown', () => {
    expect(claimDeadTargetProbe('telegram', 'chat-1', DAY)).toBe(false);
    markDeadTarget('telegram', 'chat-1', 'forbidden');
    setMarkedAt(new Date(Date.now() - DAY + 60_000).toISOString());
    expect(claimDeadTargetProbe('telegram', 'chat-1', DAY)).toBe(false);
  });

  it('lets exactly one claim through once the cooldown has passed and keeps the reason', () => {
    markDeadTarget('telegram', 'chat-1', 'forbidden: bot was blocked by the user');
    const stale = new Date(Date.now() - DAY - 60_000).toISOString();
    setMarkedAt(stale);
    expect(claimDeadTargetProbe('telegram', 'chat-1', DAY)).toBe(true);
    expect(claimDeadTargetProbe('telegram', 'chat-1', DAY)).toBe(false);
    const row = getDeadTarget('telegram', 'chat-1');
    expect(row?.marked_at).not.toBe(stale);
    expect(row?.reason).toBe('forbidden: bot was blocked by the user');
  });

  it('never claims a probe when marked_at cannot be parsed', () => {
    markDeadTarget('telegram', 'chat-1', 'forbidden');
    setMarkedAt('not-a-date');
    expect(claimDeadTargetProbe('telegram', 'chat-1', DAY)).toBe(false);
  });
});
