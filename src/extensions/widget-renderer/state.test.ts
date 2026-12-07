import { describe, test, expect, beforeEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import type Database from 'better-sqlite3';
import { createWidget, getWidgetState, putWidgetState, WidgetStateVersionError, softDeleteWidget } from './db.js';
import { subscribeWidgetState, publishWidgetState, subscriberCountForTests } from './state-hub.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

describe('widget semantic state persistence', () => {
  let db: Database.Database;
  let id: string;
  beforeEach(() => {
    db = new BetterSqlite3(migratedCentralDbImage());
    id = createWidget(db, { agentGroupId: 'g', html: '<div/>' }).id;
  });

  test('getWidgetState defaults to {state:null, version:0}', () => {
    expect(getWidgetState(db, id)).toEqual({ state: null, version: 0 });
  });

  test('createWidget persists initial semantic state atomically at version 1', () => {
    const created = createWidget(db, { agentGroupId: 'g', initialState: { camera: { zoom: 9 } } });
    expect(getWidgetState(db, created.id)).toEqual({ state: { camera: { zoom: 9 } }, version: 1 });
  });

  test('putWidgetState persists JSON + bumps version monotonically', () => {
    expect(putWidgetState(db, id, { xRange: 30 })).toEqual({ version: 1 });
    expect(getWidgetState(db, id)).toEqual({ state: { xRange: 30 }, version: 1 });
    expect(putWidgetState(db, id, { xRange: 5 })).toEqual({ version: 2 });
    expect(getWidgetState(db, id)).toEqual({ state: { xRange: 5 }, version: 2 });
  });

  test('putWidgetState with matching expectedVersion succeeds; stale throws WidgetStateVersionError', () => {
    putWidgetState(db, id, { a: 1 }); // version → 1
    expect(putWidgetState(db, id, { a: 2 }, 1)).toEqual({ version: 2 });
    expect(() => putWidgetState(db, id, { a: 3 }, 1)).toThrow(WidgetStateVersionError);
  });

  test('getWidgetState returns null for unknown or soft-deleted widgets', () => {
    expect(getWidgetState(db, 'widget_' + '0'.repeat(32))).toBeNull();
    putWidgetState(db, id, { a: 1 });
    softDeleteWidget(db, id);
    expect(getWidgetState(db, id)).toBeNull();
  });

  test('putWidgetState throws for unknown / deleted widget', () => {
    expect(() => putWidgetState(db, 'widget_' + '0'.repeat(32), {})).toThrow();
    softDeleteWidget(db, id);
    expect(() => putWidgetState(db, id, {})).toThrow(/deleted/);
  });
});

describe('widget state hub pub/sub', () => {
  test('subscribe receives publishes; unsubscribe stops them and drops the entry', () => {
    const got: unknown[] = [];
    const unsub = subscribeWidgetState('w1', (p) => got.push(p));
    expect(subscriberCountForTests('w1')).toBe(1);
    publishWidgetState('w1', { state: { x: 1 }, version: 1 });
    publishWidgetState('w2', { state: { x: 9 }, version: 1 }); // different id — ignored
    unsub();
    publishWidgetState('w1', { state: { x: 2 }, version: 2 }); // after unsub — ignored
    expect(got).toEqual([{ state: { x: 1 }, version: 1 }]);
    expect(subscriberCountForTests('w1')).toBe(0);
  });

  test('a throwing subscriber does not starve the others', () => {
    const got: number[] = [];
    subscribeWidgetState('w3', () => {
      throw new Error('boom');
    });
    subscribeWidgetState('w3', (p) => got.push(p.version));
    expect(() => publishWidgetState('w3', { state: null, version: 7 })).not.toThrow();
    expect(got).toEqual([7]);
  });
});
