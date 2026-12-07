import { describe, expect, it } from 'vitest';
import { formatFullDateTime } from './format';

describe('formatFullDateTime', () => {
  it('writes the local date and clock to the second', () => {
    const local = new Date(2026, 9, 30, 14, 2, 7);
    expect(formatFullDateTime(local.toISOString())).toBe('2026-10-30 14:02:07');
  });
  it('shows an em-dash for empty input and echoes unparsable text', () => {
    expect(formatFullDateTime(null)).toBe('—');
    expect(formatFullDateTime('not a time')).toBe('not a time');
  });
});
