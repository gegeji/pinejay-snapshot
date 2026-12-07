import { redactForBrowserGateway, redactNetworkShapeOnly, truncateText } from './redaction.js';
import { redactValue as redactSecretValuesByContent } from '../../shared/contracts/shared/secret-redact.js';
import type { BrowserGatewayPolicy, BrowserGatewayResponse } from './types.js';

export interface ShapeBrowserGatewayOutputInput {
  policy: BrowserGatewayPolicy;
  source: 'opencli' | 'autocli';
  argsSummary: Record<string, unknown>;
  stdout: string;
  foreground: boolean;
}

export function shapeBrowserGatewayOutput(input: ShapeBrowserGatewayOutputInput): BrowserGatewayResponse {
  const parsed = parseStdout(input.stdout);
  const profile = input.policy.redactionProfile;

  const base = {
    ok: true,
    source: input.source,
    site: input.policy.site,
    command: input.policy.command,
    args_summary: redactForBrowserGateway(input.argsSummary, input.policy.maxChars) as Record<string, unknown>,
    used_login_state: input.policy.loginRequired,
    risk_level: input.policy.riskLevel,
    foreground_used: input.foreground,
  } satisfies Partial<BrowserGatewayResponse>;

  const redactItem = (item: unknown): unknown =>
    profile === 'network_shape_only'
      ? redactNetworkShapeOnly(item)
      : redactForBrowserGateway(item, input.policy.maxChars);

  if (Array.isArray(parsed)) {
    const items = parsed.slice(0, input.policy.maxItems).map(redactItem);
    return {
      ...base,
      items,
      citations: citationsFromItems(items),
      truncated: parsed.length > input.policy.maxItems || input.stdout.length > input.policy.maxChars,
      next_cursor: null,
    };
  }

  if (parsed && typeof parsed === 'object') {
    const redacted = redactItem(parsed) as Record<string, unknown>;
    const rawItems = Array.isArray(redacted.items)
      ? redacted.items
      : Array.isArray(redacted.results)
        ? redacted.results
        : null;
    if (rawItems) {
      const items = rawItems.slice(0, input.policy.maxItems);
      return {
        ...base,
        items,
        citations: citationsFromItems(items),
        truncated: rawItems.length > input.policy.maxItems,
        next_cursor: typeof redacted.next_cursor === 'string' ? redacted.next_cursor : null,
      };
    }
    return {
      ...base,
      items: [redacted],
      citations: citationsFromItems([redacted]),
      truncated: false,
      next_cursor: null,
    };
  }

  const bodyText = String(parsed);
  return {
    ...base,
    body: truncateText(redactSecretValuesByContent(bodyText), input.policy.maxChars),
    truncated: bodyText.length > input.policy.maxChars,
    next_cursor: null,
  };
}

function parseStdout(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    return stdout;
  }
}

function citationsFromItems(items: unknown[]): Array<{ title?: string; url: string; source?: string }> {
  const citations: Array<{ title?: string; url: string; source?: string }> = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const rawUrl = row.url ?? row.link ?? row.href;
    if (typeof rawUrl !== 'string' || !/^https?:\/\//.test(rawUrl)) continue;
    citations.push({
      url: rawUrl,
      ...(typeof row.title === 'string' ? { title: row.title } : {}),
      ...(typeof row.source === 'string' ? { source: row.source } : {}),
    });
  }
  return citations;
}
