import { beforeEach, describe, expect, it } from 'vitest';

import {
  authorizeTestDeliveryCapture,
  clearTestDeliveryCaptures,
  registerTestDeliveryCapture,
  TEST_DELIVERY_CAPTURE_TTL_MS,
  testDeliveryCaptureAddress,
} from './test-delivery-capture.js';

const TOKEN = '00000000-0000-4000-8000-000000000002'; // gitleaks:allow -- Synthetic fixture or example; no live credential.

describe('inject-test delivery capture grants', () => {
  beforeEach(clearTestDeliveryCaptures);

  it('authorizes only the registered token and inbound message', () => {
    const address = testDeliveryCaptureAddress(TOKEN);
    expect(registerTestDeliveryCapture(address, 'cli-inbound-1', 1_000)).toBe(true);

    expect(
      authorizeTestDeliveryCapture(
        { channelType: address.channelType, platformId: address.platformId, inReplyTo: 'cli-inbound-1:talk_agent' },
        1_001,
      ),
    ).toEqual({ token: TOKEN });
    expect(
      authorizeTestDeliveryCapture(
        { channelType: address.channelType, platformId: address.platformId, inReplyTo: 'other-inbound' },
        1_001,
      ),
    ).toBeNull();
  });

  it('expires grants instead of creating a persistent destination', () => {
    const address = testDeliveryCaptureAddress(TOKEN);
    registerTestDeliveryCapture(address, 'cli-inbound-1', 1_000);

    expect(
      authorizeTestDeliveryCapture(
        { channelType: address.channelType, platformId: address.platformId, inReplyTo: 'cli-inbound-1' },
        1_000 + TEST_DELIVERY_CAPTURE_TTL_MS,
      ),
    ).toBeNull();
  });

  it('rejects malformed reserved addresses', () => {
    const address = testDeliveryCaptureAddress('not-a-uuid');
    expect(registerTestDeliveryCapture(address, 'cli-inbound-1')).toBe(false);
  });

  it('authorizes the channelType+platformId shape read off a messages_out row', () => {
    const address = testDeliveryCaptureAddress(TOKEN);
    registerTestDeliveryCapture(address, 'cli-inbound-2', 2_000);

    expect(
      authorizeTestDeliveryCapture(
        {
          channelType: address.channelType,
          platformId: address.platformId,
          inReplyTo: 'cli-inbound-2:qa_generic_topic_1133',
        },
        2_001,
      ),
    ).toEqual({ token: TOKEN });
  });

  it('rejects a matching address whose in_reply_to was dropped upstream (the 07-15..08-03 break form)', () => {
    const address = testDeliveryCaptureAddress(TOKEN);
    registerTestDeliveryCapture(address, 'cli-inbound-3', 3_000);

    expect(
      authorizeTestDeliveryCapture(
        { channelType: address.channelType, platformId: address.platformId, inReplyTo: null },
        3_001,
      ),
    ).toBeNull();
    expect(
      authorizeTestDeliveryCapture(
        { channelType: address.channelType, platformId: address.platformId, inReplyTo: '' },
        3_001,
      ),
    ).toBeNull();
  });
});
