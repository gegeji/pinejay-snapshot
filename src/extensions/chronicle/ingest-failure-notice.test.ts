import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChronicleCommandExhausted } from './host/chronicle-dispatcher.js';
import type { HostExtensionCapabilities, OutboundMessage } from '../../shared/contracts/host-capabilities.js';

const routing = vi.hoisted(() => ({
  value: null as null | { sessionId: string; platformId: string; channelType: string; threadId: string | null },
}));
vi.mock('./bootstrap.js', () => ({ resolveChronicleRouting: () => routing.value }));

import { bindChronicleHost } from './host.js';
import { assertReadable } from '../../shared/notifications/readability.js';
import { ingestFailureNotice, notifyChronicleIngestFailed } from './ingest-failure-notice.js';

const sent: Array<{ agentGroupId: string; sessionId: string; message: OutboundMessage }> = [];

const failure: ChronicleCommandExhausted = {
  agentGroupId: 'chronicle_agent',
  sessionId: 'sess-chronicle',
  outboundMessageId: 'out-42',
  op: 'add-fragment-if-new',
  sourceMessageIds: ['-1000000000001:10681'],
  rawText:
    '今天下午和妈妈通电话，她说下个月要来上海住一阵，顺便看看新房子装修得怎么样了，还提到舅舅的身体最近不太好，下周要去医院复查，让我有空的时候打个电话问问',
  attempts: 7,
  error: 'database is locked',
};

beforeEach(() => {
  sent.length = 0;
  routing.value = null;
  bindChronicleHost({
    messages: {
      send: (agentGroupId: string, sessionId: string, message: OutboundMessage) => {
        sent.push({ agentGroupId, sessionId, message });
      },
    },
  } as unknown as HostExtensionCapabilities);
});

describe('chronicle ingest failure notice', () => {
  it('says which message did not make it and that nothing is lost, without the repair or the error', () => {
    const { text, reading_rich_html, inline_keyboard } = ingestFailureNotice(
      failure,
      'https://panel.test/runtime/problems',
    );
    expect(reading_rich_html.startsWith('<b>有一条消息没存进编年史</b><br>')).toBe(true);
    expect(text).toBe(
      '有一条消息没存进编年史\n“今天下午和妈妈通电话，她说下个月要来上海住一阵，顺便看看新房子装修得怎么样了，还”\n原消息没有丢，不用重发。',
    );
    assertReadable(text, { maxLength: 200 });
    expect(inline_keyboard).toEqual([[{ text: '查看问题', url: 'https://panel.test/runtime/problems' }]]);
    expect(ingestFailureNotice(failure, null).inline_keyboard).toEqual([]);
  });

  it('queues one chat on the Chronicle channel route with an id derived from the command row', () => {
    routing.value = {
      sessionId: 'sess-chronicle',
      platformId: 'telegram:-100',
      channelType: 'telegram',
      threadId: '7',
    };
    expect(notifyChronicleIngestFailed(failure)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      agentGroupId: 'chronicle_agent',
      sessionId: 'sess-chronicle',
      message: {
        id: 'chronicle-ingest-failed-out-42',
        kind: 'chat',
        platformId: 'telegram:-100',
        channelType: 'telegram',
        threadId: '7',
      },
    });
    expect(JSON.parse(sent[0]!.message.content)).toEqual(ingestFailureNotice(failure, null));
  });

  it('sends nothing when Chronicle has no channel', () => {
    expect(notifyChronicleIngestFailed(failure)).toBe(false);
    expect(sent).toHaveLength(0);
  });
});
