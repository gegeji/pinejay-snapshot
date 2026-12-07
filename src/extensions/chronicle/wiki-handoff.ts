import { log } from '../../shared/log.js';
import type { ChronicleApplyInput, ChronicleApplyResult } from './chronicle-writer.js';
import { localConversationDate } from './fragment-reingest.js';

export const HANDOFF_WRITE_ACTOR = 'wiki-handoff';
export const HANDOFF_REVOKE_ACTOR = 'wiki-handoff-revoked';
export const HANDOFF_BATCH = 20;

export interface HandoffSource {
  mode(): 'off' | 'review' | 'on';
  released(limit: number): readonly { sourceKey: string; text: string; saidAt: string }[];
  markWritten(sourceKey: string, fragmentId: number, now: Date): void;
  markFailed(sourceKey: string, error: string): void;
  pendingRetractions(limit: number): readonly { sourceKey: string; fragmentId: number }[];
  markRetracted(sourceKey: string, now: Date): void;
}

export interface HandoffPassDeps {
  readonly source: HandoffSource;
  readonly apply: (input: ChronicleApplyInput) => Promise<ChronicleApplyResult>;
  readonly timezone: string;
  readonly now: Date;
}

export interface HandoffPassResult {
  written: number;
  retracted: number;
  failed: number;
}

const FRAGMENT_ID = /^Handoff fragment id=(\d+) /;

export async function runWikiHandoffPass(deps: HandoffPassDeps): Promise<HandoffPassResult> {
  const result: HandoffPassResult = { written: 0, retracted: 0, failed: 0 };
  if (deps.source.mode() !== 'off') {
    for (const turn of deps.source.released(HANDOFF_BATCH)) {
      const applied = await deps.apply({
        op: 'add-handoff-fragment',
        argv: [turn.text, turn.sourceKey, localConversationDate(turn.saidAt, deps.timezone)],
        actor: HANDOFF_WRITE_ACTOR,
      });
      const id = applied.ok ? FRAGMENT_ID.exec(applied.stdout)?.[1] : undefined;
      if (!id) {
        result.failed += 1;
        deps.source.markFailed(turn.sourceKey, applied.ok ? `unexpected answer: ${applied.stdout}` : applied.error);
        continue;
      }
      deps.source.markWritten(turn.sourceKey, Number(id), deps.now);
      result.written += 1;
    }
  }
  for (const pending of deps.source.pendingRetractions(HANDOFF_BATCH)) {
    const applied = await deps.apply({
      op: 'retract-handoff-fragment',
      argv: [String(pending.fragmentId), 'the material this turn came from was withdrawn in the wiki'],
      actor: HANDOFF_REVOKE_ACTOR,
    });
    if (!applied.ok) {
      result.failed += 1;
      deps.source.markFailed(pending.sourceKey, applied.error);
      continue;
    }
    deps.source.markRetracted(pending.sourceKey, deps.now);
    result.retracted += 1;
  }
  if (result.written || result.retracted || result.failed) log.info('Chronicle wiki hand-off pass', { ...result });
  return result;
}

export function wikiHandoffSweep(input: {
  ready: () => boolean;
  source: () => HandoffSource;
  apply: HandoffPassDeps['apply'];
  timezone: () => string;
}): (now: Date) => Promise<void> | undefined {
  let running: Promise<void> | null = null;
  return (now) => {
    if (running || !input.ready()) return undefined;
    running = runWikiHandoffPass({ source: input.source(), apply: input.apply, timezone: input.timezone(), now })
      .then(() => undefined)
      .finally(() => {
        running = null;
      });
    return running;
  };
}
