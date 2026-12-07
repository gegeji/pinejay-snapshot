import { z } from 'zod';

import { writeMessageOut } from '../../core/db/messages-out.js';
import { newId } from '@shared/ids.js';
import { registerModuleTools } from './server.js';
import { defineTool, err, ok, type McpToolDefinition } from './types.js';

function generateMsgId(): string {
  return newId('hermes-curation');
}

function emit(action: string, payload: Record<string, unknown>): void {
  writeMessageOut({
    id: generateMsgId(),
    kind: 'system',
    content: JSON.stringify({ action, ...payload }),
  });
}

const promoteAutoRuleInput = z.object({
  rule_id: z.string(),
  edited_text: z.string().optional().describe('Optional polish of the rule text on promotion'),
});

export type PromoteAutoRuleInput = z.infer<typeof promoteAutoRuleInput>;

export async function handlePromoteAutoRuleToManual(args: PromoteAutoRuleInput) {
  if (args.rule_id.length === 0) {
    return err('rule_id is required and must be a non-empty string');
  }
  const payload: Record<string, unknown> = { rule_id: args.rule_id };
  if (args.edited_text !== undefined) payload.edited_text = args.edited_text;
  emit('promote_auto_rule_to_manual', payload);
  return ok(`promotion requested for ${args.rule_id}`);
}

export const promoteAutoRuleToManual = defineTool({
  name: 'promote_auto_rule_to_manual',
  description:
    'Move a rule from ## 反馈自动追加 to ## 手写规则. Use when a rule has been hit ≥3 times in 30d without being undone (per Hermes weekly review).',
  input: promoteAutoRuleInput,
  handler: handlePromoteAutoRuleToManual,
});

export const hermesCurationTools: McpToolDefinition[] = [promoteAutoRuleToManual];

const RETIRED_TOOL_NAMES = ['write_consolidated_section', 'archive_auto_rule', 'propose_consolidated_rule'] as const;

registerModuleTools('hermes-curation', 'hermes', hermesCurationTools, [
  ...hermesCurationTools.map((definition) => definition.tool.name),
  ...RETIRED_TOOL_NAMES,
]);
