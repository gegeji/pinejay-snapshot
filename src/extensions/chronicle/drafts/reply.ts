import { log } from '../../../shared/log.js';
import { resolveChronicleRouting } from '../bootstrap.js';
import { CHRONICLE_AGENT_GROUP_ID } from '../db/access-policy.js';
import { getReadonlyDb } from '../db/connection.js';
import { chronicleHost } from '../host.js';

interface CommittedVersion {
  fragmentId: number;
  version: number;
  title: string | null;
  kinds: string[];
}

function committedVersion(documentKey: string, baseVersion: number): CommittedVersion | null {
  const row = getReadonlyDb()
    .prepare(
      'SELECT fragment_id, version, title, changes FROM draft_versions WHERE document_key = ? ORDER BY version DESC LIMIT 1',
    )
    .get(documentKey) as { fragment_id: number; version: number; title: string | null; changes: string } | undefined;
  if (!row || row.version <= baseVersion) return null;
  let kinds: string[] = [];
  try {
    kinds = (JSON.parse(row.changes) as Array<{ kind?: unknown }>).map((c) => String(c.kind));
  } catch {}
  return { fragmentId: row.fragment_id, version: row.version, title: row.title, kinds };
}

export function shouldReply(version: Pick<CommittedVersion, 'version' | 'kinds'>): boolean {
  return version.version === 1 || version.kinds.some((kind) => kind !== 'typo');
}

export function draftReplyPrompt(version: Omit<CommittedVersion, 'kinds'>): string {
  const name = version.title ? `《${version.title}》` : '一篇没有标题的文章';
  const fullText = `chronicle_query(op="view-fragment", argv=[${JSON.stringify(JSON.stringify({ fragment_id: version.fragmentId }))}])`;
  const read =
    version.version === 1
      ? `先用 ${fullText} 读全文。`
      : `这是第 ${version.version} 版。用 chronicle_query(op="view-draft-changes", argv=["${version.fragmentId}"]) 读这次的改动和补充，只回应这些改动，不把全文重读一遍再回一大段；需要上下文时再用 ${fullText} 读全文。`;
  return [
    `用户刚在面板提交了${name}（片段 ${version.fragmentId}）。像回应用户发来的一段话那样，在这个对话里回复用户。`,
    read,
    '回复以读后的回应为主：说出你读到的事和用户的感受，写具体的细节，不复述全文，不写摘要清单；可以问一两个你真想知道的问题。只有名字、日期或人物关系确实读不懂时，再顺带问一个。',
    '不写入任何 Chronicle 数据，陈述由编纂官另行抽取。读取失败时如实说读不到，不要编造内容。',
  ].join('\n');
}

export function requestDraftReply(documentKey: string, baseVersion: number): void {
  try {
    const version = committedVersion(documentKey, baseVersion);
    if (!version || !shouldReply(version)) return;
    const routing = resolveChronicleRouting();
    if (!routing) return;
    const id = `draft-reply-${version.fragmentId}`;
    chronicleHost().agent.runTask(CHRONICLE_AGENT_GROUP_ID, {
      session: { kind: 'session', sessionId: routing.sessionId },
      id,
      prompt: draftReplyPrompt(version),
      processAfter: new Date().toISOString(),
      recurrence: null,
      route: { channelType: routing.channelType, platformId: routing.platformId, threadId: routing.threadId },
      dedupe: 'task-id',
    });
  } catch (err) {
    log.warn('draft reply could not be queued', { err });
  }
}
