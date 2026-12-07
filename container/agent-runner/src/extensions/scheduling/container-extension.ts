import path from 'path';

import { defineContainerExtension } from '../../shared/container-extensions.js';
import { currentTurnForBatch } from '../../core/current-turn-batch.js';
import { getCurrentTurn, setCurrentTurn, setNoCurrentTurn } from '../../core/db/current-turn.js';
import { markCompleted } from '../../core/db/messages-in.js';
import {
  acknowledgeHostTaskCancel,
  readCurrentTaskCancelRequest,
  type HostTaskCancelRequest,
} from '../../core/host-task-cancel.js';
import { getRuntimeContext } from '../../core/runtime-context.js';
import { newId } from '@shared/ids.js';
import { applyPreTaskScripts, runScript } from './task-script.js';

function log(msg: string): void {
  console.error(`[poll-loop] ${msg}`);
}

export const schedulingContainerExtension = defineContainerExtension({
  id: 'scheduling',
  owner: 'scheduling',
  setup(api) {
    api.on('before_agent_start', {
      name: 'pre-task-script',
      timeoutMs: null,
      async handle({ batch, cwd }) {
        const messages = [...batch];
        const scriptCancellations: HostTaskCancelRequest[] = [];
        const preTask = await applyPreTaskScripts(messages, async (script, taskId) => {
          const task = messages.find((message) => message.id === taskId)!;
          const context = getRuntimeContext();
          setCurrentTurn(currentTurnForBatch([task], context.sessionId, newId('turn'), new Date().toISOString()));
          const controller = new AbortController();
          let cancellation: HostTaskCancelRequest | undefined;
          const checkCancellation = () => {
            if (cancellation) return;
            const turn = getCurrentTurn();
            const request = turn && readCurrentTaskCancelRequest(path.dirname(cwd ?? '/workspace/agent'), turn);
            if (request) {
              cancellation = request;
              controller.abort();
            }
          };
          const timer = setInterval(checkCancellation, 100);
          try {
            checkCancellation();
            return await runScript(script, taskId, controller.signal);
          } finally {
            clearInterval(timer);
            setNoCurrentTurn(context.sessionId);
            if (cancellation) {
              markCompleted([taskId]);
              acknowledgeHostTaskCancel(cancellation, 'cancelled');
              scriptCancellations.push(cancellation);
            }
          }
        });
        if (preTask.skipped.length > 0) {
          markCompleted(preTask.skipped.filter((id) => !scriptCancellations.some((request) => request.taskId === id)));
          log(`Pre-task script skipped ${preTask.skipped.length} task(s): ${preTask.skipped.join(', ')}`);
        }
        return { decision: 'continue', batch: preTask.keep };
      },
    });
  },
});
