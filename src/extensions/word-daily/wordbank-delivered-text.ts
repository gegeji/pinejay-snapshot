import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

import { sessionDir } from '../../core/session/session-manager.js';
import { getCachedMessage } from '../../shared/db/message-cache.js';
import { getSession } from '../../shared/db/sessions.js';
import { endpointServesSession } from '../wiki/inbound-provenance.js';

export type DeliveredTextLookup = (
  location: { agentGroupId: string; sessionId: string },
  messageOutId: string,
) => string | null;

interface ReceiptRow {
  platform_message_id: string | null;
  channel_type: string | null;
  platform_id: string | null;
  thread_id: string | null;
}

export const hostDeliveredText: DeliveredTextLookup = (location, messageOutId) => {
  const file = path.join(sessionDir(location.agentGroupId, location.sessionId), 'inbound.db');
  if (!fs.existsSync(file)) return null;
  let receipt: ReceiptRow | undefined;
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    receipt = db
      .prepare(
        `SELECT platform_message_id, channel_type, platform_id, thread_id FROM delivered
         WHERE message_out_id = ? AND status = 'delivered'`,
      )
      .get(messageOutId) as ReceiptRow | undefined;
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch {
    return null;
  } finally {
    db?.close();
  }
  if (!receipt?.platform_message_id || !receipt.channel_type || !receipt.platform_id) return null;
  const session = getSession(location.sessionId);
  if (!session) return null;
  const endpoint = {
    channel_type: receipt.channel_type,
    platform_id: receipt.platform_id,
    thread_id: receipt.thread_id,
  };
  if (!endpointServesSession(session, endpoint)) return null;
  const cached = getCachedMessage({ ...endpoint, platform_message_id: receipt.platform_message_id });
  return cached?.direction === 'outbound' && cached.text?.trim() ? cached.text : null;
};
