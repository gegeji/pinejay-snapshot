import type { InstructionFragmentContribution } from '../../shared/contracts/instruction-fragment.js';
import type { AgentGroup } from '../../shared/types.js';
import { listSuggestions, type ReviewSuggestion, type SuggestionCategory } from './suggestions.js';

export const LEARNED_FRAGMENT_NAME = 'retrospective-learned';

const SECTIONS: ReadonlyArray<readonly [SuggestionCategory, string]> = [
  ['fact', 'Facts'],
  ['preference', 'Preferences'],
  ['behavior', 'Behavior'],
];

function line(entry: ReviewSuggestion): string {
  const body = entry.body.replace(/\s*\n\s*/g, ' ').trim();
  const scope = entry.scope.replace(/\s*\n\s*/g, ' ').trim();
  const source = entry.createdAt.slice(0, 10);
  return scope ? `- ${body} (scope: ${scope}; from ${source})` : `- ${body} (from ${source})`;
}

export function renderLearnedFragment(group: Pick<AgentGroup, 'id'>): string | null {
  const entries = listSuggestions(group.id, {
    statuses: ['active'],
    categories: SECTIONS.map(([category]) => category),
  });
  if (entries.length === 0) return null;
  const parts = [
    '## Confirmed learnings',
    '',
    'The user confirmed each entry below. Apply an entry only within its stated scope.',
  ];
  for (const [category, heading] of SECTIONS) {
    const lines = entries.filter((entry) => entry.category === category).map(line);
    if (lines.length === 0) continue;
    parts.push('', `### ${heading}`, '', ...lines);
  }
  return `${parts.join('\n')}\n`;
}

export const learnedInstructionFragment: InstructionFragmentContribution = {
  name: LEARNED_FRAGMENT_NAME,
  render: renderLearnedFragment,
};
