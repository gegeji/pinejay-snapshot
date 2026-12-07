import { noticeCopy } from '../../shared/notifications/notice-copy.js';
import { renderPlainNotice, type NoticeContent } from '../../shared/notifications/plain-notice.js';
import type { ChronicleCommandExhausted } from './host/chronicle-dispatcher.js';
import { chronicleHost } from './host.js';
import { resolveChronicleRouting } from './bootstrap.js';

const copy = noticeCopy.ingestFailure;

export function ingestFailureNotice(failure: ChronicleCommandExhausted, problemsUrl: string | null): NoticeContent {
  const quote = copy.quote(failure.rawText ?? '');
  return renderPlainNotice({
    headline: copy.headline,
    body: [...(quote === '“”' ? [] : [quote]), copy.reassure],
    buttons: [[{ text: copy.problems, url: problemsUrl ?? undefined }]],
  });
}

export function notifyChronicleIngestFailed(
  failure: ChronicleCommandExhausted,
  problemsUrl: string | null = null,
): boolean {
  const routing = resolveChronicleRouting();
  if (!routing) return false;
  chronicleHost().messages.send(failure.agentGroupId, routing.sessionId, {
    id: `chronicle-ingest-failed-${failure.outboundMessageId}`,
    kind: 'chat',
    platformId: routing.platformId,
    channelType: routing.channelType,
    threadId: routing.threadId,
    content: JSON.stringify(ingestFailureNotice(failure, problemsUrl)),
  });
  return true;
}
