import { Converter } from 'opencc-js';

const t2s = Converter({ from: 't', to: 'cn' });

export function normalizeHan(text: string): string {
  if (!text) return text;
  return t2s(text);
}

export function foldedAliasAdditions(canonicalName: string, displayName: string, existingAliases: string[]): string[] {
  const present = new Set<string>([canonicalName, displayName, ...existingAliases]);
  const additions: string[] = [];
  for (const name of [canonicalName, displayName, ...existingAliases]) {
    if (!name) continue;
    const folded = normalizeHan(name);
    if (folded && folded !== name && !present.has(folded)) {
      additions.push(folded);
      present.add(folded);
    }
  }
  return additions;
}
