export const ENTRY_READ_GROUPS_SETTING = 'NANOCLAW_ENTRY_READ_GROUPS';

export function parseEntryReadGroups(value: string | undefined): ReadonlySet<string> {
  const groups = new Set<string>();
  for (const part of (value ?? '').split(',')) {
    const id = part.trim();
    if (id) groups.add(id);
  }
  return groups;
}

export type EntryReadGroups = () => ReadonlySet<string>;

export function entryReadGroupsFrom(settings: { get(key: string): string | undefined }): EntryReadGroups {
  return () => parseEntryReadGroups(settings.get(ENTRY_READ_GROUPS_SETTING));
}
