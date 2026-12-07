import type Database from 'better-sqlite3';

import { log } from '../../shared/log.js';
import { buildHermesWeeklyBundle, type BuildHermesWeeklyBundleInput, type HermesWeeklyBundle } from './bundle.js';
import {
  REVIEW_TRAIL_RETENTION_DAYS,
  listUnsettledReviewRuns,
  pruneReviewRuns,
  settleReviewRun,
  type NewReviewRun,
  type ReviewRunInput,
} from './review-trail.js';
import { createHermesRun, formatRunId } from './run-store.js';
import { freezeSessionDigest, pruneRunState, sectionState, splitBundle, writeRunBundle } from './run-state.js';

const HERMES_WEEKLY_SERIES_ID = 'hermes-weekly-self-understanding';

export interface ReviewTrailWriter {
  insertRun(run: NewReviewRun): boolean;
  markPrepareFailed(runId: string, taskId: string, reason: string): void;
}

export interface PrepareHermesDueTasksInput extends BuildHermesWeeklyBundleInput {
  prepareBefore?: Date;
  hermesGroupDir: string;
  sessionDigestDir: string;
  sessionId?: string;
  trail?: ReviewTrailWriter;
}

export interface PrepareHermesDueTasksResult {
  prepared: number;
  failed: number;
}

interface DueHermesTask {
  id: string;
  process_after: string;
  content: string;
}

export function prepareHermesDueTasks(
  db: Database.Database,
  input: PrepareHermesDueTasksInput,
): PrepareHermesDueTasksResult {
  const dueRows = db
    .prepare(
      `SELECT id, process_after, content
         FROM messages_in
        WHERE kind = 'task'
          AND status = 'pending'
          AND series_id = ?
          AND process_after IS NOT NULL
          AND process_after <= ?
        ORDER BY process_after ASC, seq ASC`,
    )
    .all(HERMES_WEEKLY_SERIES_ID, (input.prepareBefore ?? input.now).toISOString()) as DueHermesTask[];

  let prepared = 0;
  let failed = 0;

  const tx = db.transaction((taskId: string, content: string) => {
    db.prepare('UPDATE messages_in SET content = ? WHERE id = ? AND status = ?').run(content, taskId, 'pending');
  });

  let runIndex = 0;
  for (const row of dueRows) {
    if (isPreparedHermesContent(row)) continue;
    const runNow = timestampForDueRow(input.now, runIndex++);
    let bundle: HermesWeeklyBundle | null = null;
    try {
      bundle = buildHermesWeeklyBundle({ ...input, now: runNow });
      const run = createHermesRun({ groupDir: input.hermesGroupDir, now: runNow });
      const stored = writeRunBundle(input.sessionDigestDir, run.runId, bundle.markdown);
      let digestSha256: string | null = null;
      if (!('missing' in bundle.digest)) {
        try {
          digestSha256 = freezeSessionDigest(input.sessionDigestDir, run.runId, bundle.digest);
        } catch (err) {
          log.warn('Hermes session digest snapshot failed; session evidence of this run will be refused', {
            runId: run.runId,
            err,
          });
        }
      }
      if (
        input.trail &&
        !input.trail.insertRun({
          runId: run.runId,
          sessionId: input.sessionId ?? null,
          taskId: row.id,
          dueAt: row.process_after,
          startedAt: runNow.toISOString(),
          status: 'running',
          input: runInput(bundle, input.timezone),
          bundleSha256: stored.sha256,
          digestSha256,
          incompleteReason: null,
        })
      ) {
        throw new Error(`review run ${run.runId} is already recorded`);
      }
      const containerRunDir = `/workspace/agent/runs/${run.runId}`;
      tx(
        row.id,
        JSON.stringify({
          prompt: buildPrompt(run.runId, containerRunDir),
          script: null,
          suppress_result_text: true,
          hermes_prepared_message_id: row.id,
          hermes_prepared_process_after: row.process_after,
          hermes_run_dir: run.runDir,
          hermes_bundle_path: stored.path,
          hermes_input_counts: bundle.counts,
        }),
      );
      prepared += 1;
    } catch (err) {
      markHermesTaskFailed(db, row.id);
      recordFailedRun(input, row, runNow, bundle, err);
      failed += 1;
      log.warn('Hermes prewake preparation failed', { taskId: row.id, err });
    }
  }

  return { prepared, failed };
}

