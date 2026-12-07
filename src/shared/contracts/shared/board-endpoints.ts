/**
 * Panel API index: the endpoints a Runtime Board route serves, as data. Every
 * route registered with `registerBoardRoute` lists its endpoints, the core
 * lists its own, and `GET /api/runtime-board/api-index` serves the merged
 * list so an agent can find a path, its method and its shapes without reading
 * the server code.
 *
 * A path pattern is the full request path: literal segments, `:name` for one
 * non-empty segment, and a final `*` for one or more remaining segments. One
 * trailing slash is ignored on both sides.
 */

export type BoardEndpointMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface BoardEndpoint {
  readonly method: BoardEndpointMethod;
  readonly path: string;
  readonly access: 'read' | 'write';
  readonly purpose: string;
  readonly request?: string;
  readonly response?: string;
  readonly auth?: string;
  readonly stream?: 'sse' | 'websocket';
  readonly example?: string;
}

export interface PanelApiAuth {
  readonly local: 'token' | 'credential' | 'host' | 'refused';
  readonly public: 'session' | 'open' | 'denied';
  readonly agentCredential: boolean;
  readonly machineToken?: string;
  readonly note?: string;
}

export interface PanelApiEntry {
  readonly method: BoardEndpointMethod;
  readonly path: string;
  readonly access: 'read' | 'write';
  readonly module: string;
  readonly route: string;
  readonly purpose: string;
  readonly auth: PanelApiAuth;
  readonly request?: string;
  readonly response?: string;
  readonly stream?: 'sse' | 'websocket';
}

export interface PanelApiIndexResponse {
  readonly version: 1;
  readonly localBrowserAuth: 'credentials' | 'legacy';
  readonly authLegend: Readonly<Record<string, string>>;
  readonly endpoints: readonly PanelApiEntry[];
}

function trimSlash(value: string): string {
  return value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
}

export function endpointPatternProblems(pattern: string): string[] {
  const problems: string[] = [];
  if (!pattern.startsWith('/')) problems.push(`${pattern}: must start with /`);
  const segments = trimSlash(pattern).split('/').slice(1);
  segments.forEach((segment, index) => {
    if (segment === '') problems.push(`${pattern}: empty segment`);
    if (segment === '*' && index !== segments.length - 1) problems.push(`${pattern}: * only as the last segment`);
    if (segment.startsWith(':') && !/^:[A-Za-z][A-Za-z0-9_]*$/.test(segment)) {
      problems.push(`${pattern}: bad parameter ${segment}`);
    }
  });
  return problems;
}

export function endpointPathMatches(pattern: string, pathname: string): boolean {
  const want = trimSlash(pattern).split('/');
  const got = trimSlash(pathname).split('/');
  for (let i = 0; i < want.length; i++) {
    const segment = want[i]!;
    if (segment === '*' && i === want.length - 1) return got.length > i && got.slice(i).join('/') !== '';
    if (i >= got.length) return false;
    if (segment.startsWith(':')) {
      if (got[i] === '') return false;
    } else if (segment !== got[i]) return false;
  }
  return got.length === want.length;
}

export function findBoardEndpoint<E extends Pick<BoardEndpoint, 'method' | 'path'>>(
  endpoints: readonly E[],
  method: string,
  pathname: string,
): E | null {
  return (
    endpoints.find((endpoint) => endpoint.method === method && endpointPathMatches(endpoint.path, pathname)) ?? null
  );
}

export function endpointSamplePath(endpoint: Pick<BoardEndpoint, 'path' | 'example'>): string {
  if (endpoint.example) return endpoint.example;
  return endpoint.path
    .split('/')
    .map((segment) => (segment.startsWith(':') ? '1' : segment === '*' ? 'x' : segment))
    .join('/');
}
