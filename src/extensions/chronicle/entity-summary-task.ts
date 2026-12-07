import { createHash } from 'node:crypto';

import { apply } from './chronicle-writer.js';
import { CHRONICLE_COMPILER_GROUP_ID } from './compiler.js';
import { sessionRouteOrNull } from '../../shared/groups-host/group-config.js';
import { chronicleHost } from './host.js';
import { CHRONICLE_SCHEDULED_MODEL } from './scheduled-model.js';
import { getSession } from '../../shared/db/sessions.js';

export function entitySummaryPrompt(entityId: number): string {
  return `你是 chronicle 编纂官。读取 /workspace/agent/RECORDING.md，只执行「第五步：实体概要」，对象是实体 ${entityId}：用户在面板点了重新生成，不受每日一次和新增陈述数的限制。必须调用 chronicle_query(op="query-entity-summary-due", argv=["20"]) 确认该实体在列表里且 reason 为 requested，再按文档读它的陈述、写概要并用 set-entity-summary 提交。不处理其他实体，不处理片段，不写其他内容。提交失败时按错误修正后重交；仍不能完成就如实报告，不要宣称已生成。`;
}

export async function requestPanelSummary(
  entityId: number,
  operationId: string,
  actor: string,
): Promise<{ requestedAt: string; queued: boolean } | { error: string; notFound?: boolean }> {
  const marked = await apply({ op: 'request-entity-summary', actor: `panel:${actor}`, argv: [String(entityId)] });
  if (!marked.ok) return { error: marked.error, notFound: marked.code === 'CHRONICLE_INVALID_INPUT' };
  const requestedAt = String((JSON.parse(marked.stdout) as { requested_at: string }).requested_at);
  const key = createHash('sha256').update(`${actor}:${operationId}`).digest('hex').slice(0, 24);
  const taskId = `entity-summary-${entityId}-${key}`;
  try {
    chronicleHost().agent.runTask(CHRONICLE_COMPILER_GROUP_ID, {
      session: { kind: 'isolated-run', runKey: taskId },
      id: taskId,
      prompt: entitySummaryPrompt(entityId),
      processAfter: new Date().toISOString(),
      recurrence: null,
      route: null,
      suppressResultText: true,
      dedupe: 'task-id',
    });
    return { requestedAt, queued: true };
  } catch {
    return { requestedAt, queued: false };
  }
}

export function resolveWriterModel(sessionId: string): string {
  try {
    const session = getSession(sessionId);
    const route = session ? sessionRouteOrNull(session) : null;
    if (route) return `${route.runtime}/${route.model}`;
  } catch {}
  return `codex/${CHRONICLE_SCHEDULED_MODEL}`;
}
