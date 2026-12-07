import type { AgentGroup } from '../types.js';

export interface InstructionFragmentContribution {
  readonly name: string;
  readonly render: (group: AgentGroup) => string | null;
}
