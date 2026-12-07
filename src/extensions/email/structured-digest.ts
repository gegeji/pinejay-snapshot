import type { EmailItem } from './queries.js';
import { readingBold, readingPlainValue, type ReadingDocument } from '../../shared/util/reading-navigation.js';
import { describeEvidenceIssue, findEmailEvidenceIssues, type EvidenceIssue } from './evidence.js';
import { emailHost } from './host-context.js';

export interface EmailPaperSummary {
  title: string;
  authors?: string;
  identifier?: string;
  url?: string;
  contribution: string;
}
export interface EmailSummary {
  email_id: number;
  status: 'displayed' | 'merged' | 'ignored' | 'pending';
  category?: 'action' | 'information' | 'research';
  title?: string;
  reason?: string;
  summary?: string;
  action?: string;
  deadline?: string | null;
  papers?: EmailPaperSummary[];
  merged_into?: number;
  evidence?: Array<{ field: 'summary' | 'reason' | 'action' | 'deadline'; quote: string }>;
  host_withheld?: true;
}
export class EmailDigestValidationError extends Error {
  readonly issues: EvidenceIssue[];
  constructor(message: string, issues: EvidenceIssue[] = []) {
    super(message);
    this.name = 'EmailDigestValidationError';
    this.issues = issues;
  }
}

export class EmailDigestAlreadyDisposedError extends EmailDigestValidationError {
  constructor() {
    super('Every email in item_ids was already summarized, suppressed or skipped');
    this.name = 'EmailDigestAlreadyDisposedError';
  }
}

