import { applyReadOp, READ_OP_NAMES, unknownReadOp } from '../db/dispatch.js';
import type { ChronicleQueryResult } from '../db/types.js';

export type { ChronicleQueryResult };

export const KNOWN_READ_OPS: ReadonlySet<string> = READ_OP_NAMES;

export interface ChronicleReadInput {
  op: string;
  argv: string[];
}

export function apply(input: ChronicleReadInput): ChronicleQueryResult {
  if (!KNOWN_READ_OPS.has(input.op)) {
    return {
      ok: false,
      error: unknownReadOp(input.op),
      code: 'UNKNOWN_OP',
    };
  }
  return applyReadOp(input);
}
