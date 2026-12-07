import type Database from 'better-sqlite3';

import type { ContainerServiceIdentity } from '../../shared/contracts/host-service.js';
import type { Backfill } from './backfill.js';
import { conversationScopeFor, locateSession, readConversation, type ConversationTurn } from './conversations.js';
import { wikiDb } from './db.js';
import type { ChronicleReplay } from './chronicle-replay.js';
import type { External, SnapshotTurn } from './external.js';
import type { HostTextCopyLookup } from './inbound-provenance.js';
import { WikiInputError, type WriteBasis } from './store.js';

export const HANDOFF_SETTING = 'NANOCLAW_WIKI_CHRONICLE_HANDOFF';
export type HandoffMode = 'off' | 'review' | 'on';
export type HandoffStatus = 'held' | 'released' | 'written' | 'dropped' | 'revoked';
export type HandoffOrigin = 'backfill' | 'external' | 'chat';

export const MAX_HANDOFF_TURNS = 20;
const MAX_NOTE = 200;

export function parseHandoffMode(value: string | undefined): HandoffMode {
  const v = value?.trim().toLowerCase();
  return v === 'review' || v === 'on' ? v : 'off';
}

export function handoffModeFrom(settings: { get(key: string): string | undefined }): () => HandoffMode {
  return () => parseHandoffMode(settings.get(HANDOFF_SETTING));
}

export interface HandoffRow {
  source_key: string;
  text: string;
  said_at: string;
  origin: HandoffOrigin;
  origin_ref: string;
  locator: string;
  note: string;
  status: HandoffStatus;
  source_verified: number;
  fragment_id: number | null;
  created_by: string;
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
  written_at: string | null;
  revoked_at: string | null;
  retracted_at: string | null;
  error: string | null;
}

interface PreparedTurn {
  readonly sourceKey: string;
  readonly text: string;
  readonly saidAt: string;
  readonly verified: boolean;
  readonly locator: Record<string, unknown>;
}

export interface NoteLifeTurnsDeps {
  readonly db: Database.Database;
  readonly mode: HandoffMode;
  readonly isOwner: (userId: string) => boolean;
  readonly hostTextCopy: HostTextCopyLookup;
  readonly backfill?: Pick<Backfill, 'segmentOf'>;
  readonly external?: Pick<External, 'snapshotTurns'>;
  readonly chronicle?: Pick<ChronicleReplay, 'material'>;
  readonly now: Date;
}

function noteArg(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > MAX_NOTE) {
    throw new WikiInputError(
      'invalid',
      `note is one sentence of up to ${MAX_NOTE} characters saying what these turns tell about the user's life`,
    );
  }
  return value.trim();
}

interface PinejayRef {
  readonly sessionId: string;
  readonly epoch: number;
  readonly seq: number;
}

function pinejayRefs(raw: unknown): PinejayRef[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_HANDOFF_TURNS) {
    throw new WikiInputError(
      'invalid',
      `turns is a list of 1 to ${MAX_HANDOFF_TURNS} user turns { sessionId, epoch, seq }, seq being the inbound sequence number`,
    );
  }
  return raw.map((item, index) => {
    const ref = item as { sessionId?: unknown; epoch?: unknown; seq?: unknown; dir?: unknown } | null;
    if (ref && ref.dir !== undefined && ref.dir !== 'in') {
      throw new WikiInputError('invalid', `turns[${index}]: only the user's own turns go to Chronicle, never a reply`);
    }
    if (
      !ref ||
      typeof ref.sessionId !== 'string' ||
      !ref.sessionId ||
      typeof ref.epoch !== 'number' ||
      !Number.isInteger(ref.epoch) ||
      ref.epoch < 0 ||
      typeof ref.seq !== 'number' ||
      !Number.isInteger(ref.seq) ||
      ref.seq < 0
    ) {
      throw new WikiInputError('invalid', `turns[${index}] is { sessionId, epoch, seq }`);
    }
    return { sessionId: ref.sessionId, epoch: ref.epoch, seq: ref.seq };
  });
}

function lodyPositions(raw: unknown): number[] {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > MAX_HANDOFF_TURNS ||
    !raw.every((value) => typeof value === 'number' && Number.isInteger(value) && value >= 0)
  ) {
    throw new WikiInputError(
      'invalid',
      `positions is a list of 1 to ${MAX_HANDOFF_TURNS} turn positions of the snapshot`,
    );
  }
  return [...new Set(raw as number[])];
}

