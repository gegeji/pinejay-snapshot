import type { EudicWord } from '../eudic/types.js';
import type { WordbankPhrase } from './wordbank.js';
import { seededShuffle } from '../../shared/util/seeded-shuffle.js';

export function normalizeKey(expression: string): string {
  return expression.toLowerCase().replace(/\s+/g, ' ').trim();
}

export interface WordDailyItem {
  source: 'ai' | 'eudic';
  key: string;
  headword: string;
  ipa: string;
  explanation: string;
  simpleRewrite: string;
  context: string;
  contextSource: string;
}

export interface WordPool {
  phrases: WordbankPhrase[];
  eudic: EudicWord[];
}

export interface SampleOpts {
  count?: number;
  aiMax?: number;
  lastPushedAt?: Map<string, string>;
  seed?: string;
}

export function sampleWordDaily(pool: WordPool, opts: SampleOpts = {}): WordDailyItem[] {
  const count = opts.count ?? 10;
  const aiMax = opts.aiMax ?? count;
  const lastPushedAt = opts.lastPushedAt ?? new Map<string, string>();
  const seed = opts.seed ?? 'word-daily';

  const aiSorted = pool.phrases
    .filter((p) => p.expression.trim())
    .map((p) => ({ p, key: normalizeKey(p.expression) }))
    .sort((a, b) => {
      const r = pushRank(a.key, b.key, lastPushedAt);
      if (r !== 0) return r;
      return a.p.createdAt < b.p.createdAt ? 1 : a.p.createdAt > b.p.createdAt ? -1 : 0;
    });
  const aiKeys = new Set<string>();
  const aiItems: WordDailyItem[] = [];
  for (const { p, key } of aiSorted) {
    if (aiKeys.has(key)) continue;
    aiKeys.add(key);
    aiItems.push(toAiItem(p, key));
  }

  const eudicKeys = new Set<string>();
  const eudicUnique = pool.eudic
    .filter((w) => w.word.trim() && (w.exp.trim() || w.context.trim()))
    .map((w) => ({ w, key: normalizeKey(w.word) }))
    .filter((c) => !aiKeys.has(c.key))
    .filter((c) => {
      if (eudicKeys.has(c.key)) return false;
      eudicKeys.add(c.key);
      return true;
    });
  const eudicNever = seededShuffle(
    eudicUnique.filter((c) => !lastPushedAt.has(c.key)),
    seed || 'word-daily',
  );
  const eudicPushed = eudicUnique
    .filter((c) => lastPushedAt.has(c.key))
    .sort((a, b) => cmpStr(lastPushedAt.get(a.key)!, lastPushedAt.get(b.key)!));
  const eudicItems = [...eudicNever, ...eudicPushed].map((c) => toEudicItem(c.w, c.key));

  const aiTake = aiItems.slice(0, Math.min(aiMax, count));
  const need = Math.max(0, count - aiTake.length);
  return [...aiTake, ...eudicItems.slice(0, need)];
}

function toAiItem(p: WordbankPhrase, key: string): WordDailyItem {
  const quote = p.quote.trim();
  return {
    source: 'ai',
    key,
    headword: p.expression.trim(),
    ipa: '',
    explanation: p.explanation.trim(),
    simpleRewrite: p.simpleRewrite.trim(),
    context: quote,
    contextSource: quote ? p.source.title.trim() || 'source' : '',
  };
}

function toEudicItem(w: EudicWord, key: string): WordDailyItem {
  const context = w.context.trim();
  return {
    source: 'eudic',
    key,
    headword: w.word.trim(),
    ipa: w.phon.trim(),
    explanation: w.exp.trim(),
    simpleRewrite: '',
    context,
    contextSource: context ? '欧路笔记' : '',
  };
}

function pushRank(aKey: string, bKey: string, m: Map<string, string>): number {
  const a = m.get(aKey);
  const b = m.get(bKey);
  if (!a && b) return -1;
  if (a && !b) return 1;
  if (a && b) return cmpStr(a, b);
  return 0;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
