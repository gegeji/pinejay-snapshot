import type { WordDailyItem } from './sample.js';

export interface FormattedItem extends WordDailyItem {
  example: string;
  exampleSource: string;
}

const MAX_MESSAGE_LEN = 3500;
const TITLE = '📚 每日词组';

function plain(s: string): string {
  return s
    .replace(/[*_`[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function ipaSegment(raw: string): string {
  const stripped = plain(raw.replace(/^\/+|\/+$/g, ''));
  return stripped && /[^\p{ASCII}]/u.test(stripped) ? `/${stripped}/` : '';
}

function renderItem(item: FormattedItem, n: number): string {
  const ipa = ipaSegment(item.ipa);
  const head = ipa ? `**${plain(item.headword)}** ${ipa}` : `**${plain(item.headword)}**`;
  const rewrite = item.simpleRewrite ? ` ≈ ${plain(item.simpleRewrite)}` : '';
  const lines = [`${n}. ${head}${rewrite}`];
  if (item.explanation) lines.push('', `   ${plain(item.explanation)}`);
  if (item.example) {
    const src = item.exampleSource ? ` — ${plain(item.exampleSource)}` : '';
    lines.push('', `   "${plain(item.example)}"${src}`);
  }
  return lines.join('\n');
}

export function formatWordDaily(items: FormattedItem[], opts: { date: string }): string[] {
  if (items.length === 0) return [];

  const blocks = items.map((it, i) => renderItem(it, i + 1));
  const messages: string[] = [];
  let current = `**${TITLE}，${opts.date}**`;
  let hasBlock = false;

  for (const block of blocks) {
    const candidate = `${current}\n\n${block}`;
    if (candidate.length > MAX_MESSAGE_LEN && hasBlock) {
      messages.push(current);
      current = block;
    } else {
      current = candidate;
    }
    hasBlock = true;
  }
  messages.push(current);
  return messages;
}
