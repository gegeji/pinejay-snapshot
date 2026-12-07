import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk';
import { epubOutliner } from './epub-outliner.js';

export const agentDefs: Record<string, AgentDefinition> = {
  'epub-outliner': epubOutliner,
};
