export type SelectableChannel = {
  index: number;
  name: string;
  id: string;
};

export type SelectorResolution<T extends SelectableChannel> =
  | { kind: 'match'; channel: T }
  | { kind: 'ambiguous'; candidates: T[] }
  | { kind: 'index_out_of_range'; index: number; total: number }
  | { kind: 'not_found'; suggestions: T[] };

export const MAX_SUGGESTIONS = 5;
export const MAX_SUGGESTION_QUERY_LENGTH = 100;
const MIN_EDIT_DISTANCE_QUERY_LENGTH = 2;

const MIDDLE_DOTS = /[•‧∙⋅・･]/gu;

function looseName(value: string): string {
  return value.normalize('NFKC').replace(MIDDLE_DOTS, '·').replace(/\s+/gu, ' ').trim().toLowerCase();
}

function compactName(value: string): string {
  return looseName(value).replace(/ /g, '');
}

function editDistance(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
    }
    previous = current;
  }
  return previous[right.length]!;
}

function pickUnique<T extends SelectableChannel>(matches: T[]): SelectorResolution<T> | null {
  if (matches.length === 1) return { kind: 'match', channel: matches[0]! };
  if (matches.length > 1) return { kind: 'ambiguous', candidates: matches };
  return null;
}

function byIndex<T extends SelectableChannel>(index: number, channels: T[]): SelectorResolution<T> {
  const channel = channels.find((c) => c.index === index);
  return channel ? { kind: 'match', channel } : { kind: 'index_out_of_range', index, total: channels.length };
}

export function suggestChannels<T extends SelectableChannel>(query: string, channels: T[]): T[] {
  const q = compactName(query);
  const queryLength = Array.from(q).length;
  if (queryLength === 0 || queryLength > MAX_SUGGESTION_QUERY_LENGTH) return [];
  const scored: { channel: T; rank: number; distance: number }[] = [];
  for (const channel of channels) {
    const name = compactName(channel.name);
    if (name === '') continue;
    if (name.includes(q) || q.includes(name)) {
      scored.push({ channel, rank: 0, distance: Math.abs(name.length - q.length) });
      continue;
    }
    if (queryLength < MIN_EDIT_DISTANCE_QUERY_LENGTH) continue;
    const distance = editDistance(q, name);
    const longest = Math.max(queryLength, Array.from(name).length);
    if (distance <= Math.max(1, Math.floor(longest * 0.4))) scored.push({ channel, rank: 1, distance });
  }
  scored.sort((a, b) => a.rank - b.rank || a.distance - b.distance || a.channel.index - b.channel.index);
  return scored.slice(0, MAX_SUGGESTIONS).map((s) => s.channel);
}

export function resolveChannelSelector<T extends SelectableChannel>(raw: string, channels: T[]): SelectorResolution<T> {
  const query = raw.trim();
  const numeric = query.normalize('NFKC').trim();

  const explicitIndex = /^#\s*(\d+)$/.exec(numeric);
  if (explicitIndex) return byIndex(Number(explicitIndex[1]), channels);

  const exact = pickUnique(channels.filter((c) => c.name === query));
  if (exact) return exact;

  const loose = looseName(query);
  const looseHit = pickUnique(channels.filter((c) => looseName(c.name) === loose));
  if (looseHit) return looseHit;

  const compact = compactName(query);
  if (compact !== '') {
    const compactHit = pickUnique(channels.filter((c) => compactName(c.name) === compact));
    if (compactHit) return compactHit;
  }

  if (/^\d+$/.test(numeric)) return byIndex(Number(numeric), channels);

  return { kind: 'not_found', suggestions: suggestChannels(query, channels) };
}
