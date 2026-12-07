import { randomUUID } from 'node:crypto';
import os from 'node:os';

import type Database from 'better-sqlite3';

import type { ItemStatus, WorkExecution } from './types.js';

const DESK_SCHEMA = `CREATE TABLE IF NOT EXISTS work_desks (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS work_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, item_id TEXT, payload TEXT NOT NULL);`;

export const DESK_PRESENT_MS = 10 * 60_000;
export const CHECK_IN_INTERVAL_MS = 5 * 60_000;
export const EVENTS_KEPT = 2000;

export const DESK_TABLES_KEY = 'desk-tables';

const MACHINE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NAME_MAX = 40;

export interface WorkDesk {
  id: string;
  name: string;
  machine: string | null;
  agent: string | null;
  order: number;
  lastSeenAt: string | null;
  createdAt: string;
  hidden?: boolean;
  mergedInto?: string;
}

export type DeskState = 'working' | 'present' | 'away';

export interface OfficeWork {
  itemId: string;
  title: string;
  agent: string;
  role: WorkExecution['role'];
  startedAt: string;
}

export interface OfficeDesk extends Omit<WorkDesk, 'mergedInto'> {
  state: DeskState;
  members: Array<{ id: string; machine: string | null; agent: string | null }>;
  seats?: string[];
  work: OfficeWork[];
}

export interface OfficeView {
  desks: OfficeDesk[];
  review: OfficeWork[];
  host: string | null;
  lastEvent: number;
}

export type WorkEventKind = 'status' | 'integrated' | 'started' | 'submitted' | 'verified' | 'sent-back' | 'desk-added';

export interface WorkEvent {
  seq: number;
  at: string;
  kind: WorkEventKind;
  itemId: string | null;
  title?: string;
  from?: ItemStatus | null;
  to?: ItemStatus;
  role?: WorkExecution['role'];
  agent?: string;
  desk?: string;
  machine?: string;
}

export interface DeskChange {
  name?: string;
  order?: number;
  hidden?: boolean;
  mergeInto?: string | null;
}

function hasTables(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_events'").get();
}

export function ensureDeskTables(db: Database.Database, backup: () => string, at: string): void {
  if (hasTables(db)) return;
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM work_items').get() as { count: number };
  const backupPath = count ? backup() : null;
  db.transaction(() => {
    db.exec(DESK_SCHEMA);
    db.prepare('INSERT OR REPLACE INTO work_metadata(key,value) VALUES (?,?)').run(
      DESK_TABLES_KEY,
      JSON.stringify({ at, backupPath }),
    );
  })();
}

function readDesks(db: Database.Database): WorkDesk[] {
  if (!hasTables(db)) return [];
  return (db.prepare('SELECT payload FROM work_desks').all() as Array<{ payload: string }>)
    .map((row) => JSON.parse(row.payload) as WorkDesk)
    .sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));
}

function writeDesk(db: Database.Database, desk: WorkDesk): void {
  db.prepare(
    'INSERT INTO work_desks(id,payload) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload',
  ).run(desk.id, JSON.stringify(desk));
}

export function appendEvent(db: Database.Database, event: Omit<WorkEvent, 'seq'>): void {
  if (!hasTables(db)) return;
  const { at, kind, itemId, ...rest } = event;
  const { lastInsertRowid } = db
    .prepare('INSERT INTO work_events(at,kind,item_id,payload) VALUES (?,?,?,?)')
    .run(at, kind, itemId, JSON.stringify(rest));
  db.prepare('DELETE FROM work_events WHERE seq <= ?').run(Number(lastInsertRowid) - EVENTS_KEPT);
}

