import { applyWriteOp, WRITE_OP_NAMES } from './db/dispatch.js';
import { _resetConnectionForTest, _setDbPathForTest } from './db/connection.js';
import type { ChronicleApplyResult, ChronicleErrorCode } from './db/types.js';

export type { ChronicleApplyResult, ChronicleErrorCode };

export const KNOWN_WRITE_OPS: ReadonlySet<string> = WRITE_OP_NAMES;

export { HOST_ONLY_CHRONICLE_WRITE_OPS } from './db/access-policy.js';

export interface ChronicleApplyInput {
  op: string;
  argv: string[];
  fields?: Record<string, unknown>;
  actor: string;
}

let chain: Promise<unknown> = Promise.resolve();

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = chain.then(work, work);
  chain = next.catch(() => undefined);
  return next;
}

export function apply(input: ChronicleApplyInput): Promise<ChronicleApplyResult> {
  if (!KNOWN_WRITE_OPS.has(input.op)) {
    return Promise.resolve({
      ok: false,
      error: `unknown chronicle write op: ${input.op}`,
      code: 'UNKNOWN_OP',
    });
  }
  return serialize(async () => applyWriteOp(input));
}

export interface ChronicleWriterTestConfig {
  dbPath?: string;
  scriptPath?: string;
  timeoutMs?: number;
}

export function configurePathsForTest(opts: ChronicleWriterTestConfig): void {
  if (opts.dbPath !== undefined) {
    _setDbPathForTest(opts.dbPath);
  }
}

export function _resetForTest(): void {
  chain = Promise.resolve();
  _resetConnectionForTest();
}

export function _flushForTest(): Promise<void> {
  return chain.then(
    () => undefined,
    () => undefined,
  );
}
