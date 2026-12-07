import fs from 'node:fs';
import path from 'node:path';

import { log } from '../log.js';

interface ClaudeCredentialBlob {
  claudeAiOauth?: unknown;
  [key: string]: unknown;
}

export interface ClaudeCredentialScrubSummary {
  scanned: number;
  scrubbed: number;
  failed: number;
}

function scrubCredentialFile(filePath: string): 'absent' | 'unchanged' | 'scrubbed' | 'failed' {
  if (!fs.existsSync(filePath)) return 'absent';

  try {
    let blob: ClaudeCredentialBlob;
    try {
      blob = JSON.parse(fs.readFileSync(filePath, 'utf8')) as ClaudeCredentialBlob;
    } catch {
      fs.unlinkSync(filePath);
      return 'scrubbed';
    }

    if (!Object.prototype.hasOwnProperty.call(blob, 'claudeAiOauth')) return 'unchanged';
    const { claudeAiOauth: _removed, ...remaining } = blob;
    if (Object.keys(remaining).length === 0) {
      fs.unlinkSync(filePath);
    } else {
      fs.writeFileSync(filePath, `${JSON.stringify(remaining)}\n`, { mode: 0o600 });
      fs.chmodSync(filePath, 0o600);
    }
    return 'scrubbed';
  } catch (error) {
    log.warn('claude-oauth: failed to remove legacy mirrored credential', {
      filePath,
      error: String(error),
    });
    return 'failed';
  }
}

export function scrubClaudeOauthCredential(claudeSharedDir: string): boolean {
  const result = scrubCredentialFile(path.join(claudeSharedDir, '.credentials.json'));
  if (result === 'scrubbed') {
    log.info('claude-oauth: removed legacy mirrored credential', { claudeSharedDir });
  }
  return result === 'scrubbed';
}

export function scrubAllClaudeOauthCredentials(v2SessionsDir: string): ClaudeCredentialScrubSummary {
  const summary: ClaudeCredentialScrubSummary = { scanned: 0, scrubbed: 0, failed: 0 };
  if (!fs.existsSync(v2SessionsDir)) return summary;

  for (const entry of fs.readdirSync(v2SessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    summary.scanned += 1;
    const result = scrubCredentialFile(path.join(v2SessionsDir, entry.name, '.claude-shared', '.credentials.json'));
    if (result === 'scrubbed') summary.scrubbed += 1;
    if (result === 'failed') summary.failed += 1;
  }

  if (summary.scrubbed > 0 || summary.failed > 0) {
    log.info('claude-oauth: fleet legacy credential scrub complete', { ...summary });
  }
  return summary;
}
