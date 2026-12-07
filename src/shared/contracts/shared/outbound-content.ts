export const AGENT_ERROR_FIELD = 'agent_error';

export function isAgentErrorContent(content: Readonly<Record<string, unknown>> | null | undefined): boolean {
  return content?.[AGENT_ERROR_FIELD] === true;
}
