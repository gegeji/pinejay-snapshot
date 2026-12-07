/**
 * Module-facing helper: emit a structured runtime event with ambient
 * agent_group_id / session_id auto-filled from runtime-context.
 *
 * Why this layer above `recordRuntimeEvent()`:
 *
 * 1. DRY — every call site would otherwise destructure getRuntimeContext()
 *    and pass agentGroupId/sessionId individually. ~25 call sites in
 *    poll-loop / providers / mcp-tools.
 * 2. Honest DB API — INV-S1 forbids automatic entity-chain
 *    injection in `recordRuntimeEvent()` itself: callers must pass IDs
 *    explicitly so the *DB-level* API stays strict. This helper supplies the
 *    convention at the *helper* boundary, one layer up.
 * 3. Single sink — `getOutboundDb()` is opened by db/connection.ts and lives
 *    for the container's lifetime. Helpers don't need to know that.
 *
 * NEVER throws. Write failure handled by recordRuntimeEvent itself
 * (runtime-events-pending.ts catch + console.error).
 *
 * Severity mapping is the caller's responsibility — the design explicitly forbids
 * an auto-classifier (INV-S1.8). The `severityForSdkClassification` helper
 * below implements the SDK-error mapping; other emit sites choose severity
 * from their event-kind contract.
 *
 * Why dependency-injection (resolver) instead of a direct
 * `import { runtimeEventsPendingPath } from './db/connection.js'`:
 *   Several host vitest paths cross the boundary into the container tree
 *   (e.g. `src/extensions/feedback/__tests__/alpha-e2e.test.ts` imports
 *   `container/agent-runner/src/shared/mcp-tools/feedback.js`), which transitively
 *   pulls in this module. A static import of `db/connection.js` would
 *   eagerly resolve `bun:sqlite` under Node and crash with
 *   "Cannot find package 'bun:sqlite'". `db/connection.ts` registers
 *   itself via `registerRuntimeEventsDirResolver()` on first load instead; host
 *   tests that never load `connection.ts` simply see emits become no-ops.
 */

import { recordRuntimeEvent, type RecordRuntimeEventInput, type RuntimeEventId } from './db/runtime-events-pending.js';
import type { RuntimeEventDetail, RuntimeEventSeverity, SdkErrorClassification } from '@shared/runtime-event-kinds.js';
import { getRuntimeContext } from './runtime-context.js';

export interface WriteStructuredErrorInput {
  severity: RuntimeEventSeverity;
  summary: string;
  detail: RuntimeEventDetail;
  taskId?: string | null;
  causationId?: string | null;
  occurredAt?: string;
}

type DirResolver = () => string;

let _resolver: DirResolver | null = null;

export function registerRuntimeEventsDirResolver(resolver: DirResolver): void {
  _resolver = resolver;
}

export function _setRuntimeEventsDirResolverForTests(resolver: DirResolver | null): void {
  _resolver = resolver;
}

export function writeStructuredError(input: WriteStructuredErrorInput): RuntimeEventId | undefined {
  if (!_resolver) return undefined;
  let pendingDir: string;
  try {
    pendingDir = _resolver();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[structured-events] runtime-events dir resolver threw', err);
    return undefined;
  }

  const { agentGroupId, sessionId } = getRuntimeContext();
  const payload: RecordRuntimeEventInput = {
    severity: input.severity,
    summary: input.summary,
    agentGroupId: agentGroupId || null,
    sessionId: sessionId || null,
    taskId: input.taskId ?? null,
    causationId: input.causationId ?? null,
    occurredAt: input.occurredAt,
    detail: input.detail,
  };

  try {
    return recordRuntimeEvent(pendingDir, payload);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[structured-events] recordRuntimeEvent threw unexpectedly', err);
    return undefined;
  }
}

export function severityForSdkClassification(classification: SdkErrorClassification): RuntimeEventSeverity {
  switch (classification) {
    case 'auth':
      return 'critical';
    case 'quota':
      return 'error';
    case 'rate-limit':
      return 'warn';
    case 'capacity':
      return 'warn';
    case 'context-overflow':
      return 'warn';
    case 'client-error':
      return 'warn';
    case 'network':
      return 'error';
    case 'unknown':
      return 'error';
  }
}

export function errToString(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return String(err);
  } catch {
    return '<unprintable error>';
  }
}
