import { parseWikiGroups, type WikiGroupRules } from '../wiki/wiki-groups.js';

export const WORDBANK_GROUPS_SETTING = 'NANOCLAW_WORDBANK_GROUPS';
export const DEFAULT_WORDBANK_GROUPS = 'qa_book_*';

export function parseWordbankGroups(value: string | undefined): WikiGroupRules {
  return parseWikiGroups(value === undefined ? DEFAULT_WORDBANK_GROUPS : value);
}

export type WordbankGroups = () => WikiGroupRules;

export function wordbankGroupsFrom(settings: { get(key: string): string | undefined }): WordbankGroups {
  return () => parseWordbankGroups(settings.get(WORDBANK_GROUPS_SETTING));
}
