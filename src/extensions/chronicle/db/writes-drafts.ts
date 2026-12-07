import { getWritableDb } from './connection.js';
import { writeAudit } from './audit.js';
import { DRAFT_CHANGE_KINDS, type DraftChangeKind } from './draft-diff.js';
import {
  assertDraftDocumentKey,
  draftContentSha256,
  latestDraftVersion,
  previewDraftVersion,
  type DraftChange,
} from './draft-versions.js';
import { ChronicleInvalidInputError, nowIso } from './helpers.js';
import { markFragmentNothingToRecord } from './statements.js';
import { addFragment } from './writes-narrative.js';

export interface CommitDraftInput {
  documentKey: string;
  rawText: string;
  baseVersion: number;
  title?: string | null;
  classifications?: Record<string, unknown>;
  sourceUpdatedAt?: string | null;
  fingerprint?: string | null;
}

export interface CommitDraftResult {
  fragmentId: number;
  version: number;
  skipped: boolean;
  message: string;
}

export const DRAFT_STALE_ERROR = 'DRAFT_STALE';

export function commitDraftVersion(input: CommitDraftInput, actor: string): CommitDraftResult {
  assertDraftDocumentKey(input.documentKey);
  if (!input.rawText.trim()) throw new ChronicleInvalidInputError('raw_text is empty');
  const db = getWritableDb();
  return db.transaction((): CommitDraftResult => {
    const latest = latestDraftVersion(db, input.documentKey);
    const sha = draftContentSha256(input.rawText);
    if (latest?.content_sha256 === sha) {
      return {
        fragmentId: latest.fragment_id,
        version: latest.version,
        skipped: true,
        message: `Draft ${input.documentKey} is already version ${latest.version}`,
      };
    }
    if ((latest?.version ?? 0) !== input.baseVersion) {
      throw new ChronicleInvalidInputError(
        `${DRAFT_STALE_ERROR}: reviewed version ${input.baseVersion}, latest is ${latest?.version ?? 0}`,
      );
    }

    const preview = previewDraftVersion(db, input.documentKey, input.rawText);
    if (input.fingerprint && input.fingerprint !== preview.fingerprint) {
      throw new ChronicleInvalidInputError(`${DRAFT_STALE_ERROR}: the review no longer matches`);
    }
    const chosen = input.classifications ?? {};
    const changes: DraftChange[] = preview.changes.map((change) => {
      const raw = chosen[change.key];
      if (raw !== undefined && !(DRAFT_CHANGE_KINDS as readonly unknown[]).includes(raw)) {
        throw new ChronicleInvalidInputError(`classification for ${change.key} is not a change kind`);
      }
      const kind = (raw as DraftChangeKind | undefined) ?? change.defaultKind;
      if (!kind) throw new ChronicleInvalidInputError(`change ${change.key} needs a classification`);
      const {
        contextBefore: _before,
        contextAfter: _after,
        defaultKind: _default,
        statements: _statements,
        ...rest
      } = change;
      return { ...rest, kind };
    });

    const version = preview.nextVersion;
    const { id: fragmentId } = addFragment(
      {
        rawText: input.rawText,
        sourceMessageIds: JSON.stringify([`draft:${input.documentKey}:v${version}:${sha.slice(0, 16)}`]),
        isSelf: true,
      },
      actor,
    );
    db.prepare(
      `INSERT INTO draft_versions (fragment_id, document_key, version, previous_fragment_id, content_sha256,
                                   title, source_updated_at, changes, committed_at, committed_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      fragmentId,
      input.documentKey,
      version,
      latest?.fragment_id ?? null,
      sha,
      input.title?.trim() || null,
      input.sourceUpdatedAt ?? null,
      JSON.stringify(changes),
      nowIso(),
      actor,
    );
    db.prepare('DELETE FROM draft_skips WHERE document_key = ?').run(input.documentKey);
    writeAudit(db, actor, {
      action: 'INSERT',
      tableName: 'draft_versions',
      rowId: String(fragmentId),
      reason: `commit-draft-version: ${input.documentKey} v${version}`,
      oldValues: null,
      newValues: JSON.stringify({ document_key: input.documentKey, version, content_sha256: sha }),
    });
    const earlierWaiting = db
      .prepare(
        `SELECT 1 FROM draft_versions v JOIN fragments f ON f.id = v.fragment_id
          WHERE v.document_key = ? AND v.version < ? AND f.statement_status IS NULL LIMIT 1`,
      )
      .get(input.documentKey, version);
    if (!earlierWaiting && changes.length > 0 && changes.every((c) => c.kind === 'typo')) {
      markFragmentNothingToRecord(fragmentId, `只改了错字，陈述沿用第 ${version - 1} 版`, actor);
    }
    return { fragmentId, version, skipped: false, message: `Draft ${input.documentKey} version ${version} committed` };
  })();
}

export function setDraftSkip(documentKey: string, contentSha256: string, actor: string): { message: string } {
  assertDraftDocumentKey(documentKey);
  if (!/^[0-9a-f]{64}$/.test(contentSha256)) throw new ChronicleInvalidInputError('content_sha256 is not a sha256');
  const db = getWritableDb();
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO draft_skips (document_key, content_sha256, skipped_at, skipped_by) VALUES (?, ?, ?, ?)
       ON CONFLICT(document_key) DO UPDATE SET content_sha256 = excluded.content_sha256,
         skipped_at = excluded.skipped_at, skipped_by = excluded.skipped_by`,
    ).run(documentKey, contentSha256, nowIso(), actor);
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'draft_skips',
      rowId: documentKey,
      reason: 'set-draft-skip',
      oldValues: null,
      newValues: JSON.stringify({ content_sha256: contentSha256 }),
    });
    return { message: `Draft ${documentKey} skipped` };
  })();
}

export function clearDraftSkip(documentKey: string, actor: string): { message: string } {
  assertDraftDocumentKey(documentKey);
  const db = getWritableDb();
  return db.transaction(() => {
    const info = db.prepare('DELETE FROM draft_skips WHERE document_key = ?').run(documentKey);
    if (info.changes > 0) {
      writeAudit(db, actor, {
        action: 'DELETE',
        tableName: 'draft_skips',
        rowId: documentKey,
        reason: 'clear-draft-skip',
        oldValues: null,
        newValues: null,
      });
    }
    return { message: `Draft ${documentKey} restored` };
  })();
}

function parseObject(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ChronicleInvalidInputError('classifications must be a JSON object');
  }
  return value as Record<string, unknown>;
}

export const DRAFT_OPS = {
  'commit-draft-version': (argv: string[], actor: string) =>
    commitDraftVersion(
      {
        documentKey: argv[0] ?? '',
        rawText: argv[1] ?? '',
        baseVersion: Number(argv[2]),
        title: argv[3] || null,
        classifications: parseObject(argv[4]),
        sourceUpdatedAt: argv[5] || null,
        fingerprint: argv[6] || null,
      },
      actor,
    ),
  'set-draft-skip': (argv: string[], actor: string) => setDraftSkip(argv[0] ?? '', argv[1] ?? '', actor),
  'clear-draft-skip': (argv: string[], actor: string) => clearDraftSkip(argv[0] ?? '', actor),
};
