import { execFile } from 'node:child_process';
import fs from 'node:fs';
import i18next from 'i18next';
import {
  developmentReportResources,
  type DevelopmentReportLocale,
  type developmentReportZhCN,
} from '../../shared/i18n/development-report-copy.js';
import { message } from '../../shared/i18n/messages.js';
import { renderMessage } from '../../shared/i18n/render.js';
import { ProductError, productFailure, type ProductFailure } from '../../shared/i18n/product-errors.js';
import path from 'node:path';
import { promisify } from 'node:util';

import { type ArchiveOutcome, type PendingReport, workStorePath } from './store.js';
import type { WorkExecution, WorkItem } from './types.js';

interface ReportStore {
  pendingReports(): PendingReport[];
  markArchives(outcomes: ArchiveOutcome[]): void;
}
const runFile = promisify(execFile);
type ReportLabel = keyof typeof developmentReportZhCN.developmentReport;

export function renderReport(
  current: WorkItem | null,
  execution: WorkExecution,
  locale: DevelopmentReportLocale = 'zh-CN',
): string {
  const item = execution.itemSnapshot ?? current;
  if (!item) throw new Error(`Execution ${execution.id} has no item to render`);
  const report = execution.report;
  if (!report) throw new Error(`Execution ${execution.id} has no report`);
  const engine = i18next.createInstance();
  void engine.init({
    lng: locale,
    fallbackLng: 'zh-CN',
    resources: developmentReportResources,
    initAsync: false,
    interpolation: { escapeValue: false },
  });
  const t = (label: ReportLabel) => renderMessage(engine, message(`developmentReport.${label}`, {}));
  const bullets = (values: string[]) =>
    values.length ? values.map((value) => `- ${value}`).join('\n') : t('noRecords');
  const colon = locale === 'en' ? ': ' : '：';
  const semi = locale === 'en' ? '; ' : '；';
  const line = (label: ReportLabel, value: string | number) => t(label) + colon + value;
  const section = (label: ReportLabel, text: string) => `## ${t(label)}\n\n${text}\n\n`;
  let text = `# ${item.id}${colon}${item.title}\n\n`;
  text += section(
    'moduleImpact',
    [line('module', item.module), line('purpose', item.purpose), line('impact', item.impact)].join('\n\n'),
  );
  text += section(
    'execution',
    [
      line('executionId', execution.id),
      line('role', t(execution.role)),
      line('agent', execution.agent) + semi + line('session', execution.session),
      line('started', execution.startedAt) + semi + line('finished', execution.finishedAt ?? t('unfinished')),
      line('result', t(execution.status) + (execution.late ? semi + t('late') : '')) +
        semi +
        line('verdict', report.verdict ? t(report.verdict) : t('notApplicable')),
      line('revision', report.revision ?? t('notRecorded')),
      report.summary,
    ].join('\n\n'),
  );
  if (execution.retraction)
    text += section(
      'retracted',
      [
        line('reason', execution.retraction.reason),
        line('retractedBy', execution.retraction.by) + semi + execution.retraction.at,
      ].join('\n\n'),
    );
  text += section('changes', bullets(report.changes));
  text += section('evidence', bullets(report.evidence));
  text += section('acceptanceEvidence', bullets(report.acceptanceEvidence ?? []));
  text += section('remaining', bullets(report.remaining));
  text += section(
    'usage',
    line('input', report.usage.inputTokens ?? t('notProvided')) +
      semi +
      line('cache', report.usage.cachedTokens ?? t('notProvided')) +
      semi +
      line('output', report.usage.outputTokens ?? t('notProvided')),
  );
  text += section('sources', bullets(item.sources));
  text += line('topic', execution.topic) + '\n\n' + line('worktree', execution.worktree) + '\n\n';
  if (execution.corrections?.length)
    text += section(
      'corrections',
      t('correctionsNote') +
        '\n\n' +
        bullets(
          execution.corrections.map(
            (c) =>
              `${c.at}${colon}${t(c.field)} ${c.from} → ${c.to}${semi}${t('correctedBy')} ${c.correctedBy}${semi}${line('reason', c.reason)}`,
          ),
        ),
    );
  text += section('followUps', bullets(report.followUps ?? []));
  return text;
}

async function archiveFile(file: string, executionId: string): Promise<string> {
  const { stdout } = await runFile(
    'nmem',
    [
      'library',
      'add',
      file,
      '--space-id',
      'default',
      '-l',
      'nanoclaw-development-report',
      '-c',
      `development-execution: ${executionId}`,
      '-j',
    ],
    { timeout: 120_000, maxBuffer: 1024 * 1024 },
  );
  let result: unknown;
  try {
    result = JSON.parse(stdout);
  } catch (cause) {
    throw new ProductError('development_report_archive_invalid_json', {}, { cause });
  }
  if (
    !result ||
    typeof result !== 'object' ||
    !('source_id' in result) ||
    typeof result.source_id !== 'string' ||
    !result.source_id.trim()
  )
    throw new ProductError('development_report_archive_missing_source_id', {});
  return result.source_id;
}

export async function syncReports(
  store: ReportStore,
  root: string,
  archive = archiveFile,
  locale: DevelopmentReportLocale = 'zh-CN',
): Promise<{ synced: string[]; failed: Array<{ id: string; error: string }> }> {
  const result: { synced: string[]; failed: Array<{ id: string; error: string }> } = { synced: [], failed: [] };
  const directory = path.join(path.dirname(workStorePath(root)), 'development-reports');
  const outcomes: ArchiveOutcome[] = [];
  for (const { execution, item } of store.pendingReports()) {
    let stage: 'write' | 'archive' = 'write';
    try {
      fs.mkdirSync(directory, { recursive: true });
      const version = execution.corrections?.length ? `-correction-${execution.corrections.length}` : '';
      const file = path.join(directory, `${encodeURIComponent(execution.id)}${version}.md`);
      if (!fs.existsSync(file)) fs.writeFileSync(file, renderReport(item, execution, locale), { flag: 'wx' });
      stage = 'archive';
      const reference = await archive(file, execution.id);
      outcomes.push({ id: execution.id, reference, error: null });
      result.synced.push(execution.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failure: ProductFailure =
        error instanceof ProductError
          ? error.failure
          : productFailure(
              stage === 'write' ? 'development_report_write_failed' : 'development_report_archive_failed',
              {},
            );
      outcomes.push({ id: execution.id, reference: null, error: message, failure });
      result.failed.push({ id: execution.id, error: message });
    }
  }
  if (outcomes.length) store.markArchives(outcomes);
  return result;
}