type Material =
  | { kind: 'segment'; origin: 'backfill'; ref: string; sessionId: string; epoch: number }
  | { kind: 'snapshot'; origin: 'external'; ref: string; turns: () => SnapshotTurn[] }
  | {
      kind: 'chat';
      origin: 'chat';
      ref: string;
      callerSessionId: string;
      basisMessageId: string;
      before: number;
      scopeOf: string;
    };

function materialOf(identity: ContainerServiceIdentity, basis: WriteBasis, deps: NoteLifeTurnsDeps): Material {
  if (basis.kind === 'suggestion' || (basis.kind === 'backfill' && basis.supplement)) {
    throw new WikiInputError(
      'basis-rejected',
      'A comment, find-source or supplement task does not read the discussion for its own sake; it hands in no turns',
    );
  }
  if (basis.kind === 'backfill') {
    if (!deps.backfill) throw new WikiInputError('basis-rejected', 'There is no backfill on this install');
    const segment = deps.backfill.segmentOf(basis);
    return {
      kind: 'segment',
      origin: 'backfill',
      ref: segment.segmentKey,
      sessionId: segment.sessionId,
      epoch: segment.epoch,
    };
  }
  if (basis.kind === 'external') {
    const external = deps.external;
    if (!external) throw new WikiInputError('basis-rejected', 'There is no external ingest on this install');
    return {
      kind: 'snapshot',
      origin: 'external',
      ref: basis.ingestId ?? '',
      turns: () => external.snapshotTurns(basis),
    };
  }
  if (basis.kind === 'chronicle') {
    if (!deps.chronicle) throw new WikiInputError('basis-rejected', 'There are no chronicle runs on this install');
    const material = deps.chronicle.material(basis);
    if (material.kind === 'snapshot') {
      return { kind: 'snapshot', origin: 'external', ref: material.ingestId, turns: () => material.turns };
    }
    return {
      kind: 'segment',
      origin: 'backfill',
      ref: material.segmentKey,
      sessionId: material.sessionId,
      epoch: material.epoch,
    };
  }
  return {
    kind: 'chat',
    origin: 'chat',
    ref: `${basis.sessionId}:${basis.messageId}`,
    callerSessionId: identity.sessionId,
    basisMessageId: basis.messageId,
    before: Date.parse(basis.at),
    scopeOf: identity.agentGroupId,
  };
}

function pinejayTurns(
  refs: readonly PinejayRef[],
  material: Extract<Material, { kind: 'segment' | 'chat' }>,
  deps: NoteLifeTurnsDeps,
): PreparedTurn[] {
  const conversations = new Map<string, { agentGroupId: string; turns: ConversationTurn[] } | null>();
  const scope = material.kind === 'chat' ? conversationScopeFor(material.scopeOf) : null;
  const prepared: PreparedTurn[] = [];
  for (const ref of refs) {
    if (material.kind === 'segment' && (ref.sessionId !== material.sessionId || ref.epoch !== material.epoch)) {
      throw new WikiInputError(
        'basis-rejected',
        `This task hands in turns of its own discussion only: session ${material.sessionId}, epoch ${material.epoch}`,
      );
    }
    if (!conversations.has(ref.sessionId)) {
      const location = locateSession(ref.sessionId, scope ?? (() => true));
      const turns = location ? readConversation(location) : null;
      conversations.set(ref.sessionId, location && turns ? { agentGroupId: location.agentGroupId, turns } : null);
    }
    const conversation = conversations.get(ref.sessionId);
    if (!conversation) {
      throw new WikiInputError('basis-rejected', `No conversation ${ref.sessionId} that this task may read`);
    }
    const turn = conversation.turns.find((candidate) => candidate.dir === 'in' && candidate.seq === ref.seq);
    if (!turn || turn.epoch !== ref.epoch) {
      throw new WikiInputError(
        'source-not-found',
        `No user turn with inbound seq ${ref.seq} in epoch ${ref.epoch} of ${ref.sessionId}`,
      );
    }
    if (material.kind === 'chat') {
      const basisTurn =
        ref.sessionId === material.callerSessionId
          ? conversation.turns.find(
              (candidate) => candidate.dir === 'in' && candidate.messageId === material.basisMessageId,
            )
          : undefined;
      const later = basisTurn ? turn.seq > basisTurn.seq : Date.parse(turn.timestamp) > material.before;
      if (later) {
        throw new WikiInputError(
          'basis-rejected',
          'Only turns up to the user message this write rests on can be handed in, never later ones',
        );
      }
    }
    const copy = deps.hostTextCopy(
      { agentGroupId: conversation.agentGroupId, sessionId: ref.sessionId },
      turn.messageId,
    );
    let text: string;
    let sender: string | null;
    let saidAt: string;
    if (copy) {
      sender = copy.senderUserId;
      const attached = copy.attachments.map((item) => `[${item.type ?? 'file'}: ${item.name ?? 'unnamed'}]`).join('\n');
      text = [copy.text.trim(), attached].filter(Boolean).join('\n');
      saidAt = new Date(Date.parse(copy.receivedAt)).toISOString();
      if (!text) {
        throw new WikiInputError('invalid', `Turn ${ref.seq} of ${ref.sessionId} has no text the Host kept`);
      }
    } else {
      sender = turn.senderUserId;
      text = turn.text;
      saidAt = turn.timestamp;
    }
    if (!sender || !deps.isOwner(sender)) {
      throw new WikiInputError('invalid', `Turn ${ref.seq} of ${ref.sessionId} was not written by the user`);
    }
    prepared.push({
      sourceKey: `wiki:${ref.sessionId}:${ref.epoch}:${ref.seq}`,
      text,
      saidAt,
      verified: copy !== null,
      locator: {
        agentGroupId: conversation.agentGroupId,
        sessionId: ref.sessionId,
        epoch: ref.epoch,
        seq: ref.seq,
        messageId: turn.messageId,
        ...(copy ? { hostCopy: copy.idemKey } : {}),
      },
    });
  }
  return prepared;
}

