import { CronExpressionParser } from 'cron-parser';

import type { DeliveryActionContext, DeliveryActionSession } from '../../shared/contracts/delivery-action.js';
import { log } from '../../shared/log.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { notifyAgent } from './actions.js';
import { schedulingHost } from './host-context.js';

export async function handleProposeSuggestedJob(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  _context?: DeliveryActionContext,
): Promise<void> {
  const id = content.suggestionId as string;
  const prompt = content.prompt as string;
  const recurrence = content.recurrence as string;
  const dedupKey = content.dedupKey as string;
  if (!id || !prompt || !recurrence || !dedupKey) {
    log.warn('propose_suggested_job: missing required field', { sessionId: session.id, content });
    return;
  }

  const result = schedulingHost.get().sessions.proposeSuggestedJob(session.agent_group_id, session.id, {
    id,
    blueprintId: (content.blueprintId as string) ?? null,
    prompt,
    recurrence,
    dedupKey,
    platformId: (content.platformId as string) ?? null,
    channelType: (content.channelType as string) ?? null,
    threadId: (content.threadId as string) ?? null,
  });

  log.info('Suggested job proposed', { sessionId: session.id, id, dedupKey, outcome: result.outcome });
}

export async function handleAcceptSuggestedJob(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
): Promise<void> {
  const suggestionId = content.suggestionId as string;
  if (!suggestionId) return;

  type Outcome =
    | { ok: true; taskId: string; processAfter: string }
    | { ok: false; reason: 'not-found' | 'already-resolved' | 'bad-recurrence'; status?: string };

  const outcome = ((): Outcome => {
    const host = schedulingHost.get();
    const suggestion = host.sessions.query.suggestedJob(session.agent_group_id, session.id, suggestionId);
    if (!suggestion) return { ok: false, reason: 'not-found' };
    if (suggestion.status !== 'pending') return { ok: false, reason: 'already-resolved', status: suggestion.status };

    let processAfter: string | null;
    try {
      processAfter = CronExpressionParser.parse(suggestion.recurrence, { tz: host.timezone }).next().toISOString();
    } catch (err) {
      log.error('accept_suggested_job: failed to compute next run', {
        sessionId: session.id,
        suggestionId,
        recurrence: suggestion.recurrence,
        err,
      });
      return { ok: false, reason: 'bad-recurrence' };
    }
    if (!processAfter) return { ok: false, reason: 'bad-recurrence' };

    const taskId = newId('task');
    if (!host.sessions.acceptSuggestedJob(session.agent_group_id, session.id, suggestionId, { taskId, processAfter })) {
      const current = host.sessions.query.suggestedJob(session.agent_group_id, session.id, suggestionId);
      return current
        ? { ok: false, reason: 'already-resolved', status: current.status }
        : { ok: false, reason: 'not-found' };
    }
    return { ok: true, taskId, processAfter };
  })();

  if (!outcome.ok) {
    log.info('accept_suggested_job no-op', { sessionId: session.id, suggestionId, reason: outcome.reason });
    if (outcome.reason === 'not-found') {
      notifyAgent(session, `accept_suggested_job: suggestion "${suggestionId}" not found.`);
    } else if (outcome.reason === 'already-resolved') {
      notifyAgent(session, `accept_suggested_job: suggestion "${suggestionId}" was already ${outcome.status}.`);
    }
    return;
  }

  log.info('Suggested job accepted', {
    sessionId: session.id,
    suggestionId,
    taskId: outcome.taskId,
    processAfter: outcome.processAfter,
  });
}

export async function handleAcceptSuggestedJobDeliveryAction(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  _context: DeliveryActionContext,
): Promise<void> {
  return handleAcceptSuggestedJob(content, session);
}

export async function handleDismissSuggestedJob(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
): Promise<void> {
  const suggestionId = content.suggestionId as string;
  if (!suggestionId) return;

  const touched = schedulingHost.get().sessions.dismissSuggestedJob(session.agent_group_id, session.id, suggestionId);
  log.info('Suggested job dismissed', { sessionId: session.id, suggestionId, touched });
}

export async function handleDismissSuggestedJobDeliveryAction(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  _context: DeliveryActionContext,
): Promise<void> {
  return handleDismissSuggestedJob(content, session);
}
