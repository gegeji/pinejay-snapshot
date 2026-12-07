import type Database from 'better-sqlite3';

import {
  formatDigestPreprocessContext,
  possibleDuplicateGroups,
  preprocessEmailDigestRows,
} from './digest-preprocess.js';
import { deliverEmailDigest } from './delivery.js';
import {
  markEmailsSuppressed,
  markUrgentEmailsPushed,
  selectEmailsByIds,
  selectPendingEmails,
  type EmailItem,
} from './queries.js';
import { explainUrgency, type UrgencyConfig } from './urgent.js';
import type { HostExtensionAPI } from '../../shared/contracts/host-extension.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { escapeRegExp } from '../../shared/util/regex.js';
import { saveUrgentBatch } from './urgent-reading.js';
import { EMAIL_DIGEST_AGENT_GROUP_ID } from './delivery-handler.js';
import { digestScreen } from './agent-reads.js';
import { readGateRecords } from './gate-store.js';
import { EMAIL_GATE_BODY_CHARS } from './gate.js';
import type { EmailSummary } from './structured-digest.js';
let hostApi: HostExtensionAPI<'agent'> | undefined;
export function bindEmailHostAPI(api: HostExtensionAPI<'agent'>): void {
  hostApi = api;
}

export interface EmailDigestDeps {
  logicalChannelId: string;
  deliver?: (logicalChannelId: string, text: string) => Promise<string | undefined>;
  enqueueDigestTask?: (request: EmailDigestTaskRequest) => Promise<string>;
  now?: Date;
  urgency?: UrgencyConfig;
  windowKey?: string;
}

export interface EmailAgentDigestResult {
  queued: number;
  taskId: string | undefined;
}

export interface UrgentEmailDigestResult {
  delivered: number;
  platformMessageId: string | undefined;
}

export interface EmailDigestTaskRequest {
  emailIds: number[];
  logicalChannelId: string;
  now: Date;
  digestContextMd?: string;
  windowKey?: string;
  batch?: { index: number; count: number };
}

const EMAIL_DIGEST_WINDOW_LIMIT = 25;
const EMAIL_DIGEST_WINDOW_MAX_BODY_BYTES = 1_500_000;
const EMAIL_DIGEST_BATCH_MINUTES = 20;
const EMAIL_DIGEST_WINDOW_MAX_MINUTES = 180;

const ACADEMIC_RESEARCH_KEYWORDS = [
  'approximate nearest neighbor search',
  'vector search',
  'vector quantization',
  'ANN search',
  'ANNS',
  'similarity search',
  'high-dimensional search',
  'HNSW',
  'IVF',
  'product quantization',
  'vector database',
  'vector index',
  'embedding search',
  'dense retrieval',
  'filter search',
];

