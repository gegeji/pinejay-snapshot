import { CronExpressionParser } from 'cron-parser';

import { createAgentGroup, getAgentGroup } from '../../shared/db/agent-groups.js';
import { log } from '../../shared/log.js';
import { ensureChronicleScheduledConfig } from './fixed-group-config.js';
import { chronicleConfig, chronicleHost } from './host.js';

export const CHRONICLE_COMPILER_GROUP_ID = 'chronicle_compiler';
export const CHRONICLE_COMPILER_TASK_ID = 'chronicle-compiler-2h';
export const CHRONICLE_COMPILER_RECURRENCE = '0 */2 * * *';
export const CHRONICLE_COMPILER_PROMPT =
  '你是 chronicle 编纂官。读取 /workspace/agent/RECORDING.md，按其流程和单轮预算执行。必须实际调用 chronicle_query(op="query-fragment-batches", argv=["8"])，并完成文档要求的其他只读检查，确认各阶段待处理内容。只有这些查询证明没有待处理内容时，才允许无业务写入结束，并在本轮总结中说明查询依据。有待处理内容时按预算执行相应写入，未处理部分保留原状态并说明。工具失败或未执行步骤时明确报告未完成；仅一句“已完成”、用量记录、结束记录或一次查询都不能证明编纂完成。';
export const LEGACY_CHRONICLE_COMPILER_PROMPT =
  '你是 chronicle 编纂官。按 /workspace/agent/RECORDING.md 的流程执行所有步骤。';

export function bootstrapChronicleCompilerGroup(): void {
  if (!getAgentGroup(CHRONICLE_COMPILER_GROUP_ID)) {
    createAgentGroup({
      id: CHRONICLE_COMPILER_GROUP_ID,
      name: '编纂官',
      folder: CHRONICLE_COMPILER_GROUP_ID,
      created_at: new Date().toISOString(),
    });
    log.info('chronicle_compiler agent group registered');
  }
  const written = ensureChronicleScheduledConfig(CHRONICLE_COMPILER_GROUP_ID, {
    assistantName: '编纂官',
    effort: null,
    cliScope: 'group',
    enforceCliScope: true,
  });
  if (written.length > 0) log.info('chronicle_compiler configuration written', { written });
}

function nextRun(recurrence: string): string {
  const iso = CronExpressionParser.parse(recurrence, { tz: chronicleConfig.get().install.timezone })
    .next()
    .toISOString();
  if (!iso) throw new Error(`Unable to compute next run for compiler recurrence: ${recurrence}`);
  return iso;
}

export function bootstrapChronicleCompilerTasks(): string | null {
  bootstrapChronicleCompilerGroup();
  if (!getAgentGroup(CHRONICLE_COMPILER_GROUP_ID)) return null;
  const host = chronicleHost();
  const { sessionId } = host.sessions.resolve(CHRONICLE_COMPILER_GROUP_ID, { kind: 'backend' });
  const stray = host.agent.retireSeriesOutsideBackend(CHRONICLE_COMPILER_GROUP_ID, CHRONICLE_COMPILER_TASK_ID);
  if (stray > 0) log.warn('chronicle-compiler series retired outside the backend session', { rows: stray });
  const queued = host.sessions.query.listTasks(CHRONICLE_COMPILER_GROUP_ID, sessionId, {
    seriesOrId: CHRONICLE_COMPILER_TASK_ID,
    statuses: ['pending', 'paused'],
  });
  for (const task of queued) {
    let content: Record<string, unknown>;
    try {
      content = JSON.parse(task.content) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (content && content.prompt === LEGACY_CHRONICLE_COMPILER_PROMPT) {
      host.agent.reviseTask(
        CHRONICLE_COMPILER_GROUP_ID,
        sessionId,
        task.id,
        JSON.stringify({ ...content, prompt: CHRONICLE_COMPILER_PROMPT }),
        { expectedContent: task.content, statuses: ['pending', 'paused'] },
      );
    }
  }
  const seeded = host.agent.runTask(CHRONICLE_COMPILER_GROUP_ID, {
    session: { kind: 'session', sessionId },
    id: CHRONICLE_COMPILER_TASK_ID,
    prompt: CHRONICLE_COMPILER_PROMPT,
    script: null,
    processAfter: nextRun(CHRONICLE_COMPILER_RECURRENCE),
    recurrence: CHRONICLE_COMPILER_RECURRENCE,
    route: null,
    suppressResultText: true,
    dedupe: 'live-series',
  });
  if (seeded.created) log.info('chronicle-compiler task seeded in dedicated backend group', { sessionId });
  return sessionId;
}
