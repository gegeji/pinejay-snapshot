import { currentTaskContext } from './diagnostic/task-context.js';
import type { ProviderEvent } from '../shared/providers/types.js';
import { severityForSdkClassification, writeStructuredError } from './structured-events.js';

function log(msg: string): void {
  console.error(`[poll-loop] ${msg}`);
}

export function logProviderEvent(event: ProviderEvent, providerName?: string, retryStreak?: number): void {
  switch (event.type) {
    case 'init':
      log(`Session: ${event.continuation}`);
      break;
    case 'result':
      log(`Result: ${event.text ? event.text.slice(0, 200) : '(empty)'}`);
      break;
    case 'generated-image':
      log(`Generated image: ${event.filename} (${event.path})`);
      break;
    case 'error': {
      log(
        `Error: ${event.message}${event.classification ? ` (${event.classification})` : ''}${
          event.retryInFlight ? ' [retry-in-flight]' : ''
        }`,
      );
      const classification = event.classification ?? 'unknown';
      writeStructuredError({
        severity: severityForSdkClassification(classification),
        summary: `Agent SDK error: ${classification}`,
        taskId: currentTaskContext()?.taskId ?? null,
        detail: {
          kind: 'agent.sdk-error',
          classification,
          model: event.model,
          requestId: event.requestId,
          rawMessage: event.message,
          provider: providerName,
          retryStreak,
          retryInFlight: event.retryInFlight,
        },
      });
      break;
    }
    case 'progress':
      log(`Progress: ${event.message}`);
      break;
    case 'compacted':
      log(`Compacted: ${event.text}`);
      break;
  }
}
