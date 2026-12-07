export interface ExtensionContext {
  readonly turnId?: string | null;
  readonly taskId?: string | null;
  readonly deliveryId?: string | null;
  readonly causationId?: string | null;
  readonly agentGroupId?: string | null;
  readonly sessionId?: string | null;
}

export function extensionCausationId(context: ExtensionContext): string | null {
  return context.causationId ?? context.deliveryId ?? context.taskId ?? context.turnId ?? null;
}
