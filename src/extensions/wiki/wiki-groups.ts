export const WIKI_GROUPS_SETTING = 'NANOCLAW_WIKI_GROUPS';

export interface WikiGroupRules {
  readonly ids: ReadonlySet<string>;
  readonly has: (agentGroupId: string) => boolean;
}

interface Pattern {
  readonly ids: Set<string>;
  readonly prefixes: string[];
}

function matches(pattern: Pattern, agentGroupId: string): boolean {
  return pattern.ids.has(agentGroupId) || pattern.prefixes.some((prefix) => agentGroupId.startsWith(prefix));
}

function add(pattern: Pattern, item: string, allowEveryGroup: boolean): void {
  if (item.endsWith('*')) {
    const prefix = item.slice(0, -1);
    if (prefix || allowEveryGroup) pattern.prefixes.push(prefix);
  } else if (item) {
    pattern.ids.add(item);
  }
}

export function parseWikiGroups(value: string | undefined): WikiGroupRules {
  const include: Pattern = { ids: new Set(), prefixes: [] };
  const exclude: Pattern = { ids: new Set(), prefixes: [] };
  for (const part of (value ?? '').split(',')) {
    const item = part.trim();
    if (item.startsWith('-')) add(exclude, item.slice(1).trim(), true);
    else add(include, item, false);
  }
  const has = (agentGroupId: string) => matches(include, agentGroupId) && !matches(exclude, agentGroupId);
  return { ids: new Set([...include.ids].filter(has)), has };
}

export type WikiGroups = () => WikiGroupRules;

export function wikiGroupsFrom(settings: { get(key: string): string | undefined }): WikiGroups {
  return () => parseWikiGroups(settings.get(WIKI_GROUPS_SETTING));
}

export const WIKI_PAGE_READER_GROUP_IDS: readonly string[] = ['chronicle_agent', 'chronicle_web_agent'];

export function isWikiPageReader(agentGroupId: string): boolean {
  return WIKI_PAGE_READER_GROUP_IDS.includes(agentGroupId);
}
