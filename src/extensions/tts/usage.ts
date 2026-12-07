import fs from 'node:fs';
import path from 'node:path';

import type { ExpressiveUsage } from './google-tts.js';

export interface TtsMonthUsage {
  month: string;
  standard: { chars: number; requests: number };
  expressive: { promptTokens: number; audioTokens: number; textTokens: number; usd: number; requests: number };
}

export interface ExpressivePrices {
  inPerMillion: number;
  outPerMillion: number;
}

export function monthKey(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  return `${year}-${month}`;
}

export function expressiveCostUsd(usage: ExpressiveUsage, prices: ExpressivePrices): number {
  return (
    (usage.promptTokens * prices.inPerMillion + (usage.audioTokens + usage.textTokens) * prices.outPerMillion) /
    1_000_000
  );
}

function empty(month: string): TtsMonthUsage {
  return {
    month,
    standard: { chars: 0, requests: 0 },
    expressive: { promptTokens: 0, audioTokens: 0, textTokens: 0, usd: 0, requests: 0 },
  };
}

export class TtsUsageLedger {
  constructor(
    private readonly dir: string,
    private readonly timeZone: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private file(month: string): string {
    return path.join(this.dir, `usage-${month}.json`);
  }

  current(): TtsMonthUsage {
    const month = monthKey(this.now(), this.timeZone);
    let raw: string;
    try {
      raw = fs.readFileSync(this.file(month), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty(month);
      throw err;
    }
    const parsed = JSON.parse(raw) as Partial<TtsMonthUsage>;
    const base = empty(month);
    return {
      month,
      standard: { ...base.standard, ...parsed.standard },
      expressive: { ...base.expressive, ...parsed.expressive },
    };
  }

  addStandard(chars: number): void {
    this.update((usage) => {
      usage.standard.chars += chars;
      usage.standard.requests += 1;
    });
  }

  addExpressive(tokens: ExpressiveUsage, prices: ExpressivePrices): void {
    this.update((usage) => {
      usage.expressive.promptTokens += tokens.promptTokens;
      usage.expressive.audioTokens += tokens.audioTokens;
      usage.expressive.textTokens += tokens.textTokens;
      usage.expressive.usd += expressiveCostUsd(tokens, prices);
      usage.expressive.requests += 1;
    });
  }

  private update(apply: (usage: TtsMonthUsage) => void): void {
    const usage = this.current();
    apply(usage);
    fs.mkdirSync(this.dir, { recursive: true });
    const target = this.file(usage.month);
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(usage, null, 2)}\n`);
    fs.renameSync(temp, target);
  }
}
