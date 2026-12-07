import { createHash } from 'node:crypto';

import { CHRONICLE_COMPILER_GROUP_ID } from './compiler.js';
import { getReadonlyDb } from './db/connection.js';
import { memberlessGroups } from './db/views.js';
import { chronicleHost } from './host.js';

const BATCH_SIZE = 5;
const BATCH_INTERVAL_MS = 10 * 60_000;

export interface MemberReviewRequest {
  groupIds?: number[];
  excludeGroupIds?: number[];
  dryRun?: boolean;
}

export interface MemberReviewResult {
  groups: Array<{ id: number; name: string }>;
  batches: number;
  queued: number;
}

export function memberReviewPrompt(groupIds: number[]): string {
  return `你是 chronicle 编纂官。读取 /workspace/agent/RECORDING.md，只执行「第六步：补集体成员」，对象是群体 ${groupIds.join('、')}。不处理待处理片段，不写实体概要。结束时调用 add-compiler-run，在 reasoning 里逐个写明这些编号的结果：补了几个成员、建了核对请求或没有点名的成员。`;
}

export function requestMemberReview(
  request: MemberReviewRequest,
  operationId: string,
  now: Date = new Date(),
): MemberReviewResult {
  const only = request.groupIds ? new Set(request.groupIds) : null;
  const excluded = new Set(request.excludeGroupIds ?? []);
  const groups = memberlessGroups(getReadonlyDb()).filter((g) => (!only || only.has(g.id)) && !excluded.has(g.id));
  const batches: number[][] = [];
  for (let i = 0; i < groups.length; i += BATCH_SIZE) {
    batches.push(groups.slice(i, i + BATCH_SIZE).map((g) => g.id));
  }
  if (request.dryRun) return { groups, batches: batches.length, queued: 0 };
  let queued = 0;
  batches.forEach((ids, index) => {
    const key = createHash('sha256')
      .update(`${operationId}:${ids.join(',')}`)
      .digest('hex')
      .slice(0, 24);
    const taskId = `member-review-${key}`;
    const { created } = chronicleHost().agent.runTask(CHRONICLE_COMPILER_GROUP_ID, {
      session: { kind: 'isolated-run', runKey: taskId },
      id: taskId,
      prompt: memberReviewPrompt(ids),
      processAfter: new Date(now.getTime() + index * BATCH_INTERVAL_MS).toISOString(),
      recurrence: null,
      route: null,
      suppressResultText: true,
      dedupe: 'task-id',
    });
    if (created) queued += 1;
  });
  return { groups, batches: batches.length, queued };
}