export function validateEmailCoverageStructure(rows: EmailItem[], summaries: EmailSummary[]): void {
  const ids = new Set(rows.map((row) => row.id));
  if (
    summaries.some((summary) => !summary || typeof summary !== 'object') ||
    summaries.length !== rows.length ||
    new Set(summaries.map((summary) => summary.email_id)).size !== ids.size ||
    summaries.some((summary) => !ids.has(summary.email_id))
  )
    throw new EmailDigestValidationError('Every email requires exactly one source coverage record');
  for (const summary of summaries) {
    if (summary.status === 'displayed' && summary.title?.trim() === summary.summary?.trim())
      throw new EmailDigestValidationError('Email summary must add substantive content beyond its title');
    if (summary.evidence !== undefined && !Array.isArray(summary.evidence))
      throw new EmailDigestValidationError('Email evidence must be a list of quotes');
    if (!['displayed', 'merged', 'ignored', 'pending'].includes(summary.status))
      throw new EmailDigestValidationError('Invalid email coverage status');
    if (
      summary.status === 'displayed' &&
      (!summary.title?.trim() ||
        !summary.summary?.trim() ||
        !['action', 'information', 'research'].includes(summary.category ?? '') ||
        !summary.action?.trim() ||
        !summary.reason?.trim())
    )
      throw new EmailDigestValidationError('Email summary requires title, content, reason and action');
    if ((summary.status === 'ignored' || summary.status === 'pending') && !summary.reason?.trim())
      throw new EmailDigestValidationError('Omission or incomplete reading requires an explanation');
    if (
      summary.status === 'merged' &&
      !summaries.some((target) => target.email_id === summary.merged_into && target.status === 'displayed')
    )
      throw new EmailDigestValidationError('Merged email must refer to a displayed source');
    if (
      summary.papers?.some(
        (paper) =>
          !paper.title?.trim() || !paper.contribution?.trim() || (paper.url && !/^https?:\/\//.test(paper.url)),
      )
    )
      throw new EmailDigestValidationError('Invalid research paper summary');
  }
}
export function validateEmailCoverage(rows: EmailItem[], summaries: EmailSummary[]): void {
  validateEmailCoverageStructure(rows, summaries);
  const issues = findEmailEvidenceIssues(rows, summaries);
  if (issues.length)
    throw new EmailDigestValidationError(
      `Email summary evidence must quote its saved source: ${issues.map(describeEvidenceIssue).join('; ')}`,
      issues,
    );
}
export function downgradeUnsupportedSummaries(summaries: EmailSummary[], issues: EvidenceIssue[]): EmailSummary[] {
  const failed = new Set(issues.map((issue) => issue.email_id));
  if (!failed.size) return summaries;
  return summaries.map((entry) => {
    if (entry.status === 'displayed' && failed.has(entry.email_id))
      return pendingFor(entry, '摘要依据未能在保存的原文中找到，等待重新整理');
    if (entry.status === 'merged' && entry.merged_into !== undefined && failed.has(entry.merged_into))
      return pendingFor(entry, `合并目标邮件 ${entry.merged_into} 的摘要依据未通过核对，等待重新整理`);
    return entry;
  });
}
function pendingFor(entry: EmailSummary, reason: string): EmailSummary {
  return { email_id: entry.email_id, status: 'pending', reason };
}
const categories = { action: '待处理', information: '值得了解', research: '研究更新' };
const categoryIcons = { action: '📌', information: '📰', research: '📚' };
const field = (label: string, value: string): string => `${readingBold(`${label}：`)} ${readingPlainValue(value)}`;
export function emailLocalTime(iso: string, timezone = emailHost.get().timezone): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}
export interface EmailWindowDocumentOptions {
  title: string;
  periodStart?: string;
  suppressed: Array<{ row: EmailItem; reason: string }>;
}
const categoryOrder = ['action', 'information', 'research'] as const;
export function buildStructuredEmailDocument(
  id: string,
  rows: EmailItem[],
  summaries: EmailSummary[],
  window?: EmailWindowDocumentOptions,
): ReadingDocument {
  validateEmailCoverage(rows, summaries);
  const categoryRank = (row: EmailItem): number =>
    window ? categoryOrder.indexOf(summaries.find((entry) => entry.email_id === row.id)?.category ?? 'information') : 0;
  const ordered = [...rows].sort(
    (a, b) => categoryRank(a) - categoryRank(b) || a.received_at.localeCompare(b.received_at) || a.id - b.id,
  );
  const displayed = ordered.filter(
    (row) => summaries.find((entry) => entry.email_id === row.id)?.status === 'displayed',
  );
  const items = displayed.map((row, index) => {
    const entry = summaries.find((summary) => summary.email_id === row.id)!;
    const merged = summaries
      .filter((summary) => summary.status === 'merged' && summary.merged_into === row.id)
      .map((summary) => summary.email_id);
    const title = readingPlainValue(entry.title!);
    const lines = [
      field('发件人', `${row.from_name ? `${row.from_name} ` : ''}<${row.from_email}>`),
      field('时间', emailLocalTime(row.received_at)),
      ...(!entry.host_withheld && row.subject.trim() !== title.trim() ? [field('原主题', row.subject)] : []),
      field('重要原因', entry.reason!),
      field('内容摘要', entry.summary!),
      field('需要处理', entry.action!),
      field('期限', entry.deadline?.trim() || '原邮件未注明。'),
      ...(merged.length
        ? [
            field(
              '合并来源',
              rows
                .filter((source) => merged.includes(source.id))
                .map((source) => `${source.from_name || source.from_email} · ${source.subject}`)
                .join('；'),
            ),
          ]
        : []),
      ...(entry.papers?.length
        ? [
            readingBold('论文目录：'),
            ...entry.papers.map((paper, p) => `${p + 1}. ${readingPlainValue(paper.title)}`),
            '通过论文目录查看每篇贡献、作者与原文链接。',
          ]
        : []),
    ];
    return {
      id: String(row.id),
      ordinal: index + 1,
      title,
      label: `${categoryIcons[entry.category!]} ${categories[entry.category!]}`,
      metadata: { sender: row.from_email.toLowerCase(), category: entry.category! },
      body: lines.join('\n'),
      sourceIds: [row.id, ...merged],
      children: entry.papers?.map((paper) => ({
        title: readingPlainValue(paper.title),
        body: [
          paper.authors ? field('作者', paper.authors) : '',
          paper.identifier ? field('标识', paper.identifier) : '',
          readingPlainValue(paper.contribution),
          paper.url ?? '',
        ]
          .filter(Boolean)
          .join('\n'),
      })),
      original: entry.host_withheld
        ? [`发件人：${row.from_email}`, `收件时间：${emailLocalTime(row.received_at)}`].join('\n')
        : [row, ...ordered.filter((source) => merged.includes(source.id))]
            .map((source) =>
              [
                `发件人：${source.from_email}`,
                `主题：${source.subject}`,
                `收件时间：${emailLocalTime(source.received_at)}`,
                '',
                source.body,
              ].join('\n'),
            )
            .join('\n\n────────\n\n'),
    };
  });
  const counts = (category: EmailSummary['category']) =>
    summaries.filter((entry) => entry.status === 'displayed' && entry.category === category).length;
  const actionItems = items.filter(
    (item) => summaries.find((entry) => entry.email_id === Number(item.id))?.category === 'action',
  );
  if (window) return windowDocument(id, rows, summaries, items, window);
  return {
    id,
    title: '邮件摘要',
    textFormat: 'reader',
    items,
    overview: [
      `本批收到 ${rows.length} 封邮件：${categoryIcons.action} 待处理 ${counts('action')} 封，${categoryIcons.information} 值得了解 ${counts('information')} 封，${categoryIcons.research} 研究更新 ${counts('research')} 封。`,
      `显示 ${items.length} 项；合并 ${summaries.filter((entry) => entry.status === 'merged').length} 封，忽略 ${summaries.filter((entry) => entry.status === 'ignored').length} 封，待补读 ${summaries.filter((entry) => entry.status === 'pending').length} 封。`,
      ...(actionItems.length ? ['', readingBold(`${categoryIcons.action} 待处理`)] : []),
      ...actionItems.map((item) => `第 ${item.ordinal} 项 ${item.title}`),
    ].join('\n'),
  };
}
function windowDocument(
  id: string,
  rows: EmailItem[],
  summaries: EmailSummary[],
  items: ReadingDocument['items'],
  window: EmailWindowDocumentOptions,
): ReadingDocument {
  const entryOf = (emailId: number) => summaries.find((entry) => entry.email_id === emailId);
  const rowOf = (emailId: number) => rows.find((row) => row.id === emailId);
  const groups = categoryOrder.flatMap((category) => {
    const ordinals = items
      .filter((item) => entryOf(Number(item.id))?.category === category)
      .map((item) => item.ordinal);
    return ordinals.length
      ? [
          {
            label: `${categoryIcons[category]} ${categories[category]}`,
            start: Math.min(...ordinals),
            end: Math.max(...ordinals),
          },
        ]
      : [];
  });
  const ordinalOf = (emailId: number) => items.find((item) => item.id === String(emailId))?.ordinal;
  const leftOutLine = (row: EmailItem, reason: string): string =>
    `${readingBold(readingPlainValue(row.subject) || '（无主题）')}\n${readingPlainValue(row.from_name || row.from_email)} · ${readingPlainValue(reason)}`;
  const leftOut = [
    ...summaries
      .filter((entry) => entry.status !== 'displayed')
      .map((entry) => {
        const row = rowOf(entry.email_id)!;
        const reason =
          entry.status === 'merged'
            ? `并入第 ${ordinalOf(entry.merged_into!) ?? '?'} 项${entry.reason ? `：${entry.reason}` : ''}`
            : entry.status === 'pending'
              ? `待补读：${entry.reason ?? ''}`
              : `略过：${entry.reason ?? ''}`;
        return { row, reason };
      }),
    ...window.suppressed.map(({ row, reason }) => ({ row, reason: `预处理压制：${reason}` })),
  ].sort((a, b) => a.row.received_at.localeCompare(b.row.received_at) || a.row.id - b.row.id);
  const carriedOver = window.periodStart ? rows.filter((row) => row.received_at < window.periodStart!).length : 0;
  const counts = (category: EmailSummary['category']) =>
    summaries.filter((entry) => entry.status === 'displayed' && entry.category === category).length;
  const actionItems = items.filter((item) => entryOf(Number(item.id))?.category === 'action');
  return {
    id,
    title: window.title,
    textFormat: 'reader',
    overviewFirst: true,
    items,
    groups,
    appendix: { label: '🗂 略过清单', entries: leftOut.map(({ row, reason }) => leftOutLine(row, reason)) },
    overview: [
      `共收 ${rows.length + window.suppressed.length} 封：显示 ${items.length} 项，未显示 ${leftOut.length} 封。`,
      ...(carriedOver ? [`含上一时段补读 ${carriedOver} 封。`] : []),
      categoryOrder
        .map((category) => `${categoryIcons[category]} ${categories[category]} ${counts(category)}`)
        .join(' · '),
      ...(actionItems.length ? ['', readingBold(`${categoryIcons.action} 待处理`)] : []),
      ...actionItems.map((item) => `第 ${item.ordinal} 项 ${item.title}`),
    ].join('\n'),
  };
}
