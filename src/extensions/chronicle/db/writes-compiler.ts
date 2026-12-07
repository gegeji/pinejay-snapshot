import { snapshotById, writeAudit } from './audit.js';
import { getWritableDb } from './connection.js';
import { releaseSessionClaims } from './fragment-claims.js';
import { nowIso, parseStringArray } from './helpers.js';
import { normalizeColumnValue } from './write-contract.js';

export interface AddCompilerRunInput {
  runAt?: string | null;
  scanRange?: string | null;
  fragmentsProcessed?: number | null;
  outcome: string;
  reasoning?: string | null;
  createdRequestIds?: string | null;
  model?: string | null;
  transcriptPath?: string | null;
  sessionId?: string | null;
}

export interface AddCompilerRunResult {
  id: number;
  message: string;
}

export function addCompilerRun(input: AddCompilerRunInput, actor: string): AddCompilerRunResult {
  const outcome = normalizeColumnValue('compiler_runs', 'outcome', input.outcome) as string;
  const runAt =
    input.runAt && input.runAt.length > 0
      ? (normalizeColumnValue('compiler_runs', 'run_at', input.runAt) as string)
      : nowIso();
  const db = getWritableDb();
  const createdIds = input.createdRequestIds && input.createdRequestIds.length > 0 ? input.createdRequestIds : '[]';
  const findingCount = parseStringArray(createdIds).length;
  const fragmentsProcessed = Number.isInteger(input.fragmentsProcessed) ? Number(input.fragmentsProcessed) : 0;

  const txn = db.transaction((): AddCompilerRunResult => {
    const info = db
      .prepare(
        `INSERT INTO compiler_runs
           (run_at, scan_range, fragments_processed, outcome, reasoning, created_request_ids, model, transcript_path)
         VALUES ($runAt, $scanRange, $fragmentsProcessed, $outcome, $reasoning, $createdIds, $model, $transcriptPath)`,
      )
      .run({
        runAt,
        scanRange: input.scanRange && input.scanRange.length > 0 ? input.scanRange : null,
        fragmentsProcessed,
        outcome,
        reasoning: input.reasoning ?? '',
        createdIds,
        model: input.model && input.model.length > 0 ? input.model : null,
        transcriptPath: input.transcriptPath && input.transcriptPath.length > 0 ? input.transcriptPath : null,
      });
    const id = Number(info.lastInsertRowid);
    releaseSessionClaims(db, input.sessionId);

    writeAudit(db, actor, {
      action: 'INSERT',
      tableName: 'compiler_runs',
      rowId: String(id),
      reason: 'add-compiler-run',
      oldValues: null,
      newValues: snapshotById(db, 'compiler_runs', id),
    });

    return {
      id,
      message: `Compiler run recorded (id=${id}, outcome=${outcome}, fragments=${fragmentsProcessed}, findings=${findingCount})`,
    };
  });

  return txn.immediate();
}

type CompilerOp = (argv: string[], actor: string) => { message: string };

export const COMPILER_OPS: Record<string, CompilerOp> = {
  'add-compiler-run': (argv, actor) => {
    const fragmentsRaw = argv[2];
    const result = addCompilerRun(
      {
        runAt: argv[0] || null,
        scanRange: argv[1] || null,
        fragmentsProcessed: fragmentsRaw && fragmentsRaw.length > 0 ? Number(fragmentsRaw) : 0,
        outcome: argv[3] ?? '',
        reasoning: argv[4] || null,
        createdRequestIds: argv[5] || null,
        model: argv[6] || null,
        transcriptPath: argv[7] || null,
        sessionId: argv[8] || null,
      },
      actor,
    );
    return { message: result.message };
  },
};