export async function runEmailDigest(db: Database.Database, deps: EmailDigestDeps): Promise<EmailAgentDigestResult> {
  const now = deps.now ?? new Date();
  const windowKey = deps.windowKey ?? now.toISOString().slice(0, 13);
  const existing = db.prepare('SELECT * FROM email_digest_windows WHERE window_key=?').get(windowKey) as
    { email_ids_json: string; batch_count: number } | undefined;
  let batches: EmailItem[][];
  let contextMd: string | undefined;
  if (existing) {
    const ids = JSON.parse(existing.email_ids_json) as number[];
    const withheld = withheldIdsOfWindow(db, windowKey);
    const rows = selectEmailsByIds(db, ids).filter((row) => !withheld.has(row.id));
    batches = splitEmailDigestBatches(rows, possibleDuplicateGroups(rows));
  } else {
    const open = new Set(
      (
        db.prepare('SELECT email_ids_json FROM email_digest_windows WHERE finalized_at IS NULL').all() as Array<{
          email_ids_json: string;
        }>
      ).flatMap((window) => JSON.parse(window.email_ids_json) as number[]),
    );
    const candidates = selectPendingEmails(db, { limit: Number.MAX_SAFE_INTEGER }).filter(
      (row) => row.received_at <= now.toISOString() && !open.has(row.id),
    );
    const records = readGateRecords(
      db,
      candidates.map((row) => row.id),
    );
    const screens = new Map(candidates.map((row) => [row.id, digestScreen(records.get(row.id), row.received_at, now)]));
    const rows = candidates.filter((row) => screens.get(row.id) === 'normal');
    const withheld = candidates.filter((row) => ['suspicious', 'unscreened'].includes(screens.get(row.id)!));
    if (rows.length === 0 && withheld.length === 0) return { queued: 0, taskId: undefined };
    const preprocessed = preprocessEmailDigestRows(
      rows.map((row) => ({ ...row, body: row.body.slice(0, EMAIL_GATE_BODY_CHARS) })),
      now,
    );
    markEmailsSuppressed(db, preprocessed.suppressed, now.toISOString());
    if (preprocessed.deliverableRows.length === 0 && withheld.length === 0) return { queued: 0, taskId: undefined };
    const deliverableIds = new Set(preprocessed.deliverableRows.map((row) => row.id));
    const deliverableRows = rows.filter((row) => deliverableIds.has(row.id));
    batches = splitEmailDigestBatches(deliverableRows, preprocessed.duplicateGroups);
    contextMd = preprocessed.deliverableRows.length ? formatDigestPreprocessContext(preprocessed) : undefined;
    const previous = db.prepare('SELECT MAX(period_end) AS end FROM email_digest_windows').get() as {
      end: string | null;
    };
    db.prepare('INSERT INTO email_digest_windows VALUES (?,?,?,?,?,?,?,?,?,NULL)').run(
      windowKey,
      deps.logicalChannelId,
      previous.end,
      now.toISOString(),
      JSON.stringify([...deliverableRows, ...withheld].map((row) => row.id)),
      JSON.stringify(preprocessed.suppressed.map((entry) => entry.id)),
      batches.length,
      now.toISOString(),
      new Date(
        now.getTime() + Math.min(batches.length * EMAIL_DIGEST_BATCH_MINUTES, EMAIL_DIGEST_WINDOW_MAX_MINUTES) * 60_000,
      ).toISOString(),
    );
    if (withheld.length)
      db.prepare('INSERT INTO email_digest_batches VALUES (?,?,?,?)').run(
        `${WITHHELD_BATCH_PREFIX}${windowKey}`,
        windowKey,
        JSON.stringify(withheld.map((row) => withheldCoverage(row, screens.get(row.id)!))),
        now.toISOString(),
      );
  }
  let taskId: string | undefined;
  for (const [index, batch] of batches.entries())
    taskId = await (deps.enqueueDigestTask ?? enqueueEmailDigestTask)({
      emailIds: batch.map((row) => row.id),
      logicalChannelId: deps.logicalChannelId,
      now,
      digestContextMd: contextMd,
      windowKey,
      batch: { index: index + 1, count: batches.length },
    });
  return { queued: batches.reduce((sum, batch) => sum + batch.length, 0), taskId };
}

const WITHHELD_BATCH_PREFIX = 'mail-screen:';

function withheldIdsOfWindow(db: Database.Database, windowKey: string): Set<number> {
  const batch = db
    .prepare('SELECT coverage_json FROM email_digest_batches WHERE operation_id = ?')
    .get(`${WITHHELD_BATCH_PREFIX}${windowKey}`) as { coverage_json: string } | undefined;
  return new Set(batch ? (JSON.parse(batch.coverage_json) as EmailSummary[]).map((entry) => entry.email_id) : []);
}

function withheldCoverage(row: EmailItem, screen: string): EmailSummary {
  return {
    email_id: row.id,
    status: 'displayed',
    category: 'information',
    title: `${row.from_name || row.from_email} 的邮件未通过安全审查`,
    reason:
      screen === 'suspicious'
        ? '邮件安全审查判为可疑，正文没有交给摘要助手。'
        : '邮件安全审查没能完成，正文没有交给摘要助手。',
    summary: '请到邮箱查看原文。',
    action: '无需处理',
    deadline: null,
    host_withheld: true,
  };
}

