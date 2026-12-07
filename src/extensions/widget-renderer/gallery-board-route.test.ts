import { afterEach, describe, expect, it } from 'vitest';

import { closeDb, initTestDb } from '../../shared/db/connection.js';
import { createWidget, softDeleteWidget } from './db.js';
import { queryRuntimeBoardWidget, queryRuntimeBoardWidgets } from './gallery-board-route.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

describe('queryRuntimeBoardWidgets gallery projection', () => {
  afterEach(() => closeDb());

  it('returns gallery metadata incl. caption, newest first, without html', () => {
    const db = initMigratedTestDb();
    createWidget(db, { agentGroupId: 'g1', title: 'First', description: 'older one', html: '<h1>a</h1>' });
    createWidget(db, { agentGroupId: 'g2', title: 'Second', description: '一张饼图', html: '<h1>b</h1>' });

    const r = queryRuntimeBoardWidgets();
    expect(r.widgets).toHaveLength(2);
    expect(r.widgets[0].title).toBe('Second');
    expect(r.widgets[0].description).toBe('一张饼图');
    expect(r.widgets[0].createdByAgentGroup).toBe('g2');
    expect(r.widgets[0]).not.toHaveProperty('html');
  });

  it('carries the session grouping key and excludes soft-deleted rows', () => {
    const db = initMigratedTestDb();
    createWidget(db, { agentGroupId: 'g1', sessionId: 'sess-abc', title: 'Kept', description: 'd', html: '' });
    const gone = createWidget(db, { agentGroupId: 'g1', title: 'Gone', description: 'd', html: '' });
    softDeleteWidget(db, gone.id);

    const r = queryRuntimeBoardWidgets();
    expect(r.widgets.map((w) => w.title)).toEqual(['Kept']);
    expect(r.widgets[0].createdBySession).toBe('sess-abc');
  });

  it('filters by agentGroupId', () => {
    const db = initMigratedTestDb();
    createWidget(db, { agentGroupId: 'g1', title: 'A', description: 'd', html: '' });
    createWidget(db, { agentGroupId: 'g2', title: 'B', description: 'd', html: '' });

    const r = queryRuntimeBoardWidgets({ agentGroupId: 'g2' });
    expect(r.widgets.map((w) => w.title)).toEqual(['B']);
  });

  it('lists Agent-authored widgets by default and Host rows only when asked', () => {
    const db = initMigratedTestDb();
    createWidget(db, { agentGroupId: 'talk_agent', title: 'Chart', description: 'd', html: '' });
    const dossier = createWidget(db, { agentGroupId: 'talk_agent', title: 'Dossier', description: 'd', html: '' });
    db.prepare("UPDATE widgets SET origin='host:nmem-governance' WHERE id=?").run(dossier.id);

    expect(queryRuntimeBoardWidgets().widgets.map((w) => [w.title, w.origin])).toEqual([['Chart', 'agent']]);
    expect(queryRuntimeBoardWidgets({ origin: 'host' }).widgets.map((w) => [w.title, w.origin])).toEqual([
      ['Dossier', 'host:nmem-governance'],
    ]);
  });

  it('counts every channel whatever page or channel filter is asked for', () => {
    const db = initMigratedTestDb();
    for (let i = 0; i < 3; i++) createWidget(db, { agentGroupId: 'g1', title: `a${i}`, description: 'd', html: '' });
    for (let i = 0; i < 2; i++) createWidget(db, { agentGroupId: 'g2', title: `b${i}`, description: 'd', html: '' });

    const expected = { total: 5, byAgentGroup: { g1: 3, g2: 2 }, names: {} };
    const firstPage = queryRuntimeBoardWidgets({ limit: 2 });
    expect(firstPage.widgets).toHaveLength(2);
    expect(firstPage.counts).toEqual(expected);
    expect(queryRuntimeBoardWidgets({ limit: 2, cursor: firstPage.nextCursor }).counts).toEqual(expected);
    expect(queryRuntimeBoardWidgets({ agentGroupId: 'g2' }).counts).toEqual(expected);
  });

  it('degrades to an empty gallery when the widgets table is absent', () => {
    initTestDb();
    expect(queryRuntimeBoardWidgets()).toEqual({
      widgets: [],
      nextCursor: null,
      counts: { total: 0, byAgentGroup: {}, names: {} },
    });
  });
});

describe('queryRuntimeBoardWidget by id', () => {
  afterEach(() => closeDb());

  it('finds any live widget by id, not only the newest, whatever its origin', () => {
    const db = initMigratedTestDb();
    const older = createWidget(db, { agentGroupId: 'g1', title: 'Older', description: 'd', html: '<h1>a</h1>' });
    const host = createWidget(db, { agentGroupId: 'g1', title: 'Dossier', description: 'd', html: '' });
    db.prepare("UPDATE widgets SET origin='host:nmem-governance' WHERE id=?").run(host.id);
    createWidget(db, { agentGroupId: 'g2', title: 'Newest', description: 'd', html: '' });

    const lookup = queryRuntimeBoardWidget(older.id);
    expect(lookup).toMatchObject({ state: 'found', widget: { id: older.id, title: 'Older', origin: 'agent' } });
    if (lookup.state === 'found') expect(lookup.widget).not.toHaveProperty('html');
    expect(queryRuntimeBoardWidget(host.id)).toMatchObject({
      state: 'found',
      widget: { title: 'Dossier', origin: 'host:nmem-governance' },
    });
  });

  it('tells deleted ids apart from unknown ones', () => {
    const db = initMigratedTestDb();
    const gone = createWidget(db, { agentGroupId: 'g1', title: 'Gone', description: 'd', html: '' });
    softDeleteWidget(db, gone.id);

    expect(queryRuntimeBoardWidget(gone.id)).toEqual({ state: 'deleted' });
    expect(queryRuntimeBoardWidget('widget_missing')).toEqual({ state: 'not-found' });
  });

  it('reports not-found when the widgets table is absent', () => {
    initTestDb();
    expect(queryRuntimeBoardWidget('widget_any')).toEqual({ state: 'not-found' });
  });
});
