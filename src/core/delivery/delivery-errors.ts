export class PermanentDeliveryError extends Error {
  readonly kind = 'PermanentDeliveryError' as const;
  readonly reason: string;
  readonly throwSite: string;
  readonly errorClass: string;
  readonly evidence?: Record<string, string | number>;

  constructor(
    message: string,
    opts: { reason: string; throwSite: string; errorClass: string; evidence?: Record<string, string | number> },
  ) {
    super(message);
    this.name = 'PermanentDeliveryError';
    this.reason = opts.reason;
    this.throwSite = opts.throwSite;
    this.errorClass = opts.errorClass;
    this.evidence = opts.evidence;
  }
}

export function assertDeliveryActionCaller(
  session: { readonly agent_group_id: string },
  allowedGroupIds: readonly string[],
  refusal: { readonly action: string; readonly reason: string; readonly throwSite: string; readonly message?: string },
): void {
  if (allowedGroupIds.includes(session.agent_group_id)) return;
  throw new PermanentDeliveryError(
    refusal.message ?? `${refusal.action} refused: agent group ${session.agent_group_id} may not send it`,
    {
      reason: refusal.reason,
      throwSite: refusal.throwSite,
      errorClass: 'AuthorizationError',
      evidence: { action: refusal.action, callerAgentGroupId: session.agent_group_id },
    },
  );
}

export class RetryAfterDeliveryError extends Error {
  readonly retryAfterMs: number | null;

  constructor(message: string, retryAfterMs: number | null, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RetryAfterDeliveryError';
    this.retryAfterMs =
      typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : null;
  }
}

export class DeadTargetDeliveryError extends PermanentDeliveryError {
  constructor(message: string, opts: { reason: string; throwSite: string; errorClass: string }) {
    super(message, opts);
    this.name = 'DeadTargetDeliveryError';
  }
}
