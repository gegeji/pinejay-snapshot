/**
 * `events.record` and `registerEventKinds`: runtime events an extension
 * writes, and the kinds it declares for the Runtime Board.
 *
 * Merge rule: event kinds are exclusive per kind. Recording is a direct
 * write through the Host's event sink, tagged with the extension id.
 */
import { extensionCausationId } from '../../../shared/contracts/extension-context.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { unique } from '../extension-scope.js';

export function eventsApi(scope: ExtensionScope): ApiPart<'events' | 'registerEventKinds'> {
  return {
    events: Object.freeze({
      record(context, event) {
        return scope.record({
          ...event,
          detail: { ...event.detail, componentId: scope.id },
          taskId: context.taskId,
          causationId: extensionCausationId(context),
          agentGroupId: event.agentGroupId ?? context.agentGroupId,
          sessionId: event.sessionId ?? context.sessionId,
        });
      },
    }),
    registerEventKinds: (kinds) => {
      for (const kind of kinds) {
        if (!kind?.kind || !kind.description) throw new Error(`Invalid event kind in ${scope.id}`);
        unique(
          'event kind',
          scope.store.eventKinds.map((entry) => entry.kind.kind),
          kind.kind,
        );
        scope.store.eventKinds.push({ extensionId: scope.id, kind: Object.freeze({ ...kind }) });
      }
    },
  };
}
