import { describe, expect, it } from 'bun:test';

import { classifySdkError } from './claude.js';
import { CodexConnectFatalError, classifyCodexTurnError } from './codex.js';
import { turnInactivityTimeoutError } from './turn-inactivity.js';
import { hasProviderClassification, type ProviderErrorClassification } from './types.js';

interface Fixture {
  name: string;
  expected: ProviderErrorClassification;
  expectedNot?: ProviderErrorClassification;
  claude: { status?: number; code?: string; message?: string };
  codex: { codexErrorInfo?: string; message: string };
}

const FIXTURES: Fixture[] = [
  {
    name: 'auth 401',
    expected: 'auth',
    claude: { status: 401, message: 'authentication_error: invalid x-api-key' },
    codex: {
      message: 'Authentication failed: invalid API key, please sign in again',
    },
  },
  {
    name: 'rate-limit 429',
    expected: 'rate-limit',
    claude: { status: 429, message: 'rate_limit_error: Number of request tokens has exceeded your rate limit' },
    codex: { message: 'Rate limit exceeded, please retry after a short wait' },
  },
  {
    name: 'quota/credits exhausted',
    expected: 'quota',
    claude: { status: 402, message: 'You have used all available credits — purchase more credits to continue.' },
    codex: { message: 'You have used all available credits — purchase more credits to continue.' },
  },
  {
    name: 'capacity — upstream model saturated',
    expected: 'capacity',
    expectedNot: 'network',
    claude: { status: 529, code: 'overloaded_error', message: 'Overloaded' },
    codex: { message: 'Selected model is at capacity. Please try a different model.' },
  },
  {
    name: 'network 5xx',
    expected: 'network',
    claude: { status: 503, message: 'internal_server_error: upstream service unavailable' },
    codex: { message: 'Network error: upstream returned 503 Service Unavailable' },
  },
  {
    name: 'network timeout',
    expected: 'network',
    claude: { code: 'ETIMEDOUT', message: 'Connect Timeout Error (ETIMEDOUT) while reaching api.anthropic.com' },
    codex: { message: 'Request timed out (ETIMEDOUT) while contacting the model backend' },
  },
  {
    name: 'network connection failure',
    expected: 'network',
    claude: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:443' },
    codex: { message: 'connect ECONNREFUSED - failed to reach the codex model service' },
  },
  {
    name: 'context-overflow',
    expected: 'context-overflow',
    claude: {
      status: 400,
      message: "This model's maximum context length is 200000 tokens; your messages resulted in 205000 tokens",
    },
    codex: { message: 'The conversation has exceeded the maximum context length for this model' },
  },
  {
    name: 'client-error 4xx',
    expected: 'client-error',
    claude: { status: 400, message: 'invalid_request_error: Unsupported parameter: temperature is not supported' },
    codex: { message: 'invalid_request_error: Unsupported parameter: temperature is not supported' },
  },
  {
    name: 'truly unrecognized garbage',
    expected: 'unknown',
    claude: { status: 418, message: "I'm a teapot: the espresso machine ran out of coffee grounds" },
    codex: { message: "I'm a teapot: the espresso machine ran out of coffee grounds" },
  },
];

describe('provider classification conformance', () => {
  it('classifies the compiler stream-disconnect incident as network', () => {
    const message =
      'stream disconnected before completion: An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID 45b7b74a-8f41-4f6c-b633-d27daabb1a6f in your message.';
    expect(classifyCodexTurnError(undefined, message)).toBe('network');
    expect(classifyCodexTurnError(undefined, 'An unrecognized backend failure')).toBe('unknown');
  });

  for (const fixture of FIXTURES) {
    it(`${fixture.name} → '${fixture.expected}' on both adapters`, () => {
      const claudeResult = classifySdkError(fixture.claude);
      const codexResult = classifyCodexTurnError(fixture.codex.codexErrorInfo, fixture.codex.message);

      expect(claudeResult).toBe(fixture.expected);
      expect(codexResult).toBe(fixture.expected);
      if (fixture.expectedNot) {
        expect(claudeResult).not.toBe(fixture.expectedNot);
        expect(codexResult).not.toBe(fixture.expectedNot);
      }
      expect(codexResult).toBe(claudeResult);
    });
  }

  it('network fixtures never classify as unknown on codex — a known network blip must not page', () => {
    const networkFixtures = FIXTURES.filter((f) => f.expected === 'network');
    expect(networkFixtures.length).toBeGreaterThan(0);
    for (const fixture of networkFixtures) {
      const result = classifyCodexTurnError(fixture.codex.codexErrorInfo, fixture.codex.message);
      expect(result).not.toBe('unknown');
      expect(result).toBe('network');
    }
  });

  it('classifies a structured websocket error without throwing or losing its network retry bucket', () => {
    expect(() =>
      classifyCodexTurnError({ kind: 'network', error: 'tls handshake eof' }, 'websocket TLS EOF'),
    ).not.toThrow();
    expect(classifyCodexTurnError({ kind: 'network', error: 'tls handshake eof' }, 'websocket TLS EOF')).toBe(
      'network',
    );
    expect(classifyCodexTurnError({ detail: { arbitrary: true } }, 'novel failure')).toBe('unknown');
  });

  it('codex’s thrown connect-fatal error carries classification:network, not unknown (poll-loop.ts:953 regression)', () => {
    const err = new CodexConnectFatalError('⚠️ model backend connect failure');
    expect(hasProviderClassification(err)).toBe(true);
    expect(hasProviderClassification(err) && err.classification).toBe('network');
  });

  it('the shared turn-inactivity-timeout throw (both adapters call this same factory) carries classification:network', () => {
    const err = turnInactivityTimeoutError(8 * 60 * 1000);
    expect(hasProviderClassification(err)).toBe(true);
    expect(hasProviderClassification(err) && err.classification).toBe('network');
  });
});
