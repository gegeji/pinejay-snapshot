import type { EmailItem } from './queries.js';

export type EmailDigestSuppressionReason = 'expired_event' | 'duplicate_notice';

export interface EmailDigestSuppression {
  id: number;
  subject: string;
  reason: EmailDigestSuppressionReason;
  detail: string;
}

export interface EmailDigestHint {
  kind: 'citation_direction_impossible' | 'paper_duplicate' | 'expired_deadline_candidate' | 'possible_duplicate';
  severity: 'block' | 'warn' | 'info';
  message: string;
  evidence?: string;
}

export interface EmailDigestBacklog {
  isBacklog: boolean;
  count: number;
  oldestReceivedAt: string | null;
  oldestAgeDays: number;
}

export interface EmailDigestPreprocessResult {
  deliverableRows: EmailItem[];
  suppressed: EmailDigestSuppression[];
  hintsByEmailId: Map<number, EmailDigestHint[]>;
  backlog: EmailDigestBacklog;
  duplicateGroups: number[][];
}

export const STALE_BACKLOG_MS = 72 * 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function backlogBannerLine(oldestAgeDays: number): string {
  return `⚠️ 积压补发 · 最早收于 ${oldestAgeDays} 天前 · 部分内容可能已过期`;
}

export function computeBacklogFromReceived(
  receivedAts: Array<string | null | undefined>,
  now: Date,
): EmailDigestBacklog {
  let oldest: number | null = null;
  let oldestIso: string | null = null;
  let count = 0;
  for (const iso of receivedAts) {
    if (!iso) continue;
    const received = Date.parse(iso);
    if (Number.isNaN(received)) continue;
    if (now.getTime() - received > STALE_BACKLOG_MS) {
      count += 1;
      if (oldest === null || received < oldest) {
        oldest = received;
        oldestIso = iso;
      }
    }
  }
  const oldestAgeDays = oldest === null ? 0 : Math.floor((now.getTime() - oldest) / MS_PER_DAY);
  return { isBacklog: count > 0, count, oldestReceivedAt: oldestIso, oldestAgeDays };
}

