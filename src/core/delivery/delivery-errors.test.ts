import { describe, expect, it } from 'vitest';

import { DeadTargetDeliveryError, PermanentDeliveryError } from './delivery-errors.js';

describe('PermanentDeliveryError', () => {
  it('populates message + reason + throwSite + errorClass', () => {
    const err = new PermanentDeliveryError('something deterministic', {
      reason: 'unknown-messaging-group',
      throwSite: 'src/core/delivery/delivery.ts:deliverMessage:unknown-messaging-group',
      errorClass: 'ConfigError',
    });

    expect(err.message).toBe('something deterministic');
    expect(err.reason).toBe('unknown-messaging-group');
    expect(err.throwSite).toBe('src/core/delivery/delivery.ts:deliverMessage:unknown-messaging-group');
    expect(err.errorClass).toBe('ConfigError');
    expect(err.name).toBe('PermanentDeliveryError');
    expect(err.kind).toBe('PermanentDeliveryError');
  });

  it('is still an Error so catch-all error handlers continue to log it', () => {
    const err = new PermanentDeliveryError('payload bad', {
      reason: 'invalid-briefing-payload',
      throwSite: 'src/extensions/feeds/delivery-handlers.ts:handleEmitDailyBriefing:invalid-payload',
      errorClass: 'ValidationError',
    });
    expect(err).toBeInstanceOf(PermanentDeliveryError);
    expect(err).toBeInstanceOf(Error);
    expect(err.stack).toContain('PermanentDeliveryError');
  });
});

describe('DeadTargetDeliveryError', () => {
  it('is-a PermanentDeliveryError so the existing cancel-not-retry catch arm still matches', () => {
    const err = new DeadTargetDeliveryError('chat gone', {
      reason: 'telegram-forbidden',
      throwSite: 'src/core/channels/telegram.ts:1',
      errorClass: 'DeadTargetError',
    });
    expect(err).toBeInstanceOf(DeadTargetDeliveryError);
    expect(err).toBeInstanceOf(PermanentDeliveryError);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('DeadTargetDeliveryError');
  });

  it('a plain PermanentDeliveryError is NOT a DeadTargetDeliveryError (no false-positive dead-target marking)', () => {
    const err = new PermanentDeliveryError('unrelated permanent failure', {
      reason: 'unknown-messaging-group',
      throwSite: 'src/core/delivery/delivery.ts:1',
      errorClass: 'ConfigError',
    });
    expect(err).not.toBeInstanceOf(DeadTargetDeliveryError);
  });
});
