import fs from 'fs';

export interface RotationDecisionInput {
  path: string;
  startMs: number | null;
  maxBytes: number;
  maxAgeMs: number;
}

export function resolveRotationReason({ path, startMs, maxBytes, maxAgeMs }: RotationDecisionInput): string | null {
  let size: number;
  try {
    size = fs.statSync(path).size;
  } catch {
    return null;
  }

  if (size > maxBytes) {
    return `transcript ${(size / 1_048_576).toFixed(1)}MB > ${(maxBytes / 1_048_576).toFixed(0)}MB cap`;
  }

  if (Number.isFinite(maxAgeMs) && startMs !== null) {
    const ageMs = Date.now() - startMs;
    if (ageMs > maxAgeMs) {
      return `transcript ${(ageMs / 86_400_000).toFixed(1)}d old > ${(maxAgeMs / 86_400_000).toFixed(0)}d cap`;
    }
  }

  return null;
}
