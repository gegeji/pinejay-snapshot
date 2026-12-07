import type { DeliveryAddress } from '../../shared/channels/adapter.js';

export const TEST_DELIVERY_CAPTURE_CHANNEL = 'nanoclaw-test-capture';
export const STALE_RUNTIME_LEARNING_SUPPRESSION_ID = 'suppressed:stale-runtime-learning';
const TEST_DELIVERY_CAPTURE_PREFIX = 'inject-test:';
export const TEST_DELIVERY_CAPTURE_TTL_MS = 30 * 60 * 1000;

interface CaptureGrant {
  inboundMessageId: string;
  expiresAtMs: number;
}

const grants = new Map<string, CaptureGrant>();

function tokenFromAddress(address: Pick<DeliveryAddress, 'channelType' | 'platformId'>): string | null {
  if (address.channelType !== TEST_DELIVERY_CAPTURE_CHANNEL) return null;
  if (!address.platformId.startsWith(TEST_DELIVERY_CAPTURE_PREFIX)) return null;
  const token = address.platformId.slice(TEST_DELIVERY_CAPTURE_PREFIX.length);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token) ? token : null;
}

function pruneExpired(nowMs: number): void {
  for (const [token, grant] of grants) {
    if (grant.expiresAtMs <= nowMs) grants.delete(token);
  }
}

export function testDeliveryCaptureAddress(token: string): DeliveryAddress {
  return {
    channelType: TEST_DELIVERY_CAPTURE_CHANNEL,
    platformId: `${TEST_DELIVERY_CAPTURE_PREFIX}${token}`,
    threadId: null,
  };
}

export function registerTestDeliveryCapture(
  address: DeliveryAddress,
  inboundMessageId: string,
  nowMs = Date.now(),
): boolean {
  pruneExpired(nowMs);
  const token = tokenFromAddress(address);
  if (!token || !inboundMessageId) return false;
  grants.set(token, {
    inboundMessageId,
    expiresAtMs: nowMs + TEST_DELIVERY_CAPTURE_TTL_MS,
  });
  return true;
}

export function authorizeTestDeliveryCapture(
  input: {
    channelType: string | null;
    platformId: string | null;
    inReplyTo: string | null;
  },
  nowMs = Date.now(),
): { token: string } | null {
  pruneExpired(nowMs);
  if (!input.channelType || !input.platformId || !input.inReplyTo) return null;
  const token = tokenFromAddress({ channelType: input.channelType, platformId: input.platformId });
  if (!token) return null;
  const grant = grants.get(token);
  if (
    !grant ||
    (grant.inboundMessageId !== input.inReplyTo && !input.inReplyTo.startsWith(`${grant.inboundMessageId}:`))
  ) {
    return null;
  }
  return { token };
}

export function clearTestDeliveryCaptures(): void {
  grants.clear();
}
