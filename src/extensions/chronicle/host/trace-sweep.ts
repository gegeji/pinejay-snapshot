import { apply as chronicleApply } from '../chronicle-writer.js';
import { flushPendingTraceStarts } from './chronicle-trace-emit.js';
import { log } from '../../../shared/log.js';

export function sweepChronicleTraces(): Promise<void> {
  return flushPendingTraceStarts()
    .then(() => chronicleApply({ op: 'sweep-traces', argv: [], actor: 'host-sweep' }))
    .then((result) => {
      if (!result.ok) {
        log.error('[sweep-traces] apply failed', { code: result.code, error: result.error });
      }
    })
    .catch((err) => {
      log.error('[sweep-traces] apply threw', { err });
    });
}
