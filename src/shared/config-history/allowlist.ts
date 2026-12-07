export const GROUP_INSTRUCTION_FILES: readonly string[] = Object.freeze([
  '.agent-instructions/CLAUDE.local.md',
  '.agent-instructions/CLAUDE.static.md',
]);

export const GENERATED_GROUP_FILES: readonly string[] = Object.freeze([
  'CLAUDE.md',
  '.claude-shared.md',
  '.agent-instructions/CLAUDE.md',
  '.agent-instructions/.claude-shared.md',
]);

export interface AllowlistDecision {
  allowed: boolean;
  reason: string;
}

export function classifyInstructionPath(
  relativePath: string,
  approvedExtras: readonly string[] = [],
): AllowlistDecision {
  if (GROUP_INSTRUCTION_FILES.includes(relativePath)) {
    return { allowed: true, reason: 'standing group instruction file' };
  }
  if (approvedExtras.includes(relativePath)) {
    return { allowed: true, reason: 'operator-approved long-term text' };
  }
  if (GENERATED_GROUP_FILES.includes(relativePath)) {
    return { allowed: false, reason: 'regenerated on every spawn; a history of it would track the generator' };
  }
  return { allowed: false, reason: 'not a declared long-term instruction file' };
}