interface CitationWork {
  title: string;
  year: number;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

export function preprocessEmailDigestRows(rows: EmailItem[], now: Date): EmailDigestPreprocessResult {
  const suppressed: EmailDigestSuppression[] = [];
  const deliverableRows: EmailItem[] = [];
  const hintsByEmailId = new Map<number, EmailDigestHint[]>();
  const seenNoticeKeys = new Map<string, EmailItem>();
  const paperTitleOwners = new Map<string, number[]>();

  for (const row of rows) {
    for (const title of extractPaperTitles(row.body)) {
      const key = normalizeTitle(title);
      const owners = paperTitleOwners.get(key) ?? [];
      owners.push(row.id);
      paperTitleOwners.set(key, owners);
    }
  }

  for (const [titleKey, owners] of paperTitleOwners) {
    if (owners.length <= 1) continue;
    const message = `同一论文标题出现在 ${owners.length} 封学术 alert 中，摘要必须合并为一张 paper card。`;
    for (const id of owners) {
      pushHint(hintsByEmailId, id, {
        kind: 'paper_duplicate',
        severity: 'info',
        message,
        evidence: titleKey,
      });
    }
  }

  for (const row of rows) {
    for (const hint of analyzeEmailDigestHints(row, now)) {
      pushHint(hintsByEmailId, row.id, hint);
    }

    const expired = expiredEventSuppression(row, now);
    if (expired) {
      suppressed.push(expired);
      continue;
    }

    const duplicateKey = duplicateNoticeKey(row);
    if (duplicateKey) {
      const first = seenNoticeKeys.get(duplicateKey);
      if (first) {
        suppressed.push({
          id: row.id,
          subject: row.subject,
          reason: 'duplicate_notice',
          detail: `重复通知，已保留 email_items.id=${first.id}。`,
        });
        continue;
      }
      seenNoticeKeys.set(duplicateKey, row);
    }

    deliverableRows.push(row);
  }

  const duplicateGroups = possibleDuplicateGroups(deliverableRows);
  for (const group of duplicateGroups)
    for (const id of group)
      pushHint(hintsByEmailId, id, {
        kind: 'possible_duplicate',
        severity: 'info',
        message: `可能与 ${group
          .filter((other) => other !== id)
          .map((other) => `#${other}`)
          .join(
            '、',
          )} 是同一封邮件（不同账号收到，发件人和主题相同，时间相近）。确认是同一封时用 merged 并入其中一封，并写一句理由；不是同一封就分别处理。`,
      });
  return {
    deliverableRows,
    suppressed,
    hintsByEmailId,
    backlog: computeBacklog(deliverableRows, now),
    duplicateGroups,
  };
}

const POSSIBLE_DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
function forwardedSubjectKey(subject: string): string {
  return subject
    .replace(/^\s*((fwd?|fw|转发|轉寄|转寄)\s*[:：]\s*)+/iu, '')
    .trim()
    .toLowerCase();
}
export function possibleDuplicateGroups(rows: EmailItem[]): number[][] {
  const byKey = new Map<string, EmailItem[]>();
  for (const row of rows) {
    const key = `${row.from_email.toLowerCase()}\u0000${forwardedSubjectKey(row.subject)}`;
    byKey.set(key, [...(byKey.get(key) ?? []), row]);
  }
  const groups: EmailItem[][] = [];
  for (const candidates of byKey.values()) {
    const open: EmailItem[][] = [];
    for (const row of [...candidates].sort((a, b) => Date.parse(a.received_at) - Date.parse(b.received_at))) {
      const group = open.find(
        (candidate) =>
          Date.parse(row.received_at) - Date.parse(candidate[0].received_at) <= POSSIBLE_DUPLICATE_WINDOW_MS &&
          !candidate.some((member) => member.account === row.account),
      );
      if (group) group.push(row);
      else open.push([row]);
    }
    groups.push(...open.filter((group) => group.length > 1));
  }
  return groups.map((group) => group.map((member) => member.id));
}

function computeBacklog(rows: EmailItem[], now: Date): EmailDigestBacklog {
  return computeBacklogFromReceived(
    rows.map((row) => row.received_at),
    now,
  );
}

export function analyzeEmailDigestHints(row: EmailItem, now: Date = new Date()): EmailDigestHint[] {
  const hints: EmailDigestHint[] = [];
  const citationHint = citationDirectionHint(row);
  if (citationHint) hints.push(citationHint);

  if (looksLikeDeadline(row) && !expiredEventSuppression(row, now)) {
    const dates = extractCalendarDates(`${row.subject}\n${row.body}`, now);
    const expiredDates = dates.filter((date) => endOfLocalDay(date).getTime() < now.getTime());
    if (expiredDates.length > 0) {
      hints.push({
        kind: 'expired_deadline_candidate',
        severity: 'warn',
        message: '邮件包含已过截止日期。摘要必须明确说“可能已过期/需复核”，不要写成新的未来提醒。',
        evidence: expiredDates.map(formatDate).join(', '),
      });
    }
  }

  return hints;
}

export function formatDigestPreprocessContext(result: EmailDigestPreprocessResult): string {
  const lines: string[] = [];
  if (result.backlog.isBacklog) {
    lines.push(
      'Backlog catch-up: this batch drains mail that was received long before the current digest window ' +
        `(oldest ${result.backlog.oldestAgeDays} 天前, ${result.backlog.count} 封过期积压). ` +
        `Open the rendered digest with a prominent banner line exactly like "${backlogBannerLine(result.backlog.oldestAgeDays)}", ` +
        'and mark any time-bound item (事件/截止/报名) as 可能已过期/需复核 rather than phrasing it as a fresh future reminder.',
    );
  }
  if (result.suppressed.length > 0) {
    lines.push('Host-side suppressed email rows, do not resurrect these as pushed items:');
    for (const item of result.suppressed) {
      lines.push(`- #${item.id} ${item.reason}: ${item.subject} (${item.detail})`);
    }
  }

  const hinted = [...result.hintsByEmailId.entries()].filter(([, hints]) => hints.length > 0);
  if (hinted.length > 0) {
    lines.push('Host-side digest hints, treat block hints as hard constraints:');
    for (const [id, hints] of hinted) {
      for (const hint of hints) {
        lines.push(
          `- #${id} [${hint.severity}] ${hint.kind}: ${hint.message}${hint.evidence ? ` Evidence: ${hint.evidence}` : ''}`,
        );
      }
    }
  }
  return lines.join('\n');
}

function expiredEventSuppression(row: EmailItem, now: Date): EmailDigestSuppression | null {
  if (!looksLikeEventNotice(row)) return null;
  const dates = extractCalendarDates(`${row.subject}\n${row.body}`, now);
  if (dates.length === 0) return null;
  const latest = dates.reduce((max, date) => (date.getTime() > max.getTime() ? date : max), dates[0]!);
  if (endOfLocalDay(latest).getTime() >= now.getTime()) return null;
  return {
    id: row.id,
    subject: row.subject,
    reason: 'expired_event',
    detail: `事件日期 ${formatDate(latest)} 早于 digest 时间 ${formatDate(now)}。`,
  };
}

function duplicateNoticeKey(row: EmailItem): string | null {
  const text = `${row.subject}\n${row.body}`;
  const issue = text.match(/\b([A-Z][A-Z0-9]+-\d+)\b/);
  if (issue) {
    const version = text.match(/(?:fix version|version|版本)[^\d]*(\d+\.\d+(?:\.\d+)?)/i);
    return `issue:${issue[1]!.toUpperCase()}:${version?.[1] ?? normalizeSubject(row.subject)}`;
  }
  if (/youtrack/i.test(row.from_email) || /youtrack/i.test(row.subject)) {
    return `youtrack:${normalizeSubject(row.subject)}`;
  }
  return null;
}

