import { describe, expect, it } from 'vitest';

import { detectUrgency, type UrgencyConfig, type UrgencyEmail } from './urgent.js';

const baseEmail: UrgencyEmail = {
  from_email: 'friend@example.test',
  subject: 'hello',
  importance: 'normal',
  starred: false,
};

function config(overrides: Partial<UrgencyConfig> = {}): UrgencyConfig {
  return {
    urgent_senders: [],
    urgent_keywords: [],
    ...overrides,
  };
}

describe('detectUrgency', () => {
  it('matches configured sender fragments case-insensitively', () => {
    expect(
      detectUrgency(
        {
          ...baseEmail,
          from_email: 'Boss@Example.Test',
        },
        config({ urgent_senders: ['boss@example'] }),
      ),
    ).toBe(true);
  });

  it('matches configured subject keywords case-insensitively', () => {
    expect(
      detectUrgency(
        {
          ...baseEmail,
          subject: 'Production INCIDENT update',
        },
        config({ urgent_keywords: ['incident'] }),
      ),
    ).toBe(true);
  });

  it('does not treat provider high-importance as urgent unless explicitly enabled', () => {
    expect(detectUrgency({ ...baseEmail, importance: 'high' }, config())).toBe(false);
    expect(detectUrgency({ ...baseEmail, importance: 'high' }, config({ provider_importance_is_urgent: true }))).toBe(
      true,
    );
  });

  it('treats starred messages as urgent', () => {
    expect(detectUrgency({ ...baseEmail, starred: true }, config())).toBe(true);
  });

  it('returns false when no rule matches', () => {
    expect(detectUrgency(baseEmail, config())).toBe(false);
  });
});
