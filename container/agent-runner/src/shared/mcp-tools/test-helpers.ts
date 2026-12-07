import type { CallToolResult } from '@modelcontextprotocol/server';

export function resultText(result: Pick<CallToolResult, 'content'>): string {
  for (const block of result.content) {
    if (block.type === 'text') return block.text;
  }
  throw new Error('Tool result has no text content block');
}

export function asFetch(impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch {
  return Object.assign(impl, { preconnect: () => {} });
}