function citationDirectionHint(row: EmailItem): EmailDigestHint | null {
  const text = `${row.subject}\n${row.body}`;
  if (!/(citation|cited|cites|引用|被引)/i.test(text)) return null;

  const works = extractCitationWorks(text);
  if (works.length < 2) return null;

  const cited = chooseCitedWork(row.subject, works);
  if (!cited) return null;
  const impossible = works.find(
    (work) => normalizeTitle(work.title) !== normalizeTitle(cited.title) && work.year < cited.year,
  );
  if (!impossible) return null;

  return {
    kind: 'citation_direction_impossible',
    severity: 'block',
    message: `引用方向不成立：${impossible.year} 年论文不能作为 ${cited.year} 年论文的新增引用来源。不要把它报告为 confirmed citation。`,
    evidence: `被引候选: ${cited.title} (${cited.year}); 异常候选: ${impossible.title} (${impossible.year})`,
  };
}

function chooseCitedWork(subject: string, works: CitationWork[]): CitationWork | null {
  const subjectKey = normalizeTitle(subject);
  const subjectMatch = works.find((work) => subjectKey.includes(normalizeTitle(work.title)));
  if (subjectMatch) return subjectMatch;
  return works.reduce((best, work) => (work.year > best.year ? work : best), works[0] ?? null);
}

function extractCitationWorks(text: string): CitationWork[] {
  const works: CitationWork[] = [];
  for (const match of text.matchAll(/《([^》]{8,180})》[^\n]{0,120}?\b(20\d{2}|19\d{2})\b/g)) {
    works.push({ title: cleanTitle(match[1]!), year: Number(match[2]) });
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const titleLine = stripPaperTitlePrefix(line);
    if (!looksLikePaperTitle(titleLine)) continue;
    const window = lines.slice(i, i + 3).join(' ');
    const year = window.match(/\b(20\d{2}|19\d{2})\b/);
    if (year) works.push({ title: cleanTitle(titleLine), year: Number(year[1]) });
  }

  const byKey = new Map<string, CitationWork>();
  for (const work of works) {
    byKey.set(`${normalizeTitle(work.title)}:${work.year}`, work);
  }
  return [...byKey.values()];
}

function extractPaperTitles(body: string): string[] {
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const titles: string[] = [];
  for (const line of lines) {
    const cleaned = stripPaperTitlePrefix(line);
    if (looksLikePaperTitle(cleaned)) titles.push(cleanTitle(cleaned));
  }
  return titles;
}

function stripPaperTitlePrefix(line: string): string {
  return line
    .replace(/^\[PDF\]\s*/i, '')
    .replace(/^Title:\s*/i, '')
    .trim();
}

function extractCalendarDates(text: string, now: Date): Date[] {
  const year = now.getFullYear();
  const dates: Date[] = [];
  for (const match of text.matchAll(/(?:(20\d{2})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日?/g)) {
    dates.push(new Date(Number(match[1] ?? year), Number(match[2]) - 1, Number(match[3])));
  }
  for (const match of text.matchAll(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:,\s*(20\d{2}))?\b/gi,
  )) {
    const month = MONTHS[match[1]!.toLowerCase()];
    if (month) dates.push(new Date(Number(match[3] ?? year), month - 1, Number(match[2])));
  }
  return dates.filter((date) => !Number.isNaN(date.getTime()));
}

function looksLikeEventNotice(row: EmailItem): boolean {
  const text = `${row.from_name ?? ''} ${row.from_email} ${row.subject} ${row.body}`.toLowerCase();
  return /facility|campus facility|daily event alert|seminar|workshop|webinar|colloquium|symposium|invitation|\binvite\b|\brsvp\b|registration|defen[cs]e|消防|宿舍|活动|讲座|答辩|测试|报名|邀请|出席|参加/.test(
    text,
  );
}

function looksLikeDeadline(row: EmailItem): boolean {
  const text = `${row.subject}\n${row.body}`.toLowerCase();
  return /deadline|due|submit|proposal|survey|截止|提交|考试|pqe|tpe/.test(text);
}

function looksLikePaperTitle(value: string): boolean {
  if (value.length < 8 || value.length > 220) return false;
  if (/^(authors?|abstract|google scholar|view alert|cancel alert|列出快讯|取消快讯)[:：]?/i.test(value)) return false;
  return (
    /[A-Za-z]/.test(value) &&
    /\b(vector|search|ann|anns|hnsw|ivf|quantization|database|graph|embedding|retrieval|gpu|memory|index|similarity|agent)\b/i.test(
      value,
    )
  );
}

function cleanTitle(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .replace(/[。.!?;；]+$/, '')
    .trim();
}

function normalizeTitle(value: string): string {
  return cleanTitle(value)
    .toLowerCase()
    .replace(/^\[pdf\]\s*/i, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

function normalizeSubject(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function endOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
}

function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function pushHint(map: Map<number, EmailDigestHint[]>, id: number, hint: EmailDigestHint): void {
  const existing = map.get(id) ?? [];
  existing.push(hint);
  map.set(id, existing);
}
