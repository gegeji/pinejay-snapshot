import type { InstructionFragmentContribution } from '../../shared/contracts/instruction-fragment.js';
import type { AgentGroup } from '../../shared/types.js';

export const CHRONICLE_FACT_WRITES_FRAGMENT_NAME = 'chronicle-fact-writes';
export const CHRONICLE_FACT_WRITES_VERSION = 1;

const CHRONICLE_AGENT_GROUP_ID = 'chronicle_agent';

const CONTENT = `## Chronicle fact writes (v${CHRONICLE_FACT_WRITES_VERSION})

Record a fact about the user's life, people, places or events only with the \`chronicle_write\` tool. Chronicle is the one store for facts.

Never write a fact to \`AGENT_MEMORY.md\` or to any instruction file, and do not copy a Chronicle entry into them. They are loaded on every turn; a fact kept there duplicates Chronicle and goes stale. Read facts back with \`chronicle_query\`.
`;

export function renderChronicleFactWrites(group: Pick<AgentGroup, 'id'>): string | null {
  return group.id === CHRONICLE_AGENT_GROUP_ID ? CONTENT : null;
}

export const chronicleFactWritesFragment: InstructionFragmentContribution = {
  name: CHRONICLE_FACT_WRITES_FRAGMENT_NAME,
  render: renderChronicleFactWrites,
};
