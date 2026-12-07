import fs from 'node:fs';
import path from 'node:path';

import type { HostModelCapabilities } from '../../shared/contracts/host-capabilities.js';
import { getSession } from '../../shared/db/sessions.js';
import { readConversation, type ConversationTurn } from '../wiki/conversations.js';
import { hostTextCopyLookup, type HostTextCopyLookup } from '../wiki/inbound-provenance.js';
import { getDb } from '../../shared/db/connection.js';
import { segmentBounds, WORDBANK_BACKFILL_AGENT, type SegmentBounds } from './wordbank-backfill.js';
import { checkMaterial, windowTurns } from './wordbank-check-material.js';
import { hostDeliveredText, type DeliveredTextLookup } from './wordbank-delivered-text.js';
import { checkDiscussed, type DiscussedCheckItem } from './wordbank-discussed-check.js';
import { findSameSource, readEntries, rebuildWordbank, refOf } from './wordbank-store.js';

const BATCH = 30;
export const MAX_RECHECK = 500;

export type RecheckStatus =
  'discussed' | 'not-discussed' | 'check-unavailable' | 'missing-from-backup' | 'no-position' | 'already-present';

export interface RecheckResult {
  readonly id: string;
  readonly expression: string;
  readonly status: RecheckStatus;
  readonly reason?: string;
  readonly restored?: boolean;
}

export interface RecheckDeps {
  readonly models: HostModelCapabilities;
  readonly root: () => string;
  readonly queue: <T>(work: () => T | Promise<T>) => Promise<T>;
  readonly conversation?: (location: { agentGroupId: string; sessionId: string }) => ConversationTurn[] | null;
  readonly agentGroupOf?: (sessionId: string) => string | null;
  readonly hostTextCopy?: HostTextCopyLookup;
  readonly deliveredText?: DeliveredTextLookup;
  readonly bounds?: (sessionId: string, epoch: number) => SegmentBounds | null;
  readonly now?: () => Date;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function readIds(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8').trim();
  const ids = text.startsWith('[') ? (JSON.parse(text) as unknown[]) : text.split(/\r?\n/);
  return [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))];
}

