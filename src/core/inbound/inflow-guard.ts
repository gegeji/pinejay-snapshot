export const ATTACHMENT_SIZE_LIMIT_BYTES = 25 * 1024 * 1024;
export const ATTACHMENT_RATE_LIMIT_PER_WINDOW = 20;
export const ATTACHMENT_RATE_WINDOW_MS = 5 * 60 * 1000;

export interface InflowRejection {
  reason: 'size' | 'rate';
  observed: number;
  limit: number;
  attachmentName: string | undefined;
}

export interface InflowResult {
  content: string;
  rejections: InflowRejection[];
}

const sessionWindows: Map<string, number[]> = new Map();

export function __resetInflowGuardStateForTest(): void {
  sessionWindows.clear();
}

function trimWindow(timestamps: number[], now: number): number[] {
  const cutoff = now - ATTACHMENT_RATE_WINDOW_MS;
  let i = 0;
  while (i < timestamps.length && timestamps[i] < cutoff) i++;
  return i === 0 ? timestamps : timestamps.slice(i);
}

function decodedBase64Length(b64: string): number {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

export function applyInflowGuards(
  sessionId: string,
  _messageId: string,
  contentStr: string,
  nowMs: number = Date.now(),
): InflowResult {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(contentStr);
  } catch {
    return { content: contentStr, rejections: [] };
  }
  const attachments = parsed.attachments as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { content: contentStr, rejections: [] };
  }

  const window = trimWindow(sessionWindows.get(sessionId) ?? [], nowMs);
  const rejections: InflowRejection[] = [];
  const kept: Array<Record<string, unknown>> = [];

  for (const att of attachments) {
    const name = typeof att.name === 'string' ? att.name : undefined;

    if (typeof att.data === 'string') {
      const bytes = decodedBase64Length(att.data);
      if (bytes > ATTACHMENT_SIZE_LIMIT_BYTES) {
        rejections.push({
          reason: 'size',
          observed: bytes,
          limit: ATTACHMENT_SIZE_LIMIT_BYTES,
          attachmentName: name,
        });
        continue;
      }
    }

    if (window.length >= ATTACHMENT_RATE_LIMIT_PER_WINDOW) {
      rejections.push({
        reason: 'rate',
        observed: window.length + 1,
        limit: ATTACHMENT_RATE_LIMIT_PER_WINDOW,
        attachmentName: name,
      });
      continue;
    }

    window.push(nowMs);
    kept.push(att);
  }

  sessionWindows.set(sessionId, window);
  parsed.attachments = kept;
  return { content: JSON.stringify(parsed), rejections };
}
