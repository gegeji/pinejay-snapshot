import type { MessageRef } from '../../../../src/shared/i18n/messages';

export interface RouteProblem {
  reason: string;
  routeId: string | null;
}

const NAMED = {
  'invalid-default-route': 'invalidDefaultRoute',
  'invalid-route-id': 'invalidRouteId',
  'unsupported-channel': 'unsupportedChannel',
  'missing-model': 'missingModel',
  'invalid-service-tier': 'invalidServiceTier',
  'missing-api-outlet': 'missingApiOutlet',
  'unexpected-api-outlet': 'unexpectedApiOutlet',
  'unknown-route': 'unknownRoute',
} as const;

export function routeProblemText(problem: RouteProblem, form: 'short' | 'full'): MessageRef {
  if (problem.reason === 'missing-routes') {
    return form === 'short'
      ? { key: 'groups.routeProblem.short.missingRoutes', params: {} }
      : { key: 'groups.routeProblem.full.missingRoutes', params: {} };
  }
  const named = NAMED[problem.reason as keyof typeof NAMED] as (typeof NAMED)[keyof typeof NAMED] | undefined;
  if (named && problem.routeId) {
    return { key: `groups.routeProblem.${form}.${named}`, params: { route: problem.routeId } } as MessageRef;
  }
  return form === 'short'
    ? { key: 'groups.routeProblem.short.unknown', params: {} }
    : { key: 'groups.routeProblem.full.unknown', params: {} };
}
