import { getOutboundDb } from '../../core/db/connection.js';
import { launchLookback } from '../../core/lookback-instructions.js';
import { writeStructuredError } from '../../core/structured-events.js';
import { defineContainerExtension } from '../../shared/container-extensions.js';
import { appendWakeJudgement, parseJudgement, WakeReadCalls, wakeTask } from './wake-judgement.js';

const WORKSPACE = '/workspace/agent';
const RETRY_KEY_PREFIX = 'soul_wake_retry:';

function log(msg: string): void {
  console.error(`[soul] ${msg}`);
}

const readCalls = new WakeReadCalls();

function repliesTo(taskId: string): number {
  const row = getOutboundDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM messages_out
        WHERE kind = 'chat' AND in_reply_to = ? AND json_extract(content, '$.operation') IS NULL`,
    )
    .get(taskId) as { n: number };
  return row.n;
}

function claimRetry(taskId: string): boolean {
  const db = getOutboundDb();
  const key = `${RETRY_KEY_PREFIX}${taskId}`;
  if (db.prepare('SELECT 1 FROM session_state WHERE key = ?').get(key)) return false;
  db.prepare("INSERT INTO session_state (key, value, updated_at) VALUES (?, '1', datetime('now'))").run(key);
  return true;
}

export const soulContainerExtension = defineContainerExtension({
  id: 'soul',
  owner: 'soul',
  setup(api) {
    api.on('turn_start', { name: 'wake-read-calls-reset', handle: () => readCalls.reset() });
    api.on('tool_execution_end', { name: 'wake-read-calls', handle: (event) => readCalls.record(event) });
    api.on('agent_before_settle', {
      name: 'wake-judgement',
      handle({ batch, outcome, resultText }) {
        if (outcome !== 'success') return undefined;
        const task = wakeTask(batch);
        if (!task) return undefined;
        const calls = readCalls.list();
        const parsed = parseJudgement(resultText, calls);
        const lookback = launchLookback();
        const nmemExpected = lookback !== null && (lookback.conversationSearch || lookback.memorySearch);
        const missing =
          'error' in parsed
            ? parsed.error
            : nmemExpected && !readCalls.triedNmem()
              ? 'no nmem read tool was called'
              : null;
        try {
          const legacy = (JSON.parse(task.content) as { proactive?: unknown }).proactive === 'mail-wake';
          if (missing && !legacy && repliesTo(task.id) === 0 && claimRetry(task.id)) {
            log(`wake ${task.id} runs once more: ${missing}`);
            return { decision: 'retry', reason: `soul wake judgement incomplete: ${missing}`, messageIds: [task.id] };
          }
        } catch (err) {
          log(`wake ${task.id} repeat check failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        if ('judgement' in parsed) {
          writeStructuredError({
            severity: 'info',
            summary: `Soul judged a wake: ${parsed.judgement.decision} (${parsed.judgement.reason})`,
            taskId: task.id,
            detail: { kind: 'soul.judgement', judgement: parsed.judgement },
          });
        } else {
          log(`wake ${task.id} settles without a judgement: ${parsed.error}`);
        }
        if (resultText?.trim()) {
          try {
            appendWakeJudgement({ workspace: WORKSPACE, taskId: task.id, text: resultText });
          } catch (err) {
            log(`wake judgement not kept for ${task.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return undefined;
      },
    });
  },
});
