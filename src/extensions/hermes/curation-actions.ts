import type Database from 'better-sqlite3';

import { getDb } from '../../shared/db/connection.js';
import { alreadyApplied, markApplied } from '../../shared/db/applied-operations.js';
import type { DeliveryActionContext, DeliveryActionSession } from '../../shared/contracts/delivery-action.js';
import { getFeedDb } from '../feeds/db.js';
import { log } from '../../shared/log.js';
import { writeSystemChat } from '../../shared/host-ops/system-chat.js';
import { hermesHost } from './host-context.js';
import {
  appendToManualSubsectionInLock,
  manualSubsectionForScope,
  removeLineFromSectionAtInLock,
  withCurationLock,
} from '../feedback/curation-rules-io.js';

export const N_PROMOTE_THRESHOLD = 3;

export type RejectionNotifier = (session: DeliveryActionSession, payload: { action: string; reason: string }) => void;

export interface PromotePayload {
  rule_id: string;
  edited_text?: string | null;
}

export interface BaseHandlerArgs {
  centralDb: Database.Database;
  operation_id: string;
  curationRulesPath: string;
  now?: () => string;
}

export interface PromoteArgs extends BaseHandlerArgs {
  payload: PromotePayload;
  feedDb: Database.Database;
  session?: DeliveryActionSession | null;
  notify?: RejectionNotifier;
}

function resolveNow(args: BaseHandlerArgs): () => string {
  return args.now ?? (() => new Date().toISOString());
}

function stripFbPrefix(id: string): string {
  return id.replace(/^fb-/, '');
}

function parseAutoLine(line: string): { ruleText: string; scope: string | null } {
  const ruleText = line
    .replace(/<!--.*?-->/g, '')
    .replace(/^\s*-\s*/, '')
    .trimEnd();
  const m = line.match(/scope=([A-Za-z]+)/);
  return { ruleText, scope: m ? m[1] : null };
}

export async function handlePromoteAutoRuleToManual(args: PromoteArgs): Promise<void> {
  const now = resolveNow(args);
  if (alreadyApplied(args.centralDb, args.operation_id)) return;

  if (typeof args.payload.rule_id !== 'string' || args.payload.rule_id.length === 0) {
    throw new Error('promote_auto_rule_to_manual: rule_id is required');
  }
  const ruleId = args.payload.rule_id;
  const fbShort = stripFbPrefix(ruleId);

  await withCurationLock(args.curationRulesPath, async (): Promise<void> => {
    const cutoffIso = new Date(Date.parse(now()) - 30 * 24 * 60 * 60 * 1000).toISOString();
    const effectiveHits = (args.feedDb
      .prepare(
        `SELECT COUNT(*) AS n FROM feedback
         WHERE derived_rule_id = ?
           AND ts >= ?
           AND undone_at IS NULL`,
      )
      .get(ruleId, cutoffIso) ?? { n: 0 }) as { n: number };

    if (effectiveHits.n < N_PROMOTE_THRESHOLD) {
      const reason = `Promotion rejected: rule ${ruleId} has ${effectiveHits.n} effective hits in the last 30d (threshold ${N_PROMOTE_THRESHOLD}). Continue collecting feedback before promoting.`;
      log.warn('Hermes promote rejected: threshold not met', {
        rule_id: ruleId,
        effective_hits: effectiveHits.n,
        threshold: N_PROMOTE_THRESHOLD,
        operation_id: args.operation_id,
      });
      if (args.notify && args.session) {
        args.notify(args.session, { action: 'promote_auto_rule_to_manual', reason });
      }
      markApplied(args.centralDb, args.operation_id, now());
      return;
    }

    const removed = await removeLineFromSectionAtInLock(args.curationRulesPath, '反馈自动追加', ruleId);
    if (removed === null) {
      log.warn('promote_auto_rule_to_manual: source line not found in 反馈自动追加; treating as no-op', {
        rule_id: ruleId,
      });
      markApplied(args.centralDb, args.operation_id, now());
      return;
    }

    const parsed = parseAutoLine(removed);
    const ruleText =
      typeof args.payload.edited_text === 'string' && args.payload.edited_text.length > 0
        ? args.payload.edited_text
        : parsed.ruleText;
    const subsection = manualSubsectionForScope(parsed.scope);

    const fired = (args.feedDb.prepare(`SELECT COUNT(*) AS n FROM feedback WHERE derived_rule_id = ?`).get(ruleId) ?? {
      n: 0,
    }) as { n: number };

    const promotedLine = `- ${ruleText} <!-- promoted_by=hermes from=fb-${fbShort} fired=${fired.n} ts=${now()} -->`;
    await appendToManualSubsectionInLock(args.curationRulesPath, subsection, promotedLine);

    markApplied(args.centralDb, args.operation_id, now());
  });
}

function resolveCurationRulesPath(content: Record<string, unknown>): string {
  const host = hermesHost.get();
  if (
    typeof content.curation_rules_path === 'string' &&
    host.settings.get('NODE_ENV', { source: 'process' }) === 'test'
  ) {
    return content.curation_rules_path;
  }
  return host.install.curationRulesPath();
}

function defaultNotifyRejection(session: DeliveryActionSession, payload: { action: string; reason: string }): void {
  try {
    writeSystemChat(session, `[SYSTEM] ${payload.action} rejected by host: ${payload.reason}`, {
      idPrefix: 'hermes-reject',
      wake: true,
    });
  } catch (err) {
    log.warn('Hermes rejection notify failed', {
      err: err instanceof Error ? err.message : String(err),
      sessionId: session.id,
      action: payload.action,
    });
  }
}

const HERMES_AGENT_GROUP_ID = 'hermes_agent';

function emitterIsForeign(action: string, session: DeliveryActionSession, context: DeliveryActionContext): boolean {
  if (session.agent_group_id === HERMES_AGENT_GROUP_ID) return false;
  log.warn('Hermes curation action rejected: wrong agent group', {
    action,
    messageId: context.messageId,
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
  });
  return true;
}

export async function handlePromoteDeliveryAction(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  context: DeliveryActionContext,
): Promise<void> {
  if (emitterIsForeign('promote_auto_rule_to_manual', session, context)) return;
  if (typeof content.rule_id !== 'string') {
    log.warn('promote_auto_rule_to_manual: malformed payload, skipping', { messageId: context.messageId });
    return;
  }
  await handlePromoteAutoRuleToManual({
    centralDb: getDb(),
    feedDb: getFeedDb(),
    payload: {
      rule_id: content.rule_id,
      edited_text: typeof content.edited_text === 'string' ? content.edited_text : null,
    },
    operation_id: context.messageId,
    curationRulesPath: resolveCurationRulesPath(content),
    session,
    notify: defaultNotifyRejection,
  });
  log.info('promote_auto_rule_to_manual applied', {
    messageId: context.messageId,
    rule_id: content.rule_id,
  });
}

export const __test__ = { parseAutoLine };
