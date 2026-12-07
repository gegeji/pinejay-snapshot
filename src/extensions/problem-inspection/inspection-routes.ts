import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import type Database from 'better-sqlite3';
import type { ContainerServiceIdentity } from '../../shared/contracts/host-service.js';
import { completeInspection, type InspectionRun } from './inspection-store.js';
import { INSPECTION_GROUP, inspectionSourceAt, type InspectionSource } from './inspection-source.js';
import type { InspectionBundle } from './inspection-bundle.js';
import { workReviewExpired, type WorkReviewRun } from './work-review-store.js';

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
async function body(req: http.IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const part of req) {
    const chunk = Buffer.from(part);
    size += chunk.length;
    if (size > 256 * 1024) throw new Error('Conclusion is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export function inspectionContainerHandler(deps: {
  db: () => Database.Database;
  source: () => InspectionSource | null;
  resolveBearerIdentity: (bearer: string) => ContainerServiceIdentity | null;
  markDirty: () => void;
  submitWorkReview: (run: WorkReviewRun, value: unknown) => { status: string };
  workReviewHistory: (run: WorkReviewRun, path: string | null) => Promise<unknown>;
}): http.RequestListener {
  return (req, res) => {
    void (async () => {
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
      const identity = deps.resolveBearerIdentity(bearer);
      if (!identity || identity.agentGroupId !== INSPECTION_GROUP) {
        json(res, 403, { error: 'forbidden' });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      const review = /^\/inspection\/work-reviews\/([\w-]+)(?:\/(conclusion|history))?$/.exec(url.pathname);
      if (review) {
        const run = deps
          .db()
          .prepare('SELECT * FROM work_item_reviews WHERE id=? AND session_id=?')
          .get(review[1], identity.sessionId) as WorkReviewRun | undefined;
        if (!run) json(res, 404, { error: 'not_found' });
        else if (workReviewExpired(run, new Date())) json(res, 409, { error: 'review_expired' });
        else if (req.method === 'GET' && !review[2]) json(res, 200, JSON.parse(run.bundle_json));
        else if (req.method === 'GET' && review[2] === 'history')
          json(res, 200, await deps.workReviewHistory(run, url.searchParams.get('path')));
        else if (req.method === 'POST' && review[2] === 'conclusion')
          json(res, 200, { ok: true, ...deps.submitWorkReview(run, await body(req)) });
        else json(res, 405, { error: 'method_not_allowed' });
        return;
      }
      const match = /^\/inspection\/runs\/([\w-]+)(?:\/(source|conclusion))?$/.exec(url.pathname);
      if (!match) {
        json(res, 404, { error: 'not_found' });
        return;
      }
      const db = deps.db();
      const run = db
        .prepare('SELECT * FROM issue_inspections WHERE id=? AND session_id=?')
        .get(match[1], identity.sessionId) as InspectionRun | undefined;
      if (!run) {
        json(res, 404, { error: 'not_found' });
        return;
      }
      if (run.status !== 'running' || Date.now() - Date.parse(run.started_at) >= 600000) {
        json(res, 409, { error: 'inspection_expired' });
        return;
      }
      if (req.method === 'GET' && !match[2]) {
        json(res, 200, JSON.parse(run.bundle_json));
        return;
      }
      if (req.method === 'GET' && match[2] === 'source') {
        const current = deps.source();
        const file = url.searchParams.get('file') ?? '';
        const bundle = JSON.parse(run.bundle_json) as InspectionBundle;
        const source = current && inspectionSourceAt(current, bundle.basis.revision);
        if (!source) throw new Error('The source snapshot for this run is no longer retained');
        if (!file || path.isAbsolute(file) || file.split('/').includes('..') || file.includes('\\'))
          throw new Error('Invalid source file');
        const resolved = fs.realpathSync(path.join(source.directory, file));
        if (!resolved.startsWith(fs.realpathSync(source.directory) + path.sep) || !fs.statSync(resolved).isFile())
          throw new Error('Invalid source file');
        if (fs.statSync(resolved).size > 1024 * 1024)
          throw new Error('Source file is too large; inspect the mounted source directly');
        if (!bundle.evidence.includes(file)) bundle.evidence.push(file);
        db.prepare("UPDATE issue_inspections SET bundle_json=? WHERE id=? AND status='running'").run(
          JSON.stringify(bundle),
          run.id,
        );
        json(res, 200, { file, text: fs.readFileSync(resolved, 'utf8') });
        return;
      }
      if (req.method === 'POST' && match[2] === 'conclusion') {
        const submitted = await body(req);
        const current = db.prepare('SELECT * FROM issue_inspections WHERE id=?').get(run.id) as InspectionRun;
        completeInspection(db, current, submitted);
        deps.markDirty();
        json(res, 200, { ok: true });
        return;
      }
      json(res, 405, { error: 'method_not_allowed' });
    })().catch((error) => {
      if (!res.headersSent) json(res, 400, { error: error instanceof Error ? error.message : 'invalid_inspection' });
    });
  };
}
