import { markFailed, type MessageInRow } from '../../core/db/messages-in.js';
import { writeMessageOut } from '../../core/db/messages-out.js';
import type { RoutingContext } from '../../core/formatter.js';
import { ingestChronicleMessages, type ChronicleIngestOptions } from './auto-ingest.js';
import { writeStructuredError } from '../../core/structured-events.js';
import { newId } from '@shared/ids.js';

function log(msg: string): void {
  console.error(`[poll-loop] ${msg}`);
}

function generateId(): string {
  return newId('msg');
}

export function handleIngestFailure(
  keep: MessageInRow[],
  routing: RoutingContext,
  err: unknown,
  opts: { summary: string; logPrefix: string },
): void {
  const errMsg = err instanceof Error ? err.message : String(err);
  log(`${opts.logPrefix}: ${errMsg}`);
  writeStructuredError({
    severity: 'warn',
    summary: opts.summary,
    detail: {
      kind: 'agent.chronicle-ingest-failed',
      messageId: keep[0]?.id ?? 'unknown',
      errorMessage: errMsg,
      batchSize: keep.length,
    },
  });
  for (const msg of keep) markFailed(msg.id);
  writeMessageOut({
    id: generateId(),
    in_reply_to: routing.inReplyTo,
    kind: 'chat',
    platform_id: routing.platformId,
    channel_type: routing.channelType,
    thread_id: routing.threadId,
    content: JSON.stringify({ text: `Chronicle archive failed before LLM processing: ${errMsg}` }),
  });
}

export type ChronicleIngestStepOutcome = { status: 'ingested' } | { status: 'failed' };

export interface ChronicleIngestStepLabels {
  successLogPrefix: string;
  failure: { summary: string; logPrefix: string };
}

export function runChronicleIngestStep(
  keep: MessageInRow[],
  routing: RoutingContext,
  ingestOptions: ChronicleIngestOptions,
  labels: ChronicleIngestStepLabels,
): ChronicleIngestStepOutcome {
  try {
    const ingest = ingestChronicleMessages(keep, ingestOptions);
    if (ingest.enqueued > 0 || ingest.skipped > 0) {
      log(`${labels.successLogPrefix}: enqueued=${ingest.enqueued}, skipped=${ingest.skipped}`);
    }
    return { status: 'ingested' };
  } catch (err) {
    handleIngestFailure(keep, routing, err, labels.failure);
    return { status: 'failed' };
  }
}
