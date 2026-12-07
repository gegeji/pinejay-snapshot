import type { BoardRoute } from '../../shared/contracts/host-service.js';
import { log } from '../../shared/log.js';
import { sendBoardJson } from '../../core/runtime-board/http-errors.js';
import { queryRuntimeBoardIssue } from '../../core/runtime-board/query-issues.js';
import { readInspectionView, requestInspection } from './inspection-runner.js';

const INSPECTION_RE = /^\/api\/runtime-board\/issues\/([^/]+)\/inspection$/;

export const inspectionBoardRoute: BoardRoute = {
  name: 'problem inspection',
  pathPrefix: '/api/runtime-board/issues/',
  endpoints: [
    {
      method: 'GET',
      path: '/api/runtime-board/issues/:issueKey/inspection',
      access: 'read',
      purpose: 'The agent inspection of a problem.',
      response: 'IssueInspectionView (shared/contracts/issue-inspection.ts); 404 when none',
    },
    {
      method: 'POST',
      path: '/api/runtime-board/issues/:issueKey/inspection',
      access: 'write',
      purpose: 'Start an agent inspection of a problem.',
      response: '202 {status, runId}; 409 when one runs',
      auth: 'Needs a person signed in on the website.',
    },
  ],
  matches: (method, pathname) => (method === 'GET' || method === 'POST') && INSPECTION_RE.test(pathname),
  async handle(method, pathname, _req, res, context) {
    const match = INSPECTION_RE.exec(pathname);
    if (!match) return false;
    let key: string;
    try {
      key = decodeURIComponent(match[1]);
    } catch {
      sendBoardJson(res, 400, { error: 'invalid_issue_key' });
      return true;
    }
    if (method === 'GET') {
      try {
        const issue = queryRuntimeBoardIssue(key);
        sendBoardJson(
          res,
          issue ? 200 : 404,
          issue ? readInspectionView(key, issue.occurrenceCount) : { error: 'not_found' },
        );
      } catch (error) {
        log.warn('Problem inspection read failed', { error });
        sendBoardJson(res, 500, { error: 'inspection_failed' });
      }
      return true;
    }
    if (context.websiteSession?.provider !== 'passkey') {
      sendBoardJson(res, 403, { error: 'website_login_required' });
      return true;
    }
    try {
      const result = requestInspection(key);
      sendBoardJson(res, result.status === 'running' ? 202 : result.status === 'not_found' ? 404 : 409, result);
    } catch (error) {
      log.warn('Problem inspection request failed', { error });
      sendBoardJson(res, 500, { error: 'inspection_failed' });
    }
    return true;
  },
};
