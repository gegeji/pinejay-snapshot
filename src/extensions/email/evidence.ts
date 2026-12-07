import type { EmailItem } from './queries.js';

export function emailReadableSource(row: Pick<EmailItem, 'subject' | 'body'>): { subject: string; body: string } {
  return { subject: row.subject, body: row.body };
}

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function normalizeEvidenceText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/\\[nrt]/g, '\n')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
      if (name[0] === '#') {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
      }
      return HTML_ENTITIES[name.toLowerCase()] ?? entity;
    })
    .replace(/\u034f|[\u00ad\u180e\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ')
    .replace(/[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g, '-')
    .replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"')
    .replace(/<\s*(?:https?:\/\/|mailto:)[^>\s]*\s*>/gi, ' ')
    .replace(/\[\s*(?:https?:\/\/|mailto:)[^\]\s]*\s*\]/gi, ' ')
    .replace(/\(\s*(?:https?:\/\/|mailto:)[^)\s]*\s*\)/gi, ' ')
    .replace(/(^|\n)[ \t]*\d{1,2}[.)][ \t]+/g, '$1')
    .replace(/(^|\s)[-*\u2022\u00b7\u25aa\u25e6](?=\s|$)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function evidenceMatchKey(value: string): string {
  return normalizeEvidenceText(value).replace(/ /g, '').toLowerCase();
}

export function isNoAction(action: string): boolean {
  return action.trim().startsWith('无需处理');
}

export type EvidenceProblem = 'missing-evidence' | 'empty-quote' | 'quote-not-in-source' | 'missing-field-evidence';

export interface EvidenceIssue {
  email_id: number;
  problem: EvidenceProblem;
  index?: number;
  field?: string;
  quote?: string;
}

interface EvidenceSummary {
  email_id: number;
  status: string;
  action?: string;
  deadline?: string | null;
  merged_into?: number;
  evidence?: Array<{ field: string; quote: string }>;
  host_withheld?: true;
}

export function findEmailEvidenceIssues(
  rows: Array<Pick<EmailItem, 'id' | 'subject' | 'body'>>,
  summaries: EvidenceSummary[],
): EvidenceIssue[] {
  const normalizedSources = new Map<number, string>();
  const sourceText = (id: number): string => {
    let text = normalizedSources.get(id);
    if (text === undefined) {
      const row = rows.find((candidate) => candidate.id === id);
      const source = row ? emailReadableSource(row) : { subject: '', body: '' };
      text = evidenceMatchKey(`${source.subject}\n${source.body}`);
      normalizedSources.set(id, text);
    }
    return text;
  };
  const issues: EvidenceIssue[] = [];
  for (const summary of summaries) {
    if (summary.status !== 'displayed' || summary.host_withheld) continue;
    const sourceIds = [
      summary.email_id,
      ...summaries
        .filter((entry) => entry.status === 'merged' && entry.merged_into === summary.email_id)
        .map((entry) => entry.email_id),
    ];
    const evidence = Array.isArray(summary.evidence) ? summary.evidence : [];
    if (!evidence.length) {
      issues.push({ email_id: summary.email_id, problem: 'missing-evidence' });
      continue;
    }
    evidence.forEach((entry, index) => {
      const quote = typeof entry?.quote === 'string' ? evidenceMatchKey(entry.quote) : '';
      if (!quote) issues.push({ email_id: summary.email_id, problem: 'empty-quote', index, field: entry?.field });
      else if (!sourceIds.some((id) => sourceText(id).includes(quote)))
        issues.push({
          email_id: summary.email_id,
          problem: 'quote-not-in-source',
          index,
          field: entry.field,
          quote: entry.quote,
        });
    });
    for (const field of [
      'summary',
      ...(summary.action && !isNoAction(summary.action) ? ['action'] : []),
      ...(summary.deadline ? ['deadline'] : []),
    ]) {
      if (!evidence.some((entry) => entry?.field === field))
        issues.push({ email_id: summary.email_id, problem: 'missing-field-evidence', field });
    }
  }
  return issues;
}

export function describeEvidenceIssue(issue: EvidenceIssue): string {
  const where = `email ${issue.email_id}`;
  switch (issue.problem) {
    case 'missing-evidence':
      return `${where}: displayed summary has no evidence quotes`;
    case 'empty-quote':
      return `${where}: evidence[${issue.index}] (${issue.field ?? '?'}) has an empty quote`;
    case 'missing-field-evidence':
      return `${where}: ${issue.field} needs its own evidence quote`;
    case 'quote-not-in-source':
      return `${where}: evidence[${issue.index}] (${issue.field}) is not in the saved source of this email or the emails merged into it: "${(issue.quote ?? '').slice(0, 160)}"`;
  }
}
