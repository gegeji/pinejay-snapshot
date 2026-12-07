import { describe, expect, it } from 'vitest';

import { base32Encode, groupedBase32, hotp, matchTotpStep, normalizeTotpCode, otpauthUri, totpStep } from './totp.js';

const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');

describe('RFC 4226 HOTP', () => {
  it('matches the official six-digit vectors', () => {
    const expected = [
      '755224',
      '287082',
      '359152',
      '969429',
      '338314',
      '254676',
      '287922',
      '162583',
      '399871',
      '520489',
    ];
    expect(expected.map((_, counter) => hotp(RFC_SECRET, counter))).toEqual(expected);
  });
});

describe('RFC 6238 TOTP', () => {
  it.each([
    [59, '94287082'],
    [1_111_111_109, '07081804'],
    [1_111_111_111, '14050471'],
    [1_234_567_890, '89005924'],
    [2_000_000_000, '69279037'],
    [20_000_000_000, '65353130'],
  ])('matches the official SHA-1 vector at T=%i', (time, code) => {
    expect(hotp(RFC_SECRET, totpStep(time), 8)).toBe(code);
  });

  it('accepts one step of drift on either side and returns the matched step', () => {
    const now = 1_800_000_015;
    const current = totpStep(now);
    for (const delta of [-1, 0, 1]) {
      expect(matchTotpStep(RFC_SECRET, hotp(RFC_SECRET, current + delta), now)).toBe(current + delta);
    }
  });

  it('rejects codes two steps away', () => {
    const now = 1_800_000_015;
    const current = totpStep(now);
    expect(matchTotpStep(RFC_SECRET, hotp(RFC_SECRET, current - 2), now)).toBeNull();
    expect(matchTotpStep(RFC_SECRET, hotp(RFC_SECRET, current + 2), now)).toBeNull();
  });

  it('rejects anything but six digits, after removing spaces', () => {
    expect(normalizeTotpCode(' 123 456 ')).toBe('123456');
    expect(normalizeTotpCode('12345')).toBeNull();
    expect(normalizeTotpCode('1234567')).toBeNull();
    expect(normalizeTotpCode('12345a')).toBeNull();
    expect(matchTotpStep(RFC_SECRET, '', 1_800_000_000)).toBeNull();
  });
});

describe('otpauth encoding', () => {
  it('encodes base32 per RFC 4648 without padding', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Encode(RFC_SECRET)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(groupedBase32(RFC_SECRET)).toBe('GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ');
  });

  it('builds an otpauth URI with explicit parameters', () => {
    const uri = otpauthUri({ secret: RFC_SECRET, issuer: 'NanoClaw', account: 'nano.example.test' });
    const [label, query] = uri.split('?');
    expect(label).toBe('otpauth://totp/NanoClaw:nano.example.test');
    expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
      secret: base32Encode(RFC_SECRET),
      issuer: 'NanoClaw',
      algorithm: 'SHA1',
      digits: '6',
      period: '30',
    });
  });
});
