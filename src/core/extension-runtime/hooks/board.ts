/**
 * The Runtime Board's extension points: `registerBoardRoute`,
 * `registerBoardWriteBackends`, `registerSessionEvidenceReader` and, for
 * extensions that declare `board`, `contributePanel`.
 *
 * Merge rules:
 * - Routes: first match. The board serves a request with the first route
 *   whose prefix (and `matches`, if any) fits, in registration order; exact
 *   duplicate prefixes fail startup. An extension that nests one prefix in
 *   another registers the narrower one first.
 * - Route endpoints: each route lists what it serves for the panel API index.
 *   An empty list, a bad pattern or a path outside the prefix fails startup;
 *   a request that fits no listed endpoint is answered 404 before `handle`,
 *   so an endpoint missing from the index does not work either.
 * - Write backends: exclusive per operation.
 * - Session evidence readers: exclusive per name; the board asks every one.
 * - Panel contributions: collected in registration order and checked once
 *   all extensions have set up (`panelCompositionProblems`).
 *
 * Errors: a throwing access predicate fails closed (keeps the loopback-token
 * requirement, is refused on the public listener, keeps the public session
 * requirement); a throwing matcher lets the request fall through to the
 * board. A failing handler or reader is recorded and rethrown.
 */
import {
  endpointPatternProblems,
  findBoardEndpoint,
  type BoardEndpoint,
} from '../../../shared/contracts/shared/board-endpoints.js';
import { panelCompositionProblems, type PanelContributionInput } from '../../../shared/contracts/shared/panel.js';
import type { HostExtensionAPI } from '../../../shared/contracts/host-extension.js';
import { isParameterlessMessageKey } from '../../../shared/i18n/messages.js';
import type { ApiPart, ExtensionScope, RegistrationStore } from '../extension-scope.js';
import { rethrow, unique } from '../extension-scope.js';

export function boardApi(
  scope: ExtensionScope,
): ApiPart<'registerBoardRoute' | 'registerBoardWriteBackends' | 'registerSessionEvidenceReader'> {
  const { store } = scope;
  return {
    registerBoardRoute: (route) => {
      unique(
        'board route',
        store.boardRoutes.map((entry) => entry.route.pathPrefix),
        route.pathPrefix,
      );
      const endpointProblems = boardEndpointProblems(route.pathPrefix, route.endpoints);
      if (endpointProblems.length > 0) {
        throw new Error(
          `Invalid endpoints of board route ${route.name} in ${scope.id}: ${endpointProblems.join('; ')}`,
        );
      }
      const { tokenExempt, publicDenied, publicExempt, matches, machineToken } = route;
      const predicate =
        (name: string, run: (method: string, pathname: string) => boolean, onFailure: boolean) =>
        (method: string, pathname: string) =>
          scope.sync(
            `board-route/${route.name}/${name}`,
            { causationId: pathname },
            true,
            () => run(method, pathname),
            () => onFailure,
          );
      store.boardRoutes.push({
        extensionId: scope.id,
        route: {
          ...route,
          matches: matches ? predicate('matches', matches, false) : undefined,
          tokenExempt: tokenExempt ? predicate('tokenExempt', tokenExempt, false) : undefined,
          publicDenied: publicDenied ? predicate('publicDenied', publicDenied, true) : undefined,
          publicExempt: publicExempt ? predicate('publicExempt', publicExempt, false) : undefined,
          machineToken: machineToken
            ? { prefix: machineToken.prefix, allows: predicate('machineToken', machineToken.allows, false) }
            : undefined,
          handle: async (method, pathname, req, res, context) =>
            findBoardEndpoint(route.endpoints, method, pathname) === null
              ? false
              : scope.call(
                  `board-route/${route.name}`,
                  { causationId: pathname },
                  false,
                  () => route.handle(method, pathname, req, res, context),
                  rethrow,
                ),
        },
      });
    },
    registerBoardWriteBackends: (backends) => {
      for (const [operation, run] of Object.entries(backends)) {
        if (typeof run !== 'function') throw new Error(`Invalid board write backend ${operation} in ${scope.id}`);
        if (operation in store.boardWriteBackends) throw new Error(`Duplicate board write backend: ${operation}`);
        store.boardWriteBackends[operation] = run;
      }
    },
    registerSessionEvidenceReader: (reader) => {
      unique(
        'session evidence reader',
        store.sessionEvidenceReaders.map((entry) => entry.name),
        reader.name,
      );
      store.sessionEvidenceReaders.push({
        name: reader.name,
        read: (sessionId, turnIds) =>
          scope.sync(
            `session-evidence/${reader.name}`,
            { sessionId, causationId: sessionId },
            false,
            () => reader.read(sessionId, turnIds),
            rethrow,
          ),
      });
    },
  };
}

export function boardEndpointProblems(pathPrefix: string, endpoints: readonly BoardEndpoint[] | undefined): string[] {
  if (!Array.isArray(endpoints) || endpoints.length === 0) return ['no endpoints listed'];
  const problems: string[] = [];
  const seen = new Set<string>();
  const bare = pathPrefix.endsWith('/') ? pathPrefix.slice(0, -1) : pathPrefix;
  for (const endpoint of endpoints) {
    problems.push(...endpointPatternProblems(endpoint.path));
    if (!endpoint.path.startsWith(pathPrefix) && endpoint.path !== bare) {
      problems.push(`${endpoint.path}: outside the prefix ${pathPrefix}`);
    }
    if (!endpoint.purpose?.trim()) problems.push(`${endpoint.method} ${endpoint.path}: no purpose`);
    const key = `${endpoint.method} ${endpoint.path}`;
    if (seen.has(key)) problems.push(`${key}: listed twice`);
    seen.add(key);
  }
  return problems;
}

export function panelApi(scope: ExtensionScope): Pick<HostExtensionAPI<'board'>, 'contributePanel'> {
  return {
    contributePanel: (contribution: PanelContributionInput) => {
      scope.store.panelContributions.push(
        Object.freeze({
          ...contribution,
          ...(contribution.route ? { route: Object.freeze({ ...contribution.route }) } : {}),
          ...(contribution.placement ? { placement: Object.freeze({ ...contribution.placement }) } : {}),
          ...(contribution.links
            ? { links: Object.freeze(contribution.links.map((link) => Object.freeze({ ...link }))) }
            : {}),
          extensionId: scope.id,
        }),
      );
    },
  };
}

export function checkPanelContributions(store: RegistrationStore): void {
  const problems = panelCompositionProblems(store.panelContributions, {
    boardRoutes: store.boardRoutes.map((entry) => ({ extensionId: entry.extensionId, name: entry.route.name })),
    isTitleKey: isParameterlessMessageKey,
  });
  if (problems.length > 0) throw new Error(`Invalid panel contributions: ${problems.join('; ')}`);
}