export function readEvents(db: Database.Database, after: number, limit: number): WorkEvent[] {
  if (!hasTables(db)) return [];
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('after must be a non-negative integer');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('limit must be 1..500');
  const rows = db
    .prepare('SELECT seq, at, kind, item_id AS itemId, payload FROM work_events WHERE seq > ? ORDER BY seq LIMIT ?')
    .all(after, limit) as Array<{
    seq: number;
    at: string;
    kind: WorkEventKind;
    itemId: string | null;
    payload: string;
  }>;
  return rows.map(({ payload, ...row }) => ({ ...(JSON.parse(payload) as object), ...row }));
}

function lastEvent(db: Database.Database): number {
  if (!hasTables(db)) return 0;
  return (db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM work_events').get() as { seq: number }).seq;
}

export function localMachineName(hostname = os.hostname()): string {
  const name = hostname
    .split('.')[0]
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64);
  return name || 'unknown-host';
}

export function validMachine(machine: unknown): string {
  if (typeof machine !== 'string' || !MACHINE_RE.test(machine))
    throw new Error('machine must be a host name: letters, digits, dot, dash or underscore, at most 64 characters');
  return machine;
}

function addDesk(
  db: Database.Database,
  desks: WorkDesk[],
  fields: Pick<WorkDesk, 'name' | 'machine' | 'agent'>,
  at: string,
): WorkDesk {
  const desk: WorkDesk = {
    id: `desk-${randomUUID().slice(0, 8)}`,
    ...fields,
    order: desks.reduce((max, entry) => Math.max(max, entry.order), 0) + 1,
    lastSeenAt: at,
    createdAt: at,
  };
  writeDesk(db, desk);
  desks.push(desk);
  appendEvent(db, { at, kind: 'desk-added', itemId: null, desk: desk.id });
  return desk;
}

export function checkIn(db: Database.Database, input: { machine: string }, at: string): WorkDesk[] {
  const machine = validMachine(input?.machine);
  const desks = readDesks(db);
  const onMachine = desks.filter((desk) => desk.machine === machine);
  for (const desk of onMachine) writeDesk(db, { ...desk, lastSeenAt: at });
  if (!onMachine.length) addDesk(db, desks, { name: machine, machine, agent: null }, at);
  return readDesks(db);
}

export function deskForStart(
  db: Database.Database,
  input: { machine: string | null; agent: string },
  at: string,
): string {
  const desks = readDesks(db);
  const own =
    desks.find((desk) => desk.agent === input.agent && desk.machine === input.machine) ??
    (input.machine === null ? desks.find((desk) => desk.agent === input.agent) : undefined);
  const desk =
    own ?? (input.machine === null ? undefined : desks.find((d) => d.machine === input.machine && d.agent === null));
  if (desk) {
    writeDesk(db, { ...desk, agent: input.agent, lastSeenAt: at });
    return desk.id;
  }
  const name = input.machine ? `${input.machine} ${input.agent}` : input.agent;
  return addDesk(db, desks, { name: name.slice(0, NAME_MAX), machine: input.machine, agent: input.agent }, at).id;
}

export function updateDesk(db: Database.Database, id: string, change: DeskChange): WorkDesk {
  const desks = readDesks(db);
  const desk = desks.find((entry) => entry.id === id);
  if (!desk) throw new Error(`Unknown desk ${id}`);
  const keys = Object.keys(change ?? {});
  if (!keys.length || keys.some((key) => !['name', 'order', 'hidden', 'mergeInto'].includes(key)))
    throw new Error('A desk change names one or more of name, order, hidden, mergeInto');
  const next: WorkDesk = { ...desk };
  if (change.name !== undefined) {
    const name = typeof change.name === 'string' ? change.name.trim() : '';
    if (!name || name.length > NAME_MAX) throw new Error(`name must be 1 to ${NAME_MAX} characters`);
    next.name = name;
  }
  if (change.order !== undefined) {
    if (!Number.isInteger(change.order) || change.order < 1 || change.order > 999)
      throw new Error('order must be 1..999');
    next.order = change.order;
  }
  if (change.hidden !== undefined) {
    if (typeof change.hidden !== 'boolean') throw new Error('hidden must be true or false');
    if (change.hidden) next.hidden = true;
    else delete next.hidden;
  }
  if (change.mergeInto === null) delete next.mergedInto;
  else if (change.mergeInto !== undefined) {
    const target = desks.find((entry) => entry.id === change.mergeInto);
    if (!target || target.id === id) throw new Error('mergeInto must name another desk');
    if (target.mergedInto) throw new Error(`${target.id} is itself merged into ${target.mergedInto}`);
    if (desks.some((entry) => entry.mergedInto === id))
      throw new Error(`Other desks are merged into ${id}; merge them into ${target.id} first`);
    next.mergedInto = target.id;
  }
  writeDesk(db, next);
  return next;
}