export async function recheckEntries(
  deps: RecheckDeps,
  input: { ids: readonly string[]; backupFile: string; restore: boolean },
): Promise<{ results: RecheckResult[]; before: number | null; after: number | null }> {
  if (input.ids.length === 0 || input.ids.length > MAX_RECHECK) {
    throw new Error(`Give 1 to ${MAX_RECHECK} entry ids`);
  }
  const root = deps.root();
  if (input.restore && !root) throw new Error('This installation has no wordbank to restore into');
  const real = (file: string) => {
    try {
      return fs.realpathSync(file);
    } catch {
      return path.resolve(file);
    }
  };
  if (root && real(input.backupFile) === real(path.join(root, 'entries.jsonl'))) {
    throw new Error('--backup must be a backup copy, not the live entries.jsonl');
  }
  const conversation = deps.conversation ?? readConversation;
  const agentGroupOf = deps.agentGroupOf ?? ((sessionId: string) => getSession(sessionId)?.agent_group_id ?? null);
  const textCopy = deps.hostTextCopy ?? hostTextCopyLookup;
  const delivered = deps.deliveredText ?? hostDeliveredText;
  const bounds = deps.bounds ?? ((sessionId: string, epoch: number) => segmentBounds(getDb(), sessionId, epoch));

  const backup = new Map<string, { line: string; entry: Record<string, unknown> }>();
  for (const line of fs.readFileSync(input.backupFile, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as Record<string, unknown>;
    if (str(entry.id)) backup.set(str(entry.id), { line, entry });
  }
  const present = new Set(root ? readEntries(root).map((entry) => str(entry.id)) : []);

  const results = new Map<string, RecheckResult>();
  const pending: { id: string; item: DiscussedCheckItem }[] = [];
  for (const id of input.ids) {
    const found = backup.get(id);
    if (!found) {
      results.set(id, { id, expression: '', status: 'missing-from-backup' });
      continue;
    }
    const { entry } = found;
    const expression = str(entry.expression);
    if (present.has(id)) {
      results.set(id, { id, expression, status: 'already-present' });
      continue;
    }
    const position = (entry.conversation ?? {}) as { sessionId?: unknown; epoch?: unknown; seq?: unknown };
    const sessionId = str(position.sessionId);
    const agentGroupId = sessionId ? agentGroupOf(sessionId) : null;
    const location = agentGroupId ? { agentGroupId, sessionId } : null;
    const scope = location && typeof position.epoch === 'number' ? bounds(sessionId, position.epoch) : null;
    const turns = location
      ? (conversation(location) ?? []).filter(
          (turn, index) =>
            turn.epoch === position.epoch &&
            (!scope ||
              (index >= scope.turnFrom &&
                index < scope.turnTo &&
                Date.parse(turn.timestamp) <= Date.parse(scope.until))),
        )
      : [];
    const askedAt = turns.findIndex((turn) => turn.dir === 'in' && turn.seq === position.seq);
    if (!location || askedAt === -1) {
      results.set(id, { id, expression, status: 'no-position', reason: 'the recorded conversation turn is gone' });
      continue;
    }
    const window = windowTurns(turns, askedAt, (turn) => {
      if (turn.dir === 'in') return textCopy(location, turn.messageId)?.text || turn.text;
      return delivered(location, turn.messageId) ?? turn.text;
    });
    const match = (entry.match ?? {}) as { matched_text?: unknown };
    const material = checkMaterial(window, 0, {
      expression,
      requestedExpression: str(entry.requested_expression),
      matchedText: str(match.matched_text),
      quote: str(entry.quote),
    });
    pending.push({
      id,
      item: {
        expression,
        question: material.question,
        reply: material.reply,
        picked: material.picked,
        forms: [str(entry.requested_expression), str(match.matched_text)].filter(Boolean),
      },
    });
  }

  for (let i = 0; i < pending.length; i += BATCH) {
    const batch = pending.slice(i, i + BATCH);
    const check = await checkDiscussed(
      deps.models,
      WORDBANK_BACKFILL_AGENT,
      batch.map((entry) => entry.item),
    );
    batch.forEach(({ id, item }, j) => {
      const verdict = check.ok ? check.verdicts[j]! : null;
      results.set(
        id,
        !check.ok
          ? { id, expression: item.expression, status: 'check-unavailable', reason: check.detail }
          : verdict!.discussed
            ? { id, expression: item.expression, status: 'discussed' }
            : { id, expression: item.expression, status: 'not-discussed', reason: verdict!.reason },
      );
    });
  }

  let before: number | null = null;
  let after: number | null = null;
  const skipped = new Set<string>();
  if (input.restore) {
    const restore = input.ids.filter((id) => results.get(id)?.status === 'discussed');
    ({ before, after } = await deps.queue(() => {
      const current = readEntries(root);
      const have = new Set(current.map((entry) => str(entry.id)));
      const added: Record<string, unknown>[] = [];
      const lines: string[] = [];
      for (const id of restore) {
        const { line, entry } = backup.get(id)!;
        const ref = refOf(entry);
        const sameSource = ref ? findSameSource([...current, ...added], str(entry.expression), ref) : null;
        if (have.has(id) || sameSource) {
          skipped.add(id);
          continue;
        }
        added.push(entry);
        lines.push(line);
      }
      if (lines.length > 0) {
        const file = path.join(root, 'entries.jsonl');
        const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const lead = existing && !existing.endsWith('\n') ? '\n' : '';
        fs.appendFileSync(file, `${lead}${lines.join('\n')}\n`, 'utf8');
        rebuildWordbank(root, (deps.now ?? (() => new Date()))());
      }
      return { before: current.length, after: readEntries(root).length };
    }));
    for (const id of restore) {
      results.set(
        id,
        skipped.has(id)
          ? { ...results.get(id)!, status: 'already-present', restored: false }
          : { ...results.get(id)!, restored: true },
      );
    }
  }
  return { results: input.ids.map((id) => results.get(id)!), before, after };
}
