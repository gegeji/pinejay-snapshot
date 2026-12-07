export type RequestFrame = {
  id: string;
  command: string;
  args: Record<string, unknown>;
};

export type ResponseFrame =
  | { id: string; ok: true; data: unknown }
  | {
      id: string;
      ok: false;
      error: { code: ErrorCode; message: string; details?: unknown };
    };

export type ErrorCode =
  | 'unknown-command'
  | 'invalid-args'
  | 'permission-denied'
  | 'forbidden'
  | 'approval-pending'
  | 'not-found'
  | 'handler-error'
  | 'transport-error';

export type CallerContext =
  | { caller: 'host' }
  | {
      caller: 'agent';
      sessionId: string;
      agentGroupId: string;
      messagingGroupId: string;
    };

export function splitNclArgv(argv: readonly string[]): {
  positional: string[];
  args: Record<string, unknown>;
  json: boolean;
} {
  const positional: string[] = [];
  const args: Record<string, unknown> = {};
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') {
      json = true;
      continue;
    }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
      continue;
    }
    positional.push(a);
  }
  return { positional, args, json };
}
