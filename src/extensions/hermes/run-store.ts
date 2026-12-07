import fs from 'fs';
import path from 'path';

import type { HermesFeedbackRow } from './types.js';

export interface CreateHermesRunInput {
  groupDir: string;
  now: Date;
}

export interface CreatedHermesRun {
  runDir: string;
  runId: string;
}

export function createHermesRun(input: CreateHermesRunInput): CreatedHermesRun {
  const runId = formatRunId(input.now);
  const runDir = path.join(input.groupDir, 'runs', runId);
  fs.mkdirSync(path.dirname(runDir), { recursive: true });
  fs.mkdirSync(runDir);
  return { runDir, runId };
}

export function appendHermesFeedback(groupDir: string, row: HermesFeedbackRow): void {
  fs.mkdirSync(groupDir, { recursive: true });
  fs.appendFileSync(path.join(groupDir, 'feedback-log.md'), `${JSON.stringify(row)}\n`, 'utf8');
}

export function formatRunId(date: Date): string {
  const iso = date.toISOString();
  return iso.slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
}
