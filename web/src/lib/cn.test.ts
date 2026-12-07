import { describe, expect, it } from 'vitest';
import { cn } from './cn';

describe('cn', () => {
  it('keeps a design type style next to a text colour', () => {
    expect(cn('text-meta', 'text-text-muted')).toBe('text-meta text-text-muted');
    expect(cn('text-row text-text', 'text-h2')).toBe('text-text text-h2');
  });

  it('still lets a later text colour replace an earlier one', () => {
    expect(cn('text-text-muted', 'text-danger-text')).toBe('text-danger-text');
  });
});
