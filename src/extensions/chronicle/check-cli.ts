import { currentAutofixState, kickCheckFunnel, checkSettings } from './check-funnel.js';
import { callBudget, coverageTotals, requestRecheck, setAutofixMode } from './db/check-suspects.js';
import { getReadonlyDb, getWritableDb } from './db/connection.js';
import { nowIso } from './db/helpers.js';

interface CliContext {
  caller: string;
}

export function checkCliCommand() {
  return {
    name: 'chronicle-check',
    description:
      'Show the system check: budget, coverage, suspects by state and the automatic correction gate. ' +
      '--autofix off|first_batch|on sets the gate (first_batch counts ten corrections from now and stops); ' +
      '--recheck <fragment id>[,<id>…] screens those fragments first.',
    access: 'hidden' as const,
    parseArgs: (raw: Record<string, unknown>) => ({
      autofix: typeof raw.autofix === 'string' ? raw.autofix : '',
      recheck: typeof raw.recheck === 'string' || typeof raw.recheck === 'number' ? String(raw.recheck) : '',
    }),
    handler: async (args: unknown, ctx: CliContext) => {
      if (ctx.caller !== 'host') throw new Error('Only the operator can use chronicle-check');
      const { autofix, recheck } = args as { autofix: string; recheck: string };
      if (autofix) setAutofixMode(getWritableDb(), autofix, 'operator', nowIso());
      if (recheck) {
        const ids = recheck
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isSafeInteger(n) && n > 0);
        if (ids.length === 0) throw new Error('--recheck <fragment id>[,<id>…]');
        requestRecheck(getWritableDb(), ids);
        kickCheckFunnel();
      }
      const db = getReadonlyDb();
      const states = db.prepare('SELECT state, COUNT(*) AS n FROM check_suspects GROUP BY state').all();
      return {
        settings: checkSettings(),
        budget: callBudget(db, checkSettings().dailyCalls),
        fragments: coverageTotals(db, 'fragment'),
        entities: coverageTotals(db, 'entity'),
        suspects: states,
        autofix: currentAutofixState(db),
      };
    },
  };
}
