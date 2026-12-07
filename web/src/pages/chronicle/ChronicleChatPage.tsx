import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { TextLink } from '../../components/ui/TextLink';
import { useEffect, useState } from 'react';
import { Plus, Search } from 'lucide-react';

import { message } from '../../../../src/shared/i18n/messages';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { useChronicleChat } from '../../hooks/useChronicleChat';
import { useChronicleConversations } from '../../hooks/useChronicleConversations';
import { PageBody, PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { ChatMessageContent } from './ChatMessageContent';
import { AssistantPendingHeader, AssistantTurn, UserTurn } from './ChatTurns';
import { BackLink } from '../../components/ui/BackLink';
import { buttonClass } from '../../components/ui/Button';

function compactTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function ChronicleChatPage() {
  const m = useMessage();
  const {
    conversations,
    loading: conversationsLoading,
    error: conversationsError,
    failure: conversationsFailure,
    create,
    refresh,
  } = useChronicleConversations();
  const [active, setActive] = useState<string | null>(null);
  const [threadOpen, setThreadOpen] = useState(false);
  const { messages, loading, error, readFailure, sendFailure, send, retry } = useChronicleChat(active);
  const [draft, setDraft] = useState('');
  const [conversationQuery, setConversationQuery] = useState('');
  const visibleConversations = conversations.filter((conversation) =>
    (conversation.title ?? '').toLocaleLowerCase().includes(conversationQuery.toLocaleLowerCase()),
  );
  const activeConversation = conversations.find((conversation) => conversation.thread_id === active) ?? null;
  const activeTime = activeConversation ? compactTimestamp(activeConversation.last_active_at) : '';
  const pending = !loading && !error && messages.at(-1)?.role === 'user';
  const railNote = 'px-[16px] py-[10px] text-[13px] leading-[18px] text-text-muted';
  const threadNote = 'text-[13px] leading-[20px] text-text-muted';

  useEffect(() => {
    if (conversations.length === 0) return;
    if (!active || !conversations.some((conversation) => conversation.thread_id === active)) {
      setActive(conversations[0].thread_id);
    }
  }, [active, conversations]);

  const onNew = async () => {
    const id = await create();
    if (id) {
      setActive(id);
      setThreadOpen(true);
    }
  };

  const onSend = async () => {
    const text = draft.trim();
    if (!text || !active) return;
    setDraft('');
    await send(text);
    void refresh();
  };

  return (
    <PageScaffold>
      <PageHeader
        eyebrow={m(message('shell.nav.chronicle', {}))}
        title={m(message('chronicleChat.title', {}))}
        actions={
          <button
            type="button"
            onClick={() => void onNew()}
            className={buttonClass({ variant: 'primary', className: 'shrink-0' })}
          >
            <Plus className="size-3" strokeWidth={2.4} aria-hidden />
            {m(message('chronicleChat.newConversation', {}))}
          </button>
        }
      />
      <PageBody className="flex flex-col">
        <div
          className="flex flex-col gap-[16px] max-md:min-h-0 max-md:flex-1 md:min-h-[560px] md:flex-1 md:flex-row"
          data-chronicle-chat-workbench
        >
          <aside
            aria-label={m(message('chronicleChat.listAria', {}))}
            className={cn(
              'flex min-h-0 w-full shrink-0 flex-col overflow-hidden rounded-md border border-border bg-surface max-md:flex-1 md:h-auto md:w-[320px]',
              threadOpen && 'max-md:hidden',
            )}
          >
            <div className="p-[8px] pb-0">
              <label className="flex items-center gap-[8px] rounded-sm bg-surface px-[10px] py-[7px] text-text-muted shadow-[inset_0_0_0_1px_var(--border-strong)] focus-within:shadow-[inset_0_0_0_2px_var(--accent)]">
                <Search className="size-[13px] shrink-0" aria-hidden />
                <input
                  data-filter-input
                  type="search"
                  aria-label={m(message('chronicleChat.search', {}))}
                  placeholder={m(message('chronicleChat.search', {}))}
                  value={conversationQuery}
                  onChange={(event) => setConversationQuery(event.target.value)}
                  className="min-w-0 flex-1 bg-transparent text-[13px] leading-[18px] text-text outline-none placeholder:text-text-muted"
                />
              </label>
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              {conversationsLoading && conversations.length === 0 ? (
                <p className={railNote} role="status">
                  {m(message('chronicleChat.loadingList', {}))}
                </p>
              ) : conversationsError ? (
                <p className="px-[16px] py-[10px] text-[13px] leading-[18px] text-danger-text" role="alert">
                  {m((conversationsFailure ?? productFailure('chronicle_chat_list_failed', {})).message)}{' '}
                  <TextLink intent="action" onClick={() => void refresh()}>
                    {m(message('chronicleChat.retry', {}))}
                  </TextLink>
                </p>
              ) : visibleConversations.length === 0 ? (
                <p className={railNote}>
                  {conversationQuery
                    ? m(message('chronicleChat.noMatch', { query: conversationQuery }))
                    : m(message('chronicleChat.noConversations', {}))}
                </p>
              ) : (
                <ul className="flex flex-col gap-[2px] p-[8px]">
                  {visibleConversations.map((conversation) => {
                    const isActive = active === conversation.thread_id;
                    const time = compactTimestamp(conversation.last_active_at);
                    return (
                      <li key={conversation.thread_id}>
                        <button
                          type="button"
                          aria-pressed={isActive}
                          onClick={() => {
                            setActive(conversation.thread_id);
                            setThreadOpen(true);
                          }}
                          className={cn(
                            'flex w-full flex-col gap-[2px] rounded-sm px-[12px] py-[8px] text-left',
                            isActive ? 'bg-item-current' : 'hover:bg-hover',
                          )}
                        >
                          <span
                            className={cn(
                              'break-words text-[13px] leading-[16px]',
                              isActive
                                ? 'font-semibold text-text'
                                : conversation.title
                                  ? 'text-text'
                                  : 'text-text-muted',
                            )}
                          >
                            {conversation.title ?? m(message('chronicleChat.untitled', {}))}
                          </span>
                          {time ? (
                            <time
                              data-conversation-last-active
                              dateTime={conversation.last_active_at}
                              className="text-[12px] leading-[16px] text-text-muted"
                            >
                              {time}
                            </time>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>

          <section
            className={cn(
              'flex min-w-0 flex-1 flex-col overflow-hidden rounded-md border border-border bg-surface max-md:min-h-0 md:min-h-0',
              !threadOpen && 'max-md:hidden',
            )}
          >
            {active ? (
              <header className="flex flex-wrap items-baseline gap-x-[12px] gap-y-1 border-b border-border-strong px-[24px] py-[14px]">
                <BackLink onClick={() => setThreadOpen(false)} className="mb-[6px] basis-full md:hidden">
                  {m(message('chronicleChat.backToList', {}))}
                </BackLink>
                <h2 className="min-w-0 break-words text-[15px] font-semibold leading-[20px] text-text">
                  {activeConversation?.title ?? m(message('chronicleChat.untitled', {}))}
                </h2>
                {activeConversation && activeTime ? (
                  <time
                    dateTime={activeConversation.last_active_at}
                    className="text-[12px] leading-[16px] text-text-muted"
                  >
                    {m(message('chronicleChat.lastActive', { time: activeTime }))}
                  </time>
                ) : null}
              </header>
            ) : null}

            <div className="min-h-0 flex-1 overflow-auto p-[24px]">
              {sendFailure ? (
                <p role="alert" className="mb-4 text-danger-text">
                  {m(sendFailure.message)}{' '}
                  <TextLink intent="action" onClick={retry}>
                    {m(message('chronicleChat.retry', {}))}
                  </TextLink>
                </p>
              ) : null}
              {!active ? (
                <p className={threadNote}>{m(message('chronicleChat.selectPrompt', {}))}</p>
              ) : loading ? (
                <p className={threadNote} role="status">
                  {m(message('chronicleChat.loadingThread', {}))}
                </p>
              ) : error && !sendFailure ? (
                <p role="alert" className="text-[13px] leading-[20px] text-danger-text">
                  {m((readFailure ?? productFailure('chronicle_chat_read_failed', {})).message)}{' '}
                  <TextLink intent="action" onClick={retry}>
                    {m(message('chronicleChat.retry', {}))}
                  </TextLink>
                </p>
              ) : messages.length === 0 ? (
                <p className={threadNote}>{m(message('chronicleChat.noMessages', {}))}</p>
              ) : (
                <ol className="flex flex-col gap-[24px]" aria-label={m(message('chronicleChat.messagesAria', {}))}>
                  {messages.map((entry, index) =>
                    entry.role === 'user' ? (
                      <UserTurn
                        key={`${entry.timestamp}-${index}`}
                        label={m(message('chronicleChat.you', {}))}
                        time={compactTimestamp(entry.timestamp)}
                        dateTime={entry.timestamp}
                      >
                        {entry.content}
                      </UserTurn>
                    ) : (
                      <AssistantTurn
                        key={`${entry.timestamp}-${index}`}
                        label={m(message('chronicleChat.assistant', {}))}
                        time={compactTimestamp(entry.timestamp)}
                        dateTime={entry.timestamp}
                      >
                        <ChatMessageContent content={entry.content} />
                      </AssistantTurn>
                    ),
                  )}
                  {pending ? (
                    <li className="flex flex-col gap-[6px]" role="status" data-chat-pending>
                      <AssistantPendingHeader label={m(message('chronicleChat.assistant', {}))} />
                      <span className="flex items-center gap-[8px]">
                        <span className="flex items-center gap-[4px]" aria-hidden>
                          <span className="size-[5px] rounded-full bg-accent" />
                          <span className="size-[5px] rounded-full bg-accent opacity-60" />
                          <span className="size-[5px] rounded-full bg-accent opacity-30" />
                        </span>
                        <span className="text-[13px] leading-[20px] text-text-secondary">
                          {m(message('chronicleChat.pending', {}))}
                        </span>
                      </span>
                    </li>
                  ) : null}
                </ol>
              )}
            </div>

            <div className="flex items-center gap-[10px] border-t border-border-strong px-[16px] py-[12px]">
              <input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void onSend();
                  }
                }}
                aria-label={m(message('chronicleChat.composer', {}))}
                placeholder={m(message('chronicleChat.composer', {}))}
                disabled={!active}
                className="min-w-0 flex-1 rounded-sm bg-surface px-[14px] py-[9px] text-[13px] leading-[16px] text-text shadow-[inset_0_0_0_1px_var(--border-strong)] outline-none placeholder:text-text-muted focus:shadow-[inset_0_0_0_2px_var(--accent)] disabled:text-text-muted"
              />
              <button
                type="button"
                onClick={() => void onSend()}
                disabled={!active || !draft.trim()}
                className={buttonClass({ variant: 'primary', className: 'shrink-0' })}
              >
                {m(message('chronicleChat.send', {}))}
              </button>
            </div>
          </section>
        </div>
      </PageBody>
    </PageScaffold>
  );
}
