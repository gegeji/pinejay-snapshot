import { randomUUID } from 'node:crypto';

import type { BoardRoute } from '../../../shared/contracts/host-service.js';
import { getReadonlyDb } from '../db/connection.js';
import { draftContentSha256, listDraftVersions, previewDraftVersion } from '../db/draft-versions.js';
import { ChronicleInvalidInputError } from '../db/helpers.js';
import { DRAFT_STALE_ERROR } from '../db/writes-drafts.js';
import { draftDocumentKey, draftItems, type DraftLibrary } from './library.js';
import type { MergedArticle } from './purewriter-sync.js';
import type { ChronicleApplyResult } from '../db/types.js';

export interface DraftRouteDeps {
  apply: (input: {
    op: string;
    actor: string;
    argv: string[];
    fields?: Record<string, unknown>;
  }) => Promise<ChronicleApplyResult>;
  readLibrary: () => Promise<DraftLibrary | null>;
  bookName: () => string;
  configured: () => boolean;
  afterWrite?: () => void;
  afterCommit?: (documentKey: string, baseVersion: number) => void;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_DRAFT_CHARS = 50_000;

function articleText(article: MergedArticle, variant: number | null): string | null {
  if (!article.variants) return article.content;
  if (variant === null) return null;
  return article.variants[variant]?.content ?? null;
}

async function readBody(req: AsyncIterable<unknown>): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += bytes.length;
    if (size > MAX_BODY_BYTES) throw new Error('too large');
    chunks.push(bytes);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object required');
  return parsed as Record<string, unknown>;
}

const versions = (documentKey: string) =>
  listDraftVersions(getReadonlyDb(), documentKey).map((v) => ({
    version: v.version,
    fragmentId: v.fragment_id,
    title: v.title,
    committedAt: v.committed_at,
    changes: (JSON.parse(v.changes) as Array<{ kind: string }>).map((c) => c.kind),
  }));

function documents() {
  return getReadonlyDb()
    .prepare(
      `SELECT document_key AS documentKey, MAX(version) AS version, title FROM draft_versions
          GROUP BY document_key ORDER BY MAX(committed_at) DESC LIMIT 100`,
    )
    .all() as Array<{ documentKey: string; version: number; title: string | null }>;
}

