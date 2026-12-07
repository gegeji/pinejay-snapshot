import fs from 'fs/promises';
import type Database from 'better-sqlite3';

import { log } from '../../shared/log.js';
import { removeLineFromSectionAtInLock, withCurationLock } from './curation-rules-io.js';

export interface UndoArgs {
  db: Database.Database;
  curationRulesPath: string;
  channel: string;
  user_id: string;
  now?: () => string;
}

export interface UndoResult {
  undone_rule_ids: string[];
  message: string;
}

export async function undoMostRecentAutoRule(args: UndoArgs): Promise<UndoResult> {
  const now = args.now ?? (() => new Date().toISOString());
  return withCurationLock(args.curationRulesPath, async () => {
    const txt = await fs.readFile(args.curationRulesPath, 'utf-8');
    const autoSection = extractSectionBody(txt, '反馈自动追加');
    const lines = autoSection.split('\n').filter((l) => /^-\s/.test(l.trim()));
    if (lines.length === 0) {
      return { undone_rule_ids: [], message: '没有近期可撤销的规则' };
    }
    const lastLine = lines[lines.length - 1];
    const ruleIdMatch = lastLine.match(/fb=([a-zA-Z0-9_-]+)/);
    if (!ruleIdMatch) {
      return {
        undone_rule_ids: [],
        message: '最近的规则格式异常 (没有 fb= 标记)，请手动检查 curation_rules.md',
      };
    }
    const ruleId = `fb-${ruleIdMatch[1]}`;
    const removed = await removeLineFromSectionAtInLock(args.curationRulesPath, '反馈自动追加', ruleId);
    if (removed === null) {
      return { undone_rule_ids: [], message: '没有近期可撤销的规则' };
    }
    const info = args.db
      .prepare(
        `UPDATE feedback SET undone_at = @ts, undone_reason = 'user_undo' WHERE derived_rule_id = @rid AND undone_at IS NULL`,
      )
      .run({ ts: now(), rid: ruleId });
    const tombstoned = Number(info.changes);
    log.info('feedback undo applied', {
      ruleId,
      channel: args.channel,
      userId: args.user_id,
      tombstonedRows: tombstoned,
    });
    const suffix = tombstoned > 1 ? `，同时作废了 ${tombstoned} 条相关反馈` : '';
    return { undone_rule_ids: [ruleId], message: `已撤销最近一条规则${suffix}` };
  });
}

function extractSectionBody(txt: string, head: string): string {
  const idx = txt.indexOf(`## ${head}`);
  if (idx < 0) return '';
  const after = txt.slice(idx + `## ${head}`.length);
  const next = after.search(/\n## [^\n]/);
  return next < 0 ? after : after.slice(0, next);
}
