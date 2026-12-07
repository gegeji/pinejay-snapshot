export const PAGE_QUERY_CONTRACTS: Record<string, string[]> = {
  '/m/chronicle/statements': [
    'q',
    'kind',
    'entity_id',
    'holder_id',
    'occurrence_id',
    'since',
    'until',
    'rank',
    'retracted',
    'offset',
  ],
  '/m/chronicle/observations': [
    'q',
    'kind',
    'entity_id',
    'holder_id',
    'occurrence_id',
    'since',
    'until',
    'rank',
    'retracted',
    'offset',
  ],
  '/m/chronicle/search': ['q'],
  '/m/chronicle/history': ['q'],
  '/m/chronicle/entity/:id': ['as_of'],
  '/m/chronicle/occurrence/:id': ['as_of', 'from', 'to', 'entity_id'],
  '/m/chronicle/event/:id': [],
  '/m/chronicle/fragment/:id': [],
  '/m/chronicle/day/:date': [],
  '/m/chronicle/timeline': ['from', 'to', 'entity_id', 'as_of'],
  '/m/chronicle/entities': ['q', 'type', 'offset'],
  '/': [],
  '/problems': ['filter.task', 'filter.session', 'filter.agentGroup', 'id', 'from', 'issue', 'view'],
  '/problems/:key': ['filter.task', 'filter.session', 'filter.agentGroup', 'from'],
  '/sessions': ['session', 'tab', 'issue', 'messageId'],
  '/sessions/:id': ['tab', 'issue', 'messageId'],
  '/agents': [],
  '/agents/:id': [],
  '/agents/:id/sessions/:sessionId': ['tab', 'issue', 'messageId'],
  '/agents/:id/runs': [],
  '/agents/:id/runs/:sessionId': [],
  '/agents/:id/runs/:sessionId/:taskId': [],
  '/usage': [],
  '/access-requests': ['tab'],
  '/groups': [],
  '/groups/:id': [],
  '/groups/:id/config': [],
};

export const REDIRECT_QUERY_SOURCES: Record<string, string> = {
  '/incidents': '/problems',
  '/issues': '/problems',
};

const DYNAMIC_ROUTE_PATTERNS: ReadonlyArray<{ pattern: RegExp; key: string }> = [
  ...['entity', 'occurrence', 'event', 'fragment'].map((name) => ({
    pattern: new RegExp(`^/m/chronicle/${name}/[^/]+$`),
    key: `/m/chronicle/${name}/:id`,
  })),
  { pattern: /^\/m\/chronicle\/day\/[^/]+$/, key: '/m/chronicle/day/:date' },
  { pattern: /^\/sessions\/[^/]+$/, key: '/sessions/:id' },
  { pattern: /^\/agents\/[^/]+$/, key: '/agents/:id' },
  { pattern: /^\/agents\/[^/]+\/sessions\/[^/]+$/, key: '/agents/:id/sessions/:sessionId' },
  { pattern: /^\/agents\/[^/]+\/runs$/, key: '/agents/:id/runs' },
  { pattern: /^\/agents\/[^/]+\/runs\/[^/]+$/, key: '/agents/:id/runs/:sessionId' },
  { pattern: /^\/agents\/[^/]+\/runs\/[^/]+\/[^/]+$/, key: '/agents/:id/runs/:sessionId/:taskId' },
  { pattern: /^\/groups\/[^/]+$/, key: '/groups/:id' },
  { pattern: /^\/groups\/[^/]+\/config$/, key: '/groups/:id/config' },
  { pattern: /^\/problems\/[^/]+$/, key: '/problems/:key' },
];

export function resolveContractKey(pathname: string): string | undefined {
  if (pathname === '/runtime') return resolveContractKey('/');
  if (pathname.startsWith('/runtime/')) {
    return resolveContractKey(pathname.slice('/runtime'.length));
  }
  if (pathname in PAGE_QUERY_CONTRACTS) return pathname;
  const redirectTarget = REDIRECT_QUERY_SOURCES[pathname];
  if (redirectTarget) return resolveContractKey(redirectTarget);
  for (const { pattern, key } of DYNAMIC_ROUTE_PATTERNS) {
    if (pattern.test(pathname)) return key;
  }
  return undefined;
}

export function declaredParamsFor(pathname: string): string[] | undefined {
  const key = resolveContractKey(pathname);
  return key ? PAGE_QUERY_CONTRACTS[key] : undefined;
}

export function checkLink(href: string): { unresolved: boolean; undeclared: string[] } {
  const splitAt = href.indexOf('?');
  const pathname = splitAt === -1 ? href : href.slice(0, splitAt);
  const search = splitAt === -1 ? '' : href.slice(splitAt + 1);
  const declared = declaredParamsFor(pathname);
  if (!declared) return { unresolved: true, undeclared: [] };
  const params = new URLSearchParams(search);
  const undeclared = [...new Set(params.keys())].filter((key) => !declared.includes(key));
  return { unresolved: false, undeclared };
}