export function runInput(bundle: HermesWeeklyBundle, timezone: string): ReviewRunInput {
  const split = splitBundle(bundle.markdown);
  const digest = bundle.digest;
  return {
    weekday: bundle.weekday,
    timezone,
    windowStart: bundle.window.startDate,
    windowEnd: bundle.window.endDate,
    counts: bundle.counts,
    gammaSources: bundle.gammaSources,
    sections: split.sections.map((s) => ({ name: s.name, lines: s.lines.length, state: sectionState(s.lines) })),
    threads:
      'missing' in digest
        ? []
        : digest.threads.map((t) => ({
            threadId: t.id,
            source: t.source,
            title: t.title,
            messages: t.messageCount,
            firstAt: t.firstAt,
            lastAt: t.lastAt,
          })),
    digestMissing: 'missing' in digest ? digest.missing : null,
  };
}

function recordFailedRun(
  input: PrepareHermesDueTasksInput,
  row: DueHermesTask,
  now: Date,
  bundle: HermesWeeklyBundle | null,
  err: unknown,
): void {
  if (!input.trail) return;
  const reason = err instanceof Error ? err.message : String(err);
  const runId = formatRunId(now);
  try {
    const inserted = input.trail.insertRun({
      runId,
      sessionId: input.sessionId ?? null,
      taskId: row.id,
      dueAt: row.process_after,
      startedAt: now.toISOString(),
      status: 'prepare_failed',
      input: bundle ? runInput(bundle, input.timezone) : null,
      bundleSha256: null,
      digestSha256: null,
      incompleteReason: reason,
    });
    if (!inserted) input.trail.markPrepareFailed(runId, row.id, reason);
  } catch (trailErr) {
    log.warn('Hermes failed preparation could not be recorded in the review trail', { taskId: row.id, err: trailErr });
  }
}

const LIVE_TASK_STATUSES = new Set(['pending', 'processing', 'paused']);

export function settleHermesRuns(db: Database.Database, sessionId: string, now: Date): number {
  let settled = 0;
  const status = db.prepare('SELECT status FROM messages_in WHERE id = ?');
  for (const run of listUnsettledReviewRuns(sessionId)) {
    if (!run.taskId) continue;
    const row = status.get(run.taskId) as { status: string } | undefined;
    if (row && LIVE_TASK_STATUSES.has(row.status)) continue;
    settleReviewRun(
      run.runId,
      now.toISOString(),
      row
        ? `the run ended (task ${row.status}) without submit_review_run`
        : 'the task row is gone and no run record was submitted',
    );
    settled += 1;
  }
  return settled;
}

export function pruneHermesTrail(stateDir: string, now: Date, days = REVIEW_TRAIL_RETENTION_DAYS): void {
  const cutoff = new Date(now.getTime() - days * 86400_000);
  pruneReviewRuns(cutoff.toISOString());
  pruneRunState(stateDir, formatRunId(cutoff));
}

function isPreparedHermesContent(row: DueHermesTask): boolean {
  try {
    const parsed = JSON.parse(row.content) as {
      suppress_result_text?: unknown;
      hermes_prepared_message_id?: unknown;
      hermes_prepared_process_after?: unknown;
      hermes_run_dir?: unknown;
      hermes_bundle_path?: unknown;
    };
    return (
      parsed.suppress_result_text === true &&
      parsed.hermes_prepared_message_id === row.id &&
      parsed.hermes_prepared_process_after === row.process_after &&
      typeof parsed.hermes_run_dir === 'string' &&
      typeof parsed.hermes_bundle_path === 'string'
    );
  } catch {
    return false;
  }
}

