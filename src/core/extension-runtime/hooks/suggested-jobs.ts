/**
 * `provideSuggestedJobs`: the storage behind the `sessions` suggested-job
 * capabilities, supplied by one extension.
 *
 * Merge rule: exclusive. A second provider fails startup. Errors: a throwing
 * operation is recorded and rethrown to the capability's caller; the core's
 * transaction around `accept` rolls back with it.
 */
import type { SuggestedJobStore } from '../../../shared/contracts/host-capabilities.js';
import type { ApiPart, ExtensionScope } from '../extension-scope.js';
import { rethrow } from '../extension-scope.js';

export function suggestedJobsApi(scope: ExtensionScope): ApiPart<'provideSuggestedJobs'> {
  return {
    provideSuggestedJobs: (store) => {
      for (const operation of ['propose', 'get', 'accept', 'dismiss'] as const) {
        if (typeof store?.[operation] !== 'function') {
          throw new Error(`Invalid suggested-job store in ${scope.id}: ${operation} is missing`);
        }
      }
      if (scope.store.suggestedJobStore) {
        throw new Error(
          `Suggested jobs are provided by both ${scope.store.suggestedJobStore.extensionId} and ${scope.id}`,
        );
      }
      const guarded =
        <A extends unknown[], R>(name: string, run: (...args: A) => R, causation: (...args: A) => string) =>
        (...args: A): R =>
          scope.sync(`suggested-jobs/${name}`, { causationId: causation(...args) }, false, () => run(...args), rethrow);
      scope.store.suggestedJobStore = {
        extensionId: scope.id,
        store: Object.freeze<SuggestedJobStore>({
          propose: guarded('propose', store.propose, (_db, input) => input.id),
          get: guarded('get', store.get, (_db, id) => id),
          accept: guarded('accept', store.accept, (_db, id) => id),
          dismiss: guarded('dismiss', store.dismiss, (_db, id) => id),
        }),
      };
    },
  };
}
