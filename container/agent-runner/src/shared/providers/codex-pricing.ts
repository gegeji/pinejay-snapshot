export interface CodexPriceRate {
  input: number;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number;
}

export interface CodexPriceCard {
  prefix: string;
  standard: CodexPriceRate;
  longContext?: CodexPriceRate;
}

export const CODEX_PRICE_CATALOG_VERIFIED_ON = '2026-11-28';
export const CODEX_PRICE_CATALOG: ReadonlyArray<CodexPriceCard> = [
  {
    prefix: 'gpt-6.2-sol',
    standard: { input: 2.0, cacheRead: 0.1, cacheWrite: 2.5, output: 10.0 },
    longContext: { input: 4.0, cacheRead: 0.2, cacheWrite: 5.0, output: 15.0 },
  },
  {
    prefix: 'gpt-6.1-sol',
    standard: { input: 2.0, cacheRead: 0.1, cacheWrite: 2.5, output: 10.0 },
    longContext: { input: 4.0, cacheRead: 0.2, cacheWrite: 5.0, output: 15.0 },
  },
  {
    prefix: 'gpt-6-astra',
    standard: { input: 10.0, cacheRead: 1.0, cacheWrite: 12.5, output: 50.0 },
    longContext: { input: 20.0, cacheRead: 2.0, cacheWrite: 25.0, output: 75.0 },
  },
  {
    prefix: 'gpt-6-sol',
    standard: { input: 2.0, cacheRead: 0.2, cacheWrite: 2.5, output: 10.0 },
    longContext: { input: 4.0, cacheRead: 0.4, cacheWrite: 5.0, output: 15.0 },
  },
  {
    prefix: 'gpt-6-luna',
    standard: { input: 0.1, cacheRead: 0.01, cacheWrite: 0.125, output: 0.5 },
    longContext: { input: 0.2, cacheRead: 0.02, cacheWrite: 0.25, output: 0.75 },
  },
  {
    prefix: 'gpt-5.6-sol',
    standard: { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 30.0 },
    longContext: { input: 10.0, cacheRead: 1.0, cacheWrite: 12.5, output: 45.0 },
  },
  {
    prefix: 'gpt-5.6',
    standard: { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 30.0 },
    longContext: { input: 10.0, cacheRead: 1.0, cacheWrite: 12.5, output: 45.0 },
  },
  {
    prefix: 'gpt-5.6-terra',
    standard: { input: 2.5, cacheRead: 0.25, cacheWrite: 3.125, output: 15.0 },
    longContext: { input: 5.0, cacheRead: 0.5, cacheWrite: 6.25, output: 22.5 },
  },
  {
    prefix: 'gpt-5.6-luna',
    standard: { input: 1.0, cacheRead: 0.1, cacheWrite: 1.25, output: 6.0 },
    longContext: { input: 2.0, cacheRead: 0.2, cacheWrite: 2.5, output: 9.0 },
  },
  {
    prefix: 'gpt-5.5-pro',
    standard: { input: 30.0, cacheRead: null, cacheWrite: null, output: 180.0 },
    longContext: { input: 60.0, cacheRead: null, cacheWrite: null, output: 270.0 },
  },
  {
    prefix: 'gpt-5.5',
    standard: { input: 5.0, cacheRead: 0.5, cacheWrite: null, output: 30.0 },
    longContext: { input: 10.0, cacheRead: 1.0, cacheWrite: null, output: 45.0 },
  },
  {
    prefix: 'gpt-5.4-pro',
    standard: { input: 30.0, cacheRead: null, cacheWrite: null, output: 180.0 },
    longContext: { input: 60.0, cacheRead: null, cacheWrite: null, output: 270.0 },
  },
  {
    prefix: 'gpt-5.4-mini',
    standard: { input: 0.75, cacheRead: 0.075, cacheWrite: null, output: 4.5 },
  },
  {
    prefix: 'gpt-5.4-nano',
    standard: { input: 0.2, cacheRead: 0.02, cacheWrite: null, output: 1.25 },
  },
  {
    prefix: 'gpt-5.4',
    standard: { input: 2.5, cacheRead: 0.25, cacheWrite: null, output: 15.0 },
    longContext: { input: 5.0, cacheRead: 0.5, cacheWrite: null, output: 22.5 },
  },
  {
    prefix: 'gpt-5.3-codex',
    standard: { input: 1.75, cacheRead: 0.175, cacheWrite: null, output: 14.0 },
  },
  {
    prefix: 'gpt-5.2-codex',
    standard: { input: 1.75, cacheRead: 0.175, cacheWrite: null, output: 14.0 },
  },
  {
    prefix: 'gpt-5.1-codex-mini',
    standard: { input: 0.25, cacheRead: 0.025, cacheWrite: null, output: 2.0 },
  },
  {
    prefix: 'gpt-5.1-codex',
    standard: { input: 1.25, cacheRead: 0.125, cacheWrite: null, output: 10.0 },
  },
  {
    prefix: 'gpt-5-codex',
    standard: { input: 1.25, cacheRead: 0.125, cacheWrite: null, output: 10.0 },
  },
  {
    prefix: 'codex-mini-latest',
    standard: { input: 1.5, cacheRead: 0.375, cacheWrite: null, output: 6.0 },
  },
];

const LONG_CONTEXT_INPUT_THRESHOLD = 272_000;

export interface CodexTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

function lookupCard(model: string): CodexPriceCard | null {
  let best: { len: number; card: CodexPriceCard } | null = null;
  for (const card of CODEX_PRICE_CATALOG) {
    if (model.startsWith(card.prefix) && (!best || card.prefix.length > best.len)) {
      best = { len: card.prefix.length, card };
    }
  }
  return best?.card ?? null;
}

function selectRate(card: CodexPriceCard, inputTokens: number): CodexPriceRate {
  return inputTokens > LONG_CONTEXT_INPUT_THRESHOLD && card.longContext ? card.longContext : card.standard;
}

export function estimateCodexCostUsd(model: string, u: CodexTokenUsage): number | null {
  const card = lookupCard(model);
  if (!card) return null;
  const rate = selectRate(card, u.inputTokens);
  const uncachedInput = Math.max(0, u.inputTokens - u.cachedInputTokens);
  const cacheReadRate = rate.cacheRead ?? rate.input;
  return (uncachedInput * rate.input + u.cachedInputTokens * cacheReadRate + u.outputTokens * rate.output) / 1_000_000;
}

export function estimateCodexTurnCostUsd(model: string, requests: readonly CodexTokenUsage[]): number | null {
  let sum = 0;
  for (const request of requests) {
    const cost = estimateCodexCostUsd(model, request);
    if (cost === null) return null;
    sum += cost;
  }
  return sum;
}
