import { describe, expect, it } from 'vitest';

import { extractTimezone } from './tz-from-claude.js';

describe('extractTimezone', () => {
  it('accepts a clean single-line IANA zone', () => {
    expect(extractTimezone('America/New_York')).toBe('America/New_York');
  });

  it('strips surrounding quotes and backticks Claude sometimes adds', () => {
    expect(extractTimezone('`Europe/London`')).toBe('Europe/London');
    expect(extractTimezone('"Asia/Jerusalem"')).toBe('Asia/Jerusalem');
    expect(extractTimezone("'Asia/Tokyo'")).toBe('Asia/Tokyo');
  });

  it('returns null for an explicit UNKNOWN reply', () => {
    expect(extractTimezone('UNKNOWN')).toBeNull();
  });

  it('returns null for a reply containing no valid IANA zone', () => {
    expect(extractTimezone('somewhere over the rainbow')).toBeNull();
  });

  it('takes the first valid-looking line when the reply has multiple lines', () => {
    const reply = 'Sure, here you go:\nAmerica/Chicago\nLet me know if wrong.';
    expect(extractTimezone(reply)).toBe('America/Chicago');
  });

  it('stops at UNKNOWN even if a later line looks plausible', () => {
    const reply = 'UNKNOWN\nAmerica/Chicago';
    expect(extractTimezone(reply)).toBeNull();
  });

  it('ignores blank lines while scanning', () => {
    const reply = '\n\nEurope/Paris\n';
    expect(extractTimezone(reply)).toBe('Europe/Paris');
  });

  it('returns null for an empty reply', () => {
    expect(extractTimezone('')).toBeNull();
  });
});