export function listDesks(db: Database.Database): WorkDesk[] {
  return readDesks(db);
}

export function officeView(
  db: Database.Database,
  running: WorkExecution[],
  titleOf: (itemId: string) => string,
  at: number,
  host: string | null = null,
): OfficeView {
  const desks = readDesks(db);
  const byId = new Map(desks.map((desk) => [desk.id, desk]));
  const rootOf = (id: string) => byId.get(id)?.mergedInto ?? id;
  const entry = (execution: WorkExecution): OfficeWork => ({
    itemId: execution.itemId,
    title: titleOf(execution.itemId),
    agent: execution.agent,
    role: execution.role,
    startedAt: execution.startedAt,
  });
  const byStart = running
    .filter((execution) => execution.status === 'running')
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const roots = desks.filter((desk) => !desk.mergedInto);
  const seatOf = (desk: WorkDesk) => desk.machine ?? `desk:${desk.id}`;
  const groups = new Map<string, WorkDesk[]>();
  for (const root of roots) groups.set(seatOf(root), [...(groups.get(seatOf(root)) ?? []), root]);
  const seatOfDesk = new Map<string, string>();
  for (const [seat, group] of groups)
    for (const root of group) {
      seatOfDesk.set(root.id, seat);
      for (const member of desks) if (member.mergedInto === root.id) seatOfDesk.set(member.id, seat);
    }
  const seatOfMachine = new Map<string, string>();
  for (const desk of desks)
    if (desk.machine !== null && !seatOfMachine.has(desk.machine)) {
      const seat = seatOfDesk.get(desk.id);
      if (seat !== undefined) seatOfMachine.set(desk.machine, seat);
    }
  const seatOfRun = (execution: WorkExecution) =>
    (execution.desk !== undefined ? seatOfDesk.get(rootOf(execution.desk)) : undefined) ??
    (execution.machine === undefined
      ? undefined
      : groups.has(execution.machine)
        ? execution.machine
        : seatOfMachine.get(execution.machine));
  const view = [...groups].map(([seat, group]): OfficeDesk => {
    const lead = group.find((desk) => desk.agent === null) ?? group[0];
    const members = [lead, ...desks.filter((desk) => group.some((root) => desk.mergedInto === root.id))];
    const seats = [...seatOfDesk].filter(([, of]) => of === seat).map(([id]) => id);
    const seen = Math.max(
      0,
      ...desks
        .filter((desk) => seats.includes(desk.id))
        .map((desk) => (desk.lastSeenAt ? Date.parse(desk.lastSeenAt) : 0)),
    );
    const work = byStart.filter((execution) => seatOfRun(execution) === seat).map(entry);
    const { mergedInto: _merged, ...rest } = lead;
    return {
      ...rest,
      lastSeenAt: seen ? new Date(seen).toISOString() : null,
      state: work.length ? 'working' : at - seen <= DESK_PRESENT_MS ? 'present' : 'away',
      members: members.map((member) => ({ id: member.id, machine: member.machine, agent: member.agent })),
      seats,
      work,
    };
  });
  view.sort((a, b) => a.order - b.order);
  return {
    desks: view,
    review: byStart.filter((execution) => execution.role === 'verification').map(entry),
    host,
    lastEvent: lastEvent(db),
  };
}
