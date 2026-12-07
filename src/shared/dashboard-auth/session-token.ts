import crypto from 'crypto';

export type SessionTokenType = 'at' | 'rt';

export interface SessionTokenPayload {
  sub: string;
  provider: string;
  typ: SessionTokenType;
  iat: number;
  exp: number;
  cap?: number;
  auth?: number;
}

function signEncoded(secret: Buffer, encodedPayload: string): string {
  return crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
}

export function issueSessionToken(secret: Buffer, payload: SessionTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${encoded}.${signEncoded(secret, encoded)}`;
}

export function verifySessionToken(
  secret: Buffer,
  token: string,
  expectedType: SessionTokenType,
  nowSeconds: number,
): SessionTokenPayload | null {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  const encoded = token.slice(0, dot);
  const providedSig = token.slice(dot + 1);
  const expectedSig = signEncoded(secret, encoded);

  const provided = Buffer.from(providedSig);
  const expected = Buffer.from(expectedSig);
  if (provided.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(provided, expected)) return null;

  let payload: SessionTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionTokenPayload;
  } catch {
    return null;
  }
  if (!payload || payload.typ !== expectedType) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) return null;
  if (typeof payload.cap === 'number' && payload.cap <= nowSeconds) return null;
  if (typeof payload.sub !== 'string' || typeof payload.provider !== 'string') return null;
  return payload;
}