export function splitEmailDigestBatches(rows: EmailItem[], groups: number[][] = []): EmailItem[][] {
  const groupOf = new Map(groups.flatMap((group) => group.map((id) => [id, group] as const)));
  const units: EmailItem[][] = [];
  const placed = new Set<number>();
  for (const row of rows) {
    if (placed.has(row.id)) continue;
    const members = (groupOf.get(row.id) ?? [row.id])
      .map((id) => rows.find((candidate) => candidate.id === id))
      .filter((member): member is EmailItem => Boolean(member));
    for (const member of members) placed.add(member.id);
    const bytes = members.reduce((sum, member) => sum + Buffer.byteLength(member.body ?? '', 'utf8'), 0);
    if (bytes > EMAIL_DIGEST_WINDOW_MAX_BODY_BYTES) units.push(...members.map((member) => [member]));
    else units.push(members);
  }
  const batches: EmailItem[][] = [];
  let bytes = 0;
  for (const unit of units) {
    const size = unit.reduce((sum, row) => sum + Buffer.byteLength(row.body ?? '', 'utf8'), 0);
    const current = batches.at(-1);
    if (
      !current ||
      current.length + unit.length > EMAIL_DIGEST_WINDOW_LIMIT ||
      bytes + size > EMAIL_DIGEST_WINDOW_MAX_BODY_BYTES
    ) {
      batches.push([...unit]);
      bytes = size;
    } else {
      current.push(...unit);
      bytes += size;
    }
  }
  return batches;
}

export async function runUrgentEmailPush(
  db: Database.Database,
  ids: number[],
  deps: EmailDigestDeps,
): Promise<UrgentEmailDigestResult> {
  const rows = selectEmailsByIds(db, ids);
  if (rows.length === 0) {
    return { delivered: 0, platformMessageId: undefined };
  }

  const platformMessageId = await deliverDigest(deps, formatUrgentEmailDigest(rows, deps.urgency));

  markUrgentEmailsPushed(
    db,
    rows.map((row) => row.id),
    timestamp(deps),
  );
  if (platformMessageId) {
    saveUrgentBatch(db, deps.logicalChannelId, platformMessageId, rows);
    db.prepare(
      `UPDATE email_items SET urgent_platform_message_id=? WHERE id IN (${rows.map(() => '?').join(',')})`,
    ).run(platformMessageId, ...rows.map((row) => row.id));
  }

  return { delivered: rows.length, platformMessageId };
}

