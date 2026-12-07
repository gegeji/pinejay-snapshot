import { describe, expect, it } from 'vitest';

import { formatCompactNumber, formatCost, formatExactNumber } from './format';

describe('formatCompactNumber (token KPI hero)', () => {
  it('compacts large counts and passes small ones through', () => {
    expect(formatCompactNumber(1_840_000)).toBe('1.84M');
    expect(formatCompactNumber(412)).toBe('412');
  });
  it('renders em-dash for null/NaN', () => {
    expect(formatCompactNumber(null)).toBe('—');
    expect(formatCompactNumber(undefined)).toBe('—');
    expect(formatCompactNumber(Number.NaN)).toBe('—');
  });
});

describe('formatExactNumber (breakdown rows)', () => {
  it('uses thousands separators', () => {
    expect(formatExactNumber(12003)).toBe('12,003');
    expect(formatExactNumber(0)).toBe('0');
    expect(formatExactNumber(null)).toBe('—');
  });
});

describe('formatCost', () => {
  it('keeps 4 decimals for sub-cent costs so they do not collapse to $0.01', () => {
    expect(formatCost(0.0098)).toBe('$0.0098');
  });
  it('uses 2 decimals at/above $1', () => {
    expect(formatCost(4.12)).toBe('$4.12');
  });
  it('writes an estimated (codex) cost as "about" in words', () => {
    expect(formatCost(0.0098, true)).toBe('约 $0.0098');
  });
  it('renders em-dash for unknown cost', () => {
    expect(formatCost(null)).toBe('—');
    expect(formatCost(null, true)).toBe('—');
  });
});
