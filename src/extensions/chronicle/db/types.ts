export const AUDITOR_AXES = ['person', 'time_window', 'relation_chain', 'theme_line'] as const;
export const AUDITOR_SEED_KINDS = [...AUDITOR_AXES, 'entity'] as const;

export type ChronicleAction = 'INSERT' | 'UPDATE' | 'DELETE' | 'EXISTING';

export type ChronicleApplyResult =
  | { ok: true; stdout: string; durationMs: number }
  | {
      ok: false;
      error: string;
      code: ChronicleErrorCode;
      stderr?: string;
      exitCode?: number;
      failureClass?: 'upstream-transient';
    };

export type ChronicleErrorCode =
  | 'UNKNOWN_OP'
  | 'CHRONICLE_WRITE_TIMEOUT'
  | 'CHRONICLE_WRITE_NONZERO_EXIT'
  | 'CHRONICLE_WRITE_SPAWN_FAILED'
  | 'CHRONICLE_INVALID_INPUT'
  | 'CHRONICLE_NOT_FOUND'
  | 'CHRONICLE_INTERNAL_ERROR';

export type ChronicleQueryResult =
  { ok: true; payload: unknown; durationMs: number } | { ok: false; error: string; code: ChronicleErrorCode };

export type { QueryTable } from '../../../shared/contracts/shared/chronicle-wire.js';
