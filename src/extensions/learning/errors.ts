export class LearningPreconditionError extends Error {
  readonly reason: string;
  readonly throwSite: string;
  readonly observed?: unknown;
  readonly required?: unknown;
  readonly operationType?: string;
  readonly courseKey?: string;
  readonly operationId?: string;

  constructor(
    message: string,
    opts: {
      reason: string;
      throwSite: string;
      observed?: unknown;
      required?: unknown;
      operationType?: string;
      courseKey?: string;
      operationId?: string;
    },
  ) {
    super(message);
    this.name = 'LearningPreconditionError';
    this.reason = opts.reason;
    this.throwSite = opts.throwSite;
    this.observed = opts.observed;
    this.required = opts.required;
    this.operationType = opts.operationType;
    this.courseKey = opts.courseKey;
    this.operationId = opts.operationId;
  }
}

function toEvidenceScalar(value: unknown): string | number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' || typeof value === 'number') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function learningPreconditionEvidence(err: LearningPreconditionError): Record<string, string | number> {
  const evidence: Record<string, string | number> = { underlyingReason: err.reason };
  const observed = toEvidenceScalar(err.observed);
  const required = toEvidenceScalar(err.required);
  if (observed !== undefined) evidence.preconditionObserved = observed;
  if (required !== undefined) evidence.preconditionRequired = required;
  if (err.operationType) evidence.operationType = err.operationType;
  if (err.courseKey) evidence.courseKey = err.courseKey;
  if (err.operationId) evidence.operationId = err.operationId;
  return evidence;
}