export function chronicleDraftRoute(deps: DraftRouteDeps): BoardRoute {
  return {
    name: 'chronicle-drafts',
    pathPrefix: '/api/chronicle/draft',
    endpoints: [
      {
        method: 'GET',
        path: '/api/chronicle/drafts',
        access: 'read',
        purpose: 'The draft library: book, latest update, items and documents.',
        response: '{ok, configured, sourceUnreadable, book, latestUpdate, items, skipped, documents}',
      },
      {
        method: 'GET',
        path: '/api/chronicle/drafts/item',
        access: 'read',
        purpose: 'One draft article with its text, variants, preview and versions.',
        request: 'article, variant',
        response: '{ok, item, text, variants, preview, versions, tooLong}',
      },
      {
        method: 'GET',
        path: '/api/chronicle/drafts/versions',
        access: 'read',
        purpose: 'Committed versions of a draft document.',
        request: 'document',
        response: '{ok, versions}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/draft-actions/commit',
        access: 'write',
        purpose: 'Commit a draft article into Chronicle.',
        request: 'articleId, variant, contentSha256, baseVersion, classifications, fingerprint, opId',
        response: '{ok, documentKey, versions}; 409 STALE',
      },
      {
        method: 'POST',
        path: '/api/chronicle/draft-actions/paste-preview',
        access: 'read',
        purpose: 'Preview what pasted text would commit.',
        request: 'text, documentKey',
        response: '{ok, preview}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/draft-actions/paste-commit',
        access: 'write',
        purpose: 'Commit pasted text into Chronicle.',
        request: 'text, documentKey, baseVersion, title, classifications, fingerprint, opId',
        response: '{ok, documentKey, versions}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/draft-actions/skip',
        access: 'write',
        purpose: 'Skip a draft document version.',
        request: 'documentKey, contentSha256',
        response: '{ok}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/draft-actions/restore',
        access: 'write',
        purpose: 'Restore a skipped draft document.',
        request: 'documentKey',
        response: '{ok}',
      },
    ],
    async handle(method, pathname, req, res, context) {
      const send = (status: number, body: Record<string, unknown>) => {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      const library = async () => {
        if (!deps.configured()) return null;
        return deps.readLibrary();
      };
      const fail = (err: unknown) =>
        send(502, { ok: false, code: 'SOURCE_UNREADABLE', error: err instanceof Error ? err.message : String(err) });

      if (method === 'GET' && pathname === '/api/chronicle/drafts') {
        let lib: DraftLibrary | null = null;
        let sourceError: string | null = null;
        try {
          lib = await library();
        } catch (err) {
          sourceError = err instanceof Error ? err.message : String(err);
        }
        const items = lib ? draftItems(getReadonlyDb(), lib.articles, 'newest-first') : [];
        send(200, {
          ok: true,
          configured: deps.configured(),
          sourceUnreadable: sourceError !== null,
          book: deps.bookName(),
          latestUpdate: lib?.articles.length ? Math.max(...lib.articles.map((a) => a.updateTime)) : null,
          items: items.filter((i) => !i.skipped),
          skipped: items.filter((i) => i.skipped),
          documents: documents(),
        });
        return true;
      }

      if (method === 'GET' && pathname === '/api/chronicle/drafts/item') {
        const search = new URL(req.url ?? '', 'http://panel.invalid');
        const articleId = search.searchParams.get('article') ?? '';
        const variantRaw = search.searchParams.get('variant');
        try {
          const lib = await library();
          const article = lib?.articles.find((a) => a.id === articleId);
          if (!article) {
            send(404, { ok: false, code: 'NOT_FOUND', error: 'article not found' });
            return true;
          }
          const documentKey = draftDocumentKey(article.id);
          const text = articleText(article, variantRaw === null ? null : Number(variantRaw));
          const [item] = draftItems(getReadonlyDb(), [article]);
          if (text !== null && text.length > MAX_DRAFT_CHARS) {
            send(200, {
              ok: true,
              item: item ?? null,
              tooLong: true,
              text: null,
              variants: null,
              preview: null,
              versions: versions(documentKey),
            });
            return true;
          }
          send(200, {
            ok: true,
            item: item ?? null,
            text,
            variants: article.variants,
            preview: text === null ? null : previewDraftVersion(getReadonlyDb(), documentKey, text),
            versions: versions(documentKey),
          });
        } catch (err) {
          fail(err);
        }
        return true;
      }

      if (method === 'GET' && pathname === '/api/chronicle/drafts/versions') {
        const search = new URL(req.url ?? '', 'http://panel.invalid');
        send(200, { ok: true, versions: versions(search.searchParams.get('document') ?? '') });
        return true;
      }

      if (!pathname.startsWith('/api/chronicle/draft-actions/')) return false;
      if (method !== 'POST') {
        send(405, { error: 'POST required' });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readBody(req);
      } catch (err) {
        if (err instanceof Error && err.message === 'too large') {
          send(413, { ok: false, code: 'TOO_LONG', error: 'draft is too long' });
          return true;
        }
        send(400, { error: 'invalid JSON body' });
        return true;
      }
      const action = pathname.slice('/api/chronicle/draft-actions/'.length);
      const operationId =
        typeof body.opId === 'string' && /^[a-zA-Z0-9-]{8,80}$/.test(body.opId) ? body.opId : randomUUID();
      const audit = (status: 'requested' | 'succeeded' | 'failed', target: string, error?: string) =>
        context.recordAudit({
          actorKind: 'user',
          actorId: context.actorId,
          action: `chronicle_draft_${action.replaceAll('-', '_')}`,
          status,
          operationId,
          targetKind: 'draft',
          targetId: target,
          summary: `Chronicle draft ${action} ${target}`,
          redactionLevel: 'sensitive',
          metadata: { error: error ?? null },
        });
      const commit = async (input: {
        documentKey: string;
        text: string;
        baseVersion: number;
        title: string | null;
        classifications: unknown;
        sourceUpdatedAt: string | null;
        fingerprint: unknown;
      }) => {
        if (input.text.length > MAX_DRAFT_CHARS) {
          send(413, { ok: false, code: 'TOO_LONG', error: 'draft is too long' });
          return;
        }
        audit('requested', input.documentKey);
        const result = await deps.apply({
          op: 'commit-draft-version',
          actor: context.actorId,
          argv: [],
          fields: {
            document_key: input.documentKey,
            raw_text: input.text,
            base_version: input.baseVersion,
            title: input.title ?? '',
            classifications: JSON.stringify(input.classifications ?? {}),
            source_updated_at: input.sourceUpdatedAt ?? '',
            fingerprint: typeof input.fingerprint === 'string' ? input.fingerprint : '',
          },
        });
        if (!result.ok) {
          audit('failed', input.documentKey, result.error);
          const stale = result.error.includes(DRAFT_STALE_ERROR);
          send(stale ? 409 : 400, { ok: false, code: stale ? 'STALE' : result.code, error: result.error });
          return;
        }
        audit('succeeded', input.documentKey);
        deps.afterWrite?.();
        deps.afterCommit?.(input.documentKey, input.baseVersion);
        send(200, { ok: true, documentKey: input.documentKey, versions: versions(input.documentKey) });
      };

      try {
        if (action === 'commit') {
          const articleId = String(body.articleId ?? '');
          const lib = await library();
          const article = lib?.articles.find((a) => a.id === articleId);
          if (!article) {
            send(404, { ok: false, code: 'NOT_FOUND', error: 'article not found' });
            return true;
          }
          const text = articleText(article, typeof body.variant === 'number' ? body.variant : null);
          if (text === null) {
            send(400, { ok: false, code: 'CHOOSE_VARIANT', error: 'choose which device to keep' });
            return true;
          }
          if (draftContentSha256(text) !== body.contentSha256) {
            send(409, { ok: false, code: 'STALE', updatedAt: article.updateTime, error: 'the article changed' });
            return true;
          }
          await commit({
            documentKey: draftDocumentKey(article.id),
            text,
            baseVersion: Number(body.baseVersion),
            title: article.title,
            classifications: body.classifications,
            sourceUpdatedAt: new Date(article.updateTime).toISOString(),
            fingerprint: body.fingerprint,
          });
          return true;
        }
        if (action === 'paste-preview' || action === 'paste-commit') {
          const text = typeof body.text === 'string' ? body.text : '';
          if (!text.trim()) {
            send(400, { ok: false, code: 'EMPTY', error: 'text is empty' });
            return true;
          }
          const documentKey =
            typeof body.documentKey === 'string' && body.documentKey
              ? body.documentKey
              : `paste:${draftContentSha256(text).slice(0, 32)}`;
          if (text.length > MAX_DRAFT_CHARS) {
            send(413, { ok: false, code: 'TOO_LONG', error: 'draft is too long' });
            return true;
          }
          if (action === 'paste-preview') {
            send(200, { ok: true, preview: previewDraftVersion(getReadonlyDb(), documentKey, text) });
            return true;
          }
          await commit({
            documentKey,
            text,
            baseVersion: Number(body.baseVersion ?? 0),
            title: typeof body.title === 'string' ? body.title : null,
            classifications: body.classifications,
            sourceUpdatedAt: null,
            fingerprint: body.fingerprint,
          });
          return true;
        }
        if (action === 'skip' || action === 'restore') {
          const documentKey = String(body.documentKey ?? '');
          audit('requested', documentKey);
          const result =
            action === 'skip'
              ? await deps.apply({
                  op: 'set-draft-skip',
                  actor: context.actorId,
                  argv: [],
                  fields: { document_key: documentKey, content_sha256: body.contentSha256 },
                })
              : await deps.apply({
                  op: 'clear-draft-skip',
                  actor: context.actorId,
                  argv: [],
                  fields: { document_key: documentKey },
                });
          if (!result.ok) {
            audit('failed', documentKey, result.error);
            send(400, { ok: false, code: result.code, error: result.error });
            return true;
          }
          audit('succeeded', documentKey);
          deps.afterWrite?.();
          send(200, { ok: true });
          return true;
        }
      } catch (err) {
        if (err instanceof ChronicleInvalidInputError) {
          send(400, { ok: false, code: 'INVALID', error: err.message });
          return true;
        }
        fail(err);
        return true;
      }
      send(404, { error: 'unknown action' });
      return true;
    },
  };
}