function buildPrompt(runId: string, runDir: string): string {
  return [
    'Read the prepared Hermes evidence for this run before making any decision.',
    '',
    `Run id: ${runId}`,
    `Run directory: ${runDir}`,
    '',
    '## How to read the evidence',
    '',
    `The evidence is not a file you can open. Read it through two tools, always with run_id "${runId}":`,
    '- review_bundle_section without a section lists the bundle sections; with a section name it returns that section. The Sessions section lists the nMem threads of the last 7 days, one line each.',
    "- review_thread_messages returns a thread's messages as `[thread_id#index] date role {signals}: text` lines, optionally by index range.",
    'The Host logs every read. A finding can only cite threads you read with review_thread_messages.',
    '',
    '## Your job: a cross-session review',
    '',
    'Look across everything the evidence shows — the nMem sessions from every tool, Chronicle, the user profile, Feed — for what the user would not see from inside any single conversation. Do NOT summarise what got done this week. Submit only findings that span sessions or days:',
    '- antipattern: the same problem recurring across sessions. Set attribution: infrastructure (the tooling or workflow lets it happen, e.g. a written authorization the permission classifier cannot verify), instruction (an existing instruction or rule causes it), or agent_behavior (agents keep handling something badly). Needs session evidence from 3 threads on 2 dates.',
    '- open_loop: something the user or an agent said would be done that was left unfinished. Needs at least one message 2+ days old.',
    '- repeated_work: work done by hand again and again that could be made a tool, skill or automation. 3 threads on 2 dates.',
    '- contradiction: decisions in different sessions that conflict. 2 threads.',
    '- drift: a project or research direction moving away from what the user said it was. 2 threads on 2 dates.',
    '- attention: where time actually went versus the priorities the user stated. 3 threads on 2 dates.',
    "- observation: a pattern, tension or echo in the user's life from Chronicle or the profile.",
    '- lookback: material from the Chronicle Look-back section. Accepted only in the Sunday run.',
    '',
    'For every finding give a concrete suggestion. For infrastructure, say what to change in the system, not a rule for agents to follow. For instruction, name the instruction to retire or rewrite. For agent_behavior, propose one consolidated adjustment, never a list of new rules.',
    '',
    '## How to submit',
    '',
    `1. Call submit_review_run once with run_id "${runId}": every candidate pattern you considered (category, pattern_key, title, the thread ids it rests on, outcome: submitted, insufficient_evidence, already_in_ledger or silent, and a reason for any candidate you do not submit), and a one-line conclusion for the whole run. Call it even when nothing clears the bar; a run without it is recorded as incomplete.`,
    `2. Then call publish_review once with run_id "${runId}" and the items whose outcome is submitted, if any. Each item: kind, attribution (antipattern only), pattern_key (the same key as its candidate; a stable lowercase-hyphen key you would reuse if the same pattern came back), title, body, suggestion, evidence.`,
    'Evidence for a session message is {thread_id, index, quote}, taken from a `[thread_id#index]` line; the quote must be copied exactly from that line. Evidence from Chronicle or Feed is {quote}, copied exactly from the section text.',
    'The Host checks every quote and threshold, and refuses an item whose pattern_key is in the Review Ledger as reported, useful, wrong or dismissed. A key marked fixed may be submitted again as a regression. The ledger shows why earlier items were refused. At most 6 items reach the user per day: submit fewer, stronger findings. When nothing clears the bar, publish nothing.',
    '',
    'Do not send messages to any agent or channel; publish_review is the only way anything reaches the user. Do not edit CLAUDE.local.md or any instruction or memory file: the Review Ledger is your long-term memory.',
    '',
    'Write REPORT.md in the run directory for a human reader, including the findings you considered and dropped.',
    '',
    '## Curation rules',
    '',
    "- ## 反馈自动追加: cannot edit directly — this is feed_intel's exclusive write area. Use promote_auto_rule_to_manual to move a rule from here to ## 手写规则. Never use file tools to mutate this section.",
    '- ## 手写规则: append-only via promote_auto_rule_to_manual (when a rule has been hit ≥3 times in 30d without being undone). Never edit user-written content in this section directly.',
    '',
    'Additional hard boundaries:',
    '- Do not edit user-profile.md.',
    '- Do not write chronicle.db.',
    '- Do not create tasks or external actions.',
  ].join('\n');
}

function markHermesTaskFailed(db: Database.Database, taskId: string): void {
  db.prepare("UPDATE messages_in SET status = 'failed' WHERE id = ? AND status = 'pending'").run(taskId);
}

function timestampForDueRow(base: Date, rowIndex: number): Date {
  return new Date(base.getTime() + rowIndex * 1000);
}