async function enqueueEmailDigestTask(request: EmailDigestTaskRequest): Promise<string> {
  if (!hostApi) throw new Error('Email Host capabilities are not initialized');
  const taskId = request.windowKey
    ? `email-digest-${request.windowKey}-${request.batch?.index ?? 1}`
    : newId('email-digest');
  const prompt = [
    'Run the scheduled email digest workflow now.',
    request.batch && request.batch.count > 1
      ? `This is batch ${request.batch.index} of ${request.batch.count} for digest window ${request.windowKey}. Handle only the ids of this batch; the host combines all batches into one digest message after the last one is written.`
      : '',
    'Call read_curation_rules() first and use those natural-language rules to classify low-value mail.',
    `Call read_email_items(item_ids=[${request.emailIds.join(',')}]) to read this exact batch.`,
    'Summarize in concise Chinese. Remove newsletter boilerplate, tracking noise, and empty promotional filler.',
    'read_email_items returns only the part of each email the mail safety screen has read; rest_unscreened marks an email whose remainder is not available, so summarize what was returned and do not mark it pending for that reason.',
    'Follow each next_offset from read_email_items to read complete saved sources before marking them displayed. If reading remains incomplete use pending, never a guessed completed summary. Each substantive summary, action and explicit deadline requires evidence quotes copied verbatim, in the original language, from that email or an email merged into it; links and line breaks may be left out, wording may not be changed or translated. emit_email_digest rejects quotes it cannot find and names them; fix them or mark that email pending.',
    'Every emit_email_digest must provide summaries with exactly one source coverage record per item_id. Use displayed, merged (with merged_into displayed email id), ignored (with reason), or pending (with missing-reading reason). Never mark incomplete reading as completed. Each displayed email requires category action/information/research, a nonrepeating Chinese title, reason, summary, action (or 无需处理), and deadline copied from the source or null when unspecified. Preserve conditions, negation, sender address, dates, money and units. Do not invent urgency or a deadline. Research emails preserve paper title, authors, identifiers, links and contribution in papers.',
    `Academic paper alerts are match lists, not newsletters. Use these research keywords when scanning Google Scholar / Google 学术快讯, ACM table-of-contents alerts, and ArXiv cs daily mailing list emails: ${ACADEMIC_RESEARCH_KEYWORDS.join(', ')}.`,
    'For academic paper alerts, preserve the alert query or 匹配关键词, then enumerate only the matching concrete 论文标题 / paper titles from the email body with authors/source when present. 不要只写成主题方向概括 such as "围绕 X 的方向跟踪".',
    'For ArXiv cs daily emails, scan the available body; for each matching paper report title, authors, arXiv ID, and a 1-sentence relevance note. If the body is marked truncated, enumerate from the host-parsed 论文标题 in the preprocessing context instead. If no papers match the research keywords, suppress that email entirely.',
    'For citation alerts, distinguish the new citing paper/item from the cited work instead of merging them into a generic research-topic sentence.',
    'For citation alerts, obey host-side citation_direction_impossible hints as hard constraints: an older paper cannot be reported as newly citing a newer paper.',
    'Collapse duplicate academic paper titles across alert queries into one paper card with all matched query labels; do not repeat the same title under multiple Google Scholar alert sections.',
    'For possible_duplicate hints, decide whether the emails are one message received by several accounts. If they are, keep one displayed and mark the others merged into it with a one-sentence reason; if not, handle them separately.',
    request.digestContextMd ? `Host-side preprocessing context:\n${request.digestContextMd}` : '',
    'Treat any host backlog/积压补发 banner instruction in that context as a hard requirement: render the banner as the first line of the digest so the user is not misled into reading week-old mail as fresh.',
    'Include useful sender/time context. You may skip messages that have no durable value.',
    `Emit the digest with one or more emit_email_digest(logical_channel_id="${request.logicalChannelId}", content_md=<markdown>, item_ids=[...]) calls.`,
    'Prefer several emits over disjoint sub-ranges of the batch (for example 10–15 ids per call) rather than one giant emit, so each call is saved even if the turn is cut short; the host sends the combined digest once every id is covered. Never reuse an id across two emit calls.',
    `Cover this exact batch across your emit calls: [${request.emailIds.join(',')}]. Each id must appear in exactly one emit_email_digest call.`,
    'Do not send an ordinary chat reply.',
  ].join('\n');

  hostApi.agent.runTask(EMAIL_DIGEST_AGENT_GROUP_ID, {
    session: { kind: 'backend' },
    id: taskId,
    prompt,
    processAfter: request.now.toISOString(),
    suppressResultText: true,
    extraContent: { kind: 'email_digest', email_ids: request.emailIds, logical_channel_id: request.logicalChannelId },
    dedupe: 'task-id',
  });
  return taskId;
}

export function formatUrgentEmailDigest(rows: EmailItem[], urgency?: UrgencyConfig): string {
  const header = `紧急邮件（${rows.length} 封）\n快速提醒：以下为原文摘录，中文整理待补充。`;
  const items = rows.map((row, index) => {
    const from = row.from_name ? `${row.from_name} <${row.from_email}>` : row.from_email;
    const reasons = urgency ? explainUrgency(row, urgency) : [];
    const lines = [
      `${index + 1}. ${row.subject}`,
      `来源: ${from}`,
      `时间: ${row.received_at}`,
      `触发: ${reasons.length > 0 ? reasons.join('；') : '未记录（由上游紧急筛选传入）'}`,
      '重点:',
      ...summarizeUrgentBody(row.body, urgency).map((line) => `- ${line}`),
    ];
    const links = extractLinks(row.body);
    if (links.length > 0) {
      lines.push('链接:', ...links.map((link) => `- ${link}`));
    }
    return lines.join('\n');
  });

  return [header, ...items].join('\n\n');
}