function lodyTurns(
  positions: readonly number[],
  material: Extract<Material, { kind: 'snapshot' }>,
  deps: NoteLifeTurnsDeps,
): PreparedTurn[] {
  const turns = material.turns();
  return positions.map((position) => {
    const turn = turns.find((candidate) => candidate.position === position);
    if (!turn) throw new WikiInputError('source-not-found', `The snapshot has no turn at position ${position}`);
    if (turn.isRequest) {
      throw new WikiInputError(
        'request-turn',
        `The turn at position ${position} is the user's request to record this discussion; it does not go to Chronicle`,
      );
    }
    if (turn.role !== 'user') {
      throw new WikiInputError(
        'invalid',
        `The turn at position ${position} was written by ${turn.author}, not the user; only the user's own turns go to Chronicle`,
      );
    }
    return {
      sourceKey: `lody:${turn.snapshotId}:${turn.position}`,
      text: turn.text,
      saidAt: turn.at,
      verified: true,
      locator: {
        snapshotId: turn.snapshotId,
        position: turn.position,
        ingestId: material.ref,
        lodySessionId: turn.lodySessionId,
        turnId: turn.turnId,
      },
    };
  });
}

export function noteLifeTurns(
  identity: ContainerServiceIdentity,
  basis: WriteBasis,
  body: Record<string, unknown>,
  deps: NoteLifeTurnsDeps,
): { accepted: number } {
  const note = noteArg(body.note);
  const material = materialOf(identity, basis, deps);
  let prepared: PreparedTurn[];
  if (material.kind === 'snapshot') {
    if (body.turns !== undefined) {
      throw new WikiInputError('invalid', 'In a task from a Lody conversation, name turns by positions, not turns');
    }
    prepared = lodyTurns(lodyPositions(body.positions), material, deps);
  } else {
    if (body.positions !== undefined) {
      throw new WikiInputError(
        'invalid',
        'positions are only for a task from a Lody conversation; name turns by turns',
      );
    }
    prepared = pinejayTurns(pinejayRefs(body.turns), material, deps);
  }
  if (deps.mode === 'off') return { accepted: prepared.length };
  const at = deps.now.toISOString();
  const insert = deps.db.prepare(
    `INSERT OR IGNORE INTO chronicle_handoffs
       (source_key, text, said_at, origin, origin_ref, locator, note, status, source_verified, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const sameLodyTurn = deps.db.prepare(
    `SELECT 1 FROM chronicle_handoffs
     WHERE origin = 'external' AND status NOT IN ('dropped', 'revoked')
       AND json_extract(locator, '$.lodySessionId') = ? AND json_extract(locator, '$.turnId') = ?`,
  );
  deps.db.transaction(() => {
    for (const turn of prepared) {
      if (material.kind === 'snapshot' && sameLodyTurn.get(turn.locator.lodySessionId, turn.locator.turnId)) continue;
      insert.run(
        turn.sourceKey,
        turn.text,
        turn.saidAt,
        material.origin,
        material.ref,
        JSON.stringify(turn.locator),
        note,
        deps.mode === 'on' && turn.verified ? 'released' : 'held',
        turn.verified ? 1 : 0,
        identity.agentGroupId,
        at,
      );
    }
  })();
  return { accepted: prepared.length };
}

export interface HandoffView {
  readonly sourceKey: string;
  readonly status: HandoffStatus;
  readonly origin: HandoffOrigin;
  readonly originRef: string;
  readonly saidAt: string;
  readonly text: string;
  readonly sourceVerified: boolean;
  readonly textSource: 'host-copy' | 'lody-snapshot' | 'session-database-unverified';
  readonly note: string;
  readonly fragmentId: number | null;
  readonly createdAt: string;
  readonly decidedBy: string | null;
  readonly error: string | null;
}

function view(row: HandoffRow): HandoffView {
  return {
    sourceKey: row.source_key,
    status: row.status,
    origin: row.origin,
    originRef: row.origin_ref,
    saidAt: row.said_at,
    text: row.text,
    sourceVerified: row.source_verified === 1,
    textSource:
      row.source_verified !== 1
        ? 'session-database-unverified'
        : row.origin === 'external'
          ? 'lody-snapshot'
          : 'host-copy',
    note: row.note,
    fragmentId: row.fragment_id,
    createdAt: row.created_at,
    decidedBy: row.decided_by,
    error: row.error,
  };
}

const STATUSES: readonly HandoffStatus[] = ['held', 'released', 'written', 'dropped', 'revoked'];

export function listHandoffs(
  db: Database.Database,
  options: { status?: string; limit: number },
): { counts: Record<string, number>; unverifiedHeld: number; rows: HandoffView[] } {
  if (options.status !== undefined && !STATUSES.includes(options.status as HandoffStatus)) {
    throw new Error(`--status is one of ${STATUSES.join(', ')}`);
  }
  const counts = Object.fromEntries(
    (
      db.prepare('SELECT status, COUNT(*) AS n FROM chronicle_handoffs GROUP BY status').all() as {
        status: string;
        n: number;
      }[]
    ).map((row) => [row.status, row.n]),
  );
  const unverifiedHeld = (
    db.prepare(`SELECT COUNT(*) AS n FROM chronicle_handoffs WHERE status = 'held' AND source_verified = 0`).get() as {
      n: number;
    }
  ).n;
  const limit = Math.min(Math.max(Number.isInteger(options.limit) ? options.limit : 20, 1), 200);
  const rows = (
    options.status
      ? db
          .prepare('SELECT * FROM chronicle_handoffs WHERE status = ? ORDER BY created_at, source_key LIMIT ?')
          .all(options.status, limit)
      : db.prepare('SELECT * FROM chronicle_handoffs ORDER BY created_at DESC, source_key LIMIT ?').all(limit)
  ) as HandoffRow[];
  return { counts, unverifiedHeld, rows: rows.map(view) };
}

function keysArg(keys: readonly string[]): string[] {
  const list = [...new Set(keys.map((key) => key.trim()).filter(Boolean))];
  if (list.length === 0) throw new Error('Name the hand-offs with --key <source key> (repeat or comma-separate)');
  return list;
}

export function releaseHandoffs(
  db: Database.Database,
  input: { keys?: readonly string[]; all?: boolean; actor: string },
  now: Date,
): { released: string[] } {
  const at = now.toISOString();
  return db.transaction(() => {
    const keys = input.all
      ? (
          db.prepare(`SELECT source_key FROM chronicle_handoffs WHERE status = 'held'`).all() as {
            source_key: string;
          }[]
        ).map((row) => row.source_key)
      : keysArg(input.keys ?? []);
    for (const key of keys) {
      const row = db.prepare('SELECT status FROM chronicle_handoffs WHERE source_key = ?').get(key) as
        { status: HandoffStatus } | undefined;
      if (!row) throw new Error(`No hand-off ${key}`);
      if (row.status !== 'held') throw new Error(`Hand-off ${key} is ${row.status}; only a held one can be released`);
      db.prepare(
        `UPDATE chronicle_handoffs SET status = 'released', decided_by = ?, decided_at = ? WHERE source_key = ?`,
      ).run(input.actor, at, key);
    }
    return { released: keys };
  })();
}

export function dropHandoffs(
  db: Database.Database,
  input: { keys: readonly string[]; actor: string },
  now: Date,
): { dropped: string[] } {
  const at = now.toISOString();
  const keys = keysArg(input.keys);
  return db.transaction(() => {
    for (const key of keys) {
      const row = db.prepare('SELECT status FROM chronicle_handoffs WHERE source_key = ?').get(key) as
        { status: HandoffStatus } | undefined;
      if (!row) throw new Error(`No hand-off ${key}`);
      if (row.status !== 'held' && row.status !== 'released') {
        throw new Error(`Hand-off ${key} is ${row.status}; only a held or released one can be dropped`);
      }
      db.prepare(
        `UPDATE chronicle_handoffs SET status = 'dropped', decided_by = ?, decided_at = ? WHERE source_key = ?`,
      ).run(input.actor, at, key);
    }
    return { dropped: keys };
  })();
}

export function revokeIngestHandoffs(db: Database.Database, ingestId: string, now: Date): number {
  return db
    .prepare(
      `UPDATE chronicle_handoffs SET status = 'revoked', revoked_at = ?
       WHERE origin = 'external' AND origin_ref = ? AND status IN ('held', 'released', 'written')`,
    )
    .run(now.toISOString(), ingestId).changes;
}

export interface HandoffForChronicle {
  readonly sourceKey: string;
  readonly text: string;
  readonly saidAt: string;
}

export interface RetractionForChronicle {
  readonly sourceKey: string;
  readonly fragmentId: number;
}

export interface WikiChronicleHandoffs {
  mode(): HandoffMode;
  released(limit: number): HandoffForChronicle[];
  markWritten(sourceKey: string, fragmentId: number, now: Date): void;
  markFailed(sourceKey: string, error: string): void;
  pendingRetractions(limit: number): RetractionForChronicle[];
  markRetracted(sourceKey: string, now: Date): void;
}

export function wikiChronicleHandoffs(db: () => Database.Database, mode: () => HandoffMode): WikiChronicleHandoffs {
  return {
    mode,
    released(limit) {
      return (
        db()
          .prepare(
            `SELECT source_key, text, said_at FROM chronicle_handoffs
             WHERE status = 'released' AND (source_verified = 1 OR decided_by IS NOT NULL)
             ORDER BY said_at, source_key LIMIT ?`,
          )
          .all(limit) as { source_key: string; text: string; said_at: string }[]
      ).map((row) => ({ sourceKey: row.source_key, text: row.text, saidAt: row.said_at }));
    },
    markWritten(sourceKey, fragmentId, now) {
      db()
        .prepare(
          `UPDATE chronicle_handoffs
           SET fragment_id = ?, written_at = ?, error = NULL,
               status = CASE WHEN status = 'released' THEN 'written' ELSE status END
           WHERE source_key = ?`,
        )
        .run(fragmentId, now.toISOString(), sourceKey);
    },
    markFailed(sourceKey, error) {
      db().prepare('UPDATE chronicle_handoffs SET error = ? WHERE source_key = ?').run(error.slice(0, 500), sourceKey);
    },
    pendingRetractions(limit) {
      return (
        db()
          .prepare(
            `SELECT source_key, fragment_id FROM chronicle_handoffs
             WHERE status IN ('revoked', 'dropped') AND fragment_id IS NOT NULL AND retracted_at IS NULL
             ORDER BY revoked_at, source_key LIMIT ?`,
          )
          .all(limit) as { source_key: string; fragment_id: number }[]
      ).map((row) => ({ sourceKey: row.source_key, fragmentId: row.fragment_id }));
    },
    markRetracted(sourceKey, now) {
      db()
        .prepare('UPDATE chronicle_handoffs SET retracted_at = ?, error = NULL WHERE source_key = ?')
        .run(now.toISOString(), sourceKey);
    },
  };
}

export function wikiHandoffsForChronicle(settings: { get(key: string): string | undefined }): WikiChronicleHandoffs {
  return wikiChronicleHandoffs(wikiDb, handoffModeFrom(settings));
}
