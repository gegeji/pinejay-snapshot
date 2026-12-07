import { afterEach, beforeEach, describe, it, expect } from 'bun:test';
import path from 'path';

import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { hermesCurationTools, promoteAutoRuleToManual } from './hermes-curation.js';
import { resultText } from './test-helpers.js';

function readEmittedSystemActions(): Array<{ id: string; kind: string; content: string }> {
  return getOutboundDb()
    .prepare("SELECT id, kind, content FROM messages_out WHERE kind = 'system' ORDER BY rowid ASC")
    .all() as Array<{ id: string; kind: string; content: string }>;
}

describe('hermes-curation', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  it('promote_auto_rule_to_manual emits promote action', async () => {
    const r = await promoteAutoRuleToManual.handler({ rule_id: 'fb-abc123' });
    expect(r.isError).toBeFalsy();
    const emitted = readEmittedSystemActions();
    expect(emitted).toHaveLength(1);
    const a = JSON.parse(emitted[0].content);
    expect(a.action).toBe('promote_auto_rule_to_manual');
    expect(a.rule_id).toBe('fb-abc123');
  });

  it('promote_auto_rule_to_manual accepts optional edited_text', async () => {
    await promoteAutoRuleToManual.handler({
      rule_id: 'fb-abc',
      edited_text: 'cleaned up text',
    });
    const emitted = readEmittedSystemActions();
    const a = JSON.parse(emitted[0].content);
    expect(a.edited_text).toBe('cleaned up text');
  });

  it('offers only the promotion tool', () => {
    expect(hermesCurationTools.map((d) => d.tool.name)).toEqual(['promote_auto_rule_to_manual']);
  });

  it('rejects missing required args (rule_id) with isError', async () => {
    const r = await promoteAutoRuleToManual.handler({});
    expect(r.isError).toBe(true);
    expect(resultText(r)).toContain('Invalid arguments for promote_auto_rule_to_manual: rule_id');
    expect(readEmittedSystemActions()).toHaveLength(0);
  });

  it('rejects an empty rule_id with isError', async () => {
    const r = await promoteAutoRuleToManual.handler({ rule_id: '' });
    expect(r.isError).toBe(true);
    expect(readEmittedSystemActions()).toHaveLength(0);
  });
});

describe('hermes-curation allow list', () => {
  it('starts with an allow list that still names the retired archive tools, and answers them as not enabled', () => {
    const script = `
      import './core.ts';
      import './hermes-curation.ts';
      import { dispatchToolCall, listSelectedTools } from './server.ts';
      const listed = listSelectedTools().map((t) => t.name).sort();
      const retired = [];
      for (const name of ['write_consolidated_section', 'archive_auto_rule', 'propose_consolidated_rule']) {
        const r = await dispatchToolCall(name, { content: 'x', rule_id: 'fb-abc', reason: 'r', rule_text: 't', scope: 'Email' });
        retired.push({ name, isError: r.isError === true, text: r.content[0]?.text });
      }
      console.log(JSON.stringify({ listed, retired }));
    `;
    const result = Bun.spawnSync(['bun', '--eval', script], {
      cwd: path.dirname(new URL(import.meta.url).pathname),
      env: {
        ...process.env,
        NANOCLAW_MCP_TOOL_ALLOW: JSON.stringify([
          'promote_auto_rule_to_manual',
          'write_consolidated_section',
          'archive_auto_rule',
          'propose_consolidated_rule',
          'send_message',
        ]),
      },
    });
    const stdout = result.stdout.toString();
    expect(result.stderr.toString()).not.toContain('names are not registered');
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as {
      listed: string[];
      retired: Array<{ name: string; isError: boolean; text: string }>;
    };
    expect(out.listed).toEqual(['promote_auto_rule_to_manual', 'send_message']);
    for (const r of out.retired) {
      expect(r.isError).toBe(true);
      expect(r.text).toBe(`Tool is not enabled for this agent: ${r.name}`);
    }
  });
});