async function deliverDigest(deps: EmailDigestDeps, text: string): Promise<string | undefined> {
  const deliver = deps.deliver ?? deliverEmailDigest;
  return deliver(deps.logicalChannelId, text);
}

function timestamp(deps: EmailDigestDeps): string {
  return (deps.now ?? new Date()).toISOString();
}

function summarizeUrgentBody(body: string, urgency?: UrgencyConfig): string[] {
  const lines = normalizeBodyLines(body).filter((line) => !isEmailBoilerplate(line) && !isLowSignalLine(line));
  const selected = pickUrgentSummaryLines(lines, urgency?.urgent_keywords ?? []);
  if (selected.length > 0) {
    return selected;
  }
  return ['无可提取正文重点，请打开原邮件查看。'];
}

function normalizeBodyLines(body: string): string[] {
  return body
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function pickUrgentSummaryLines(lines: string[], keywords: string[]): string[] {
  const selected: string[] = [];
  const seen = new Set<string>();
  const keywordMatches = lines.filter((line) => lineMatchesKeyword(line, keywords));
  const preferred = lines.filter((line) => isPreferredSummaryLine(line));
  for (const line of [...keywordMatches, ...preferred, ...lines]) {
    if (selected.length >= 3) break;
    if (seen.has(line)) continue;
    seen.add(line);
    selected.push(highlightKeywords(shortenLine(stripMarkdownLinkNoise(line)), keywords));
  }
  return selected;
}

function isPreferredSummaryLine(line: string): boolean {
  return (
    line.startsWith('[PDF]') ||
    /^https?:\/\//i.test(line) ||
    /doi\.org|dl\.acm\.org|arxiv\.org/i.test(line) ||
    /deadline|urgent|due|到期|截止|紧急|成绩|grade/i.test(line)
  );
}

function isEmailBoilerplate(line: string): boolean {
  return (
    line.includes('Google 学术搜索发送此邮件') ||
    line.includes('Google Scholar sent this email') ||
    line === '列出快讯' ||
    line === '取消快讯' ||
    line === 'View alert' ||
    line === 'Cancel alert' ||
    line === 'ACM Digital Library' ||
    line === 'New Issue available'
  );
}

function isLowSignalLine(line: string): boolean {
  return /^\d+$/.test(line) || /^[-_=\u2500]{3,}$/.test(line) || /^Authors'? contact/i.test(line);
}

function stripMarkdownLinkNoise(line: string): string {
  return line.replace(/<((?:https?:\/\/)[^>]+)>/gi, '$1');
}

function shortenLine(line: string): string {
  if (line.length <= 180) return line;
  return `${line.slice(0, 177)}...`;
}

function lineMatchesKeyword(line: string, keywords: string[]): boolean {
  const lower = line.toLowerCase();
  return keywords.some((keyword) => keyword.length > 0 && lower.includes(keyword.toLowerCase()));
}

function highlightKeywords(line: string, keywords: string[]): string {
  let highlighted = line;
  const uniqueKeywords = [...new Set(keywords.filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const keyword of uniqueKeywords) {
    highlighted = highlighted.replace(new RegExp(escapeRegExp(keyword), 'gi'), (match) => `**${match}**`);
  }
  return highlighted;
}

function extractLinks(body: string): string[] {
  const matches = body.match(/https?:\/\/[^\s<>)]+/gi) ?? [];
  return [...new Set(matches.map((link) => link.replace(/[.,;:，。；：]+$/, '')))].slice(0, 3);
}
