export const SPA_BASENAME = '/runtime';
export const ISSUES_PAGE_PATH = `${SPA_BASENAME}/problems`;
export const ISSUE_QUERY_PARAM = 'issue';

export function issueDeepLinkPath(issueKey: string): string {
  return `${ISSUES_PAGE_PATH}?${ISSUE_QUERY_PARAM}=${encodeURIComponent(issueKey)}`;
}
