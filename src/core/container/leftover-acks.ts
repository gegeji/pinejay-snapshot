import fs from 'node:fs';

import type Database from 'better-sqlite3';

import { openInboundDb, openOutboundDb, outboundDbPath } from '../session/session-manager.js';
import type { Session } from '../../shared/types.js';

export type LeftoverAckCounter = (inDb: Database.Database, outDb: Database.Database, session: Session) => void;

let counter: LeftoverAckCounter | null = null;

export function installLeftoverAckCounter(next: LeftoverAckCounter | null): void {
  counter = next;
}

export function countLeftoverAcksBeforeSpawn(session: Session): void {
  if (!counter) return;
  if (!fs.existsSync(outboundDbPath(session.agent_group_id, session.id))) return;
  const outDb = openOutboundDb(session.agent_group_id, session.id);
  try {
    const inDb = openInboundDb(session.agent_group_id, session.id);
    try {
      counter(inDb, outDb, session);
    } finally {
      inDb.close();
    }
  } finally {
    outDb.close();
  }
}
