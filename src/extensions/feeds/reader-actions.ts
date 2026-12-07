import type Database from 'better-sqlite3';

import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import type { DeliveryActionDefinition, DeliveryActionSession } from '../../shared/contracts/delivery-action.js';
import { assertFeedActionCaller } from './caller.js';
import { applyFeedReadingControl } from './reading-feedback.js';

export interface FeedReaderActionDeps {
  readonly db: () => Database.Database;
  readonly latestSenderUserId: (agentGroupId: string, sessionId: string) => string;
}

const THROW_SITE = 'src/extensions/feeds/reader-actions.ts';

function invalid(action: string, message: string): never {
  throw new PermanentDeliveryError(`${action}: ${message}`, {
    reason: action === 'set_feed_preference' ? 'invalid-feed-preference' : 'invalid-feed-evaluation',
    throwSite: `${THROW_SITE}:${action}:payload`,
    errorClass: 'ValidationError',
  });
}

function readerOf(deps: FeedReaderActionDeps, session: DeliveryActionSession, action: string): string {
  assertFeedActionCaller(session, action);
  const userId = deps.latestSenderUserId(session.agent_group_id, session.id);
  if (!userId)
    throw new PermanentDeliveryError(`${action} refused: no reader is recorded in session ${session.id}`, {
      reason: 'feed-reader-unidentified',
      throwSite: `${THROW_SITE}:${action}:reader`,
      errorClass: 'AuthorizationError',
      evidence: { action },
    });
  return userId;
}

export function createFeedReaderActions(deps: FeedReaderActionDeps): DeliveryActionDefinition[] {
  return [
    {
      action: 'set_feed_preference',
      handler: async (content, session) => {
        const userId = readerOf(deps, session, 'set_feed_preference');
        const scope = content.scope;
        const choice = content.choice;
        let object = String(content.object ?? '').trim();
        if (
          !['topic', 'source'].includes(String(scope)) ||
          !['more', 'less', 'stop', 'undo'].includes(String(choice)) ||
          !object ||
          object === 'unknown'
        )
          invalid('set_feed_preference', 'a clear topic or source and a choice are required');
        const db = deps.db();
        if (scope === 'source') {
          const source = db
            .prepare('SELECT id FROM feed_sources WHERE CAST(id AS TEXT)=? OR display_name=?')
            .all(object, object) as Array<{ id: number }>;
          if (source.length !== 1)
            invalid('set_feed_preference', 'the source must identify exactly one configured source');
          object = String(source[0].id);
        }
        db.transaction(() => {
          db.prepare(
            'UPDATE feed_preferences SET revoked_at=? WHERE user_id=? AND scope=? AND object=? AND revoked_at IS NULL',
          ).run(new Date().toISOString(), userId, scope, object);
          if (choice !== 'undo')
            db.prepare('INSERT INTO feed_preferences(user_id,scope,object,choice,created_at) VALUES(?,?,?,?,?)').run(
              userId,
              scope,
              object,
              choice,
              new Date().toISOString(),
            );
        })();
      },
    },
    {
      action: 'evaluate_feed_item',
      handler: async (content, session) => {
        const userId = readerOf(deps, session, 'evaluate_feed_item');
        const db = deps.db();
        const row = db.prepare('SELECT document_json FROM feed_briefings WHERE id=?').get(content.briefing_id) as
          { document_json: string | null } | undefined;
        if (!row?.document_json) invalid('evaluate_feed_item', 'the briefing has no reliable source order');
        const doc = JSON.parse(row.document_json);
        const ordinal = Number(content.ordinal);
        if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > doc.items.length)
          invalid('evaluate_feed_item', 'invalid displayed item number');
        const reason = ['useful', 'repeated', 'inaccurate', 'uninterested', 'undo'].indexOf(String(content.reason));
        if (reason < 0) invalid('evaluate_feed_item', 'invalid evaluation reason');
        applyFeedReadingControl(
          db,
          doc,
          { view: 'detail', item: ordinal - 1, page: 0, group: 0, window: 0, pageGroup: 0 },
          userId,
          reason === 4 ? 'evaluationundo' : 'evaluated',
          (ordinal - 1) * 1000 + reason,
        );
      },
    },
  ];
}
