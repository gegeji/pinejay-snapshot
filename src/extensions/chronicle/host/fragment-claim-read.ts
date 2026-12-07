import { apply as chronicleWrite } from '../chronicle-writer.js';
import { CHRONICLE_COMPILER_GROUP_ID } from '../db/access-policy.js';
import type { ChronicleApplyResult, ChronicleQueryResult } from '../db/types.js';
import { apply as chronicleRead } from './chronicle-reader.js';

export const FRAGMENT_BATCHES_READ_OP = 'query-fragment-batches';
export const CLAIM_FRAGMENT_BATCHES_OP = 'claim-fragment-batches';
const CLAIM_ACTOR = 'host-fragment-claim';

export type ChronicleClaimWriter = (input: {
  op: string;
  argv: string[];
  actor: string;
}) => Promise<ChronicleApplyResult>;

export interface ContainerReadInput {
  op: string;
  argv: string[];
  agentGroupId: string;
  sessionId: string;
}

export interface ContainerReadDeps {
  reader?: (input: { op: string; argv: string[] }) => ChronicleQueryResult;
  claimWriter?: ChronicleClaimWriter;
}

export function isClaimingRead(input: { op: string; agentGroupId: string }): boolean {
  return input.op === FRAGMENT_BATCHES_READ_OP && input.agentGroupId === CHRONICLE_COMPILER_GROUP_ID;
}

export async function applyContainerRead(
  input: ContainerReadInput,
  deps: ContainerReadDeps = {},
): Promise<ChronicleQueryResult> {
  const reader = deps.reader ?? chronicleRead;
  if (!isClaimingRead(input)) return reader({ op: input.op, argv: input.argv });
  const writer = deps.claimWriter ?? chronicleWrite;
  const result = await writer({
    op: CLAIM_FRAGMENT_BATCHES_OP,
    argv: [input.argv[0] ?? '', '', input.sessionId],
    actor: CLAIM_ACTOR,
  });
  if (!result.ok) return { ok: false, error: result.error, code: result.code };
  try {
    return { ok: true, payload: JSON.parse(result.stdout), durationMs: result.durationMs };
  } catch {
    return { ok: false, error: 'claim-fragment-batches returned unreadable output', code: 'CHRONICLE_INTERNAL_ERROR' };
  }
}
