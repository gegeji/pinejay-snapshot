import { useState, type FormEvent } from 'react';

import { Panel } from '../../components/ui/Panel';
import { Dot } from '../../components/ui/StatusDot';
import { TextField } from '../../components/ui/TextField';
import { TextLink } from '../../components/ui/TextLink';
import type { CheckAssistant, CheckAssistantTurn } from '../../hooks/useCheckAssistant';
import { cn } from '../../lib/cn';
import type { Translate } from './CheckViewBlocks';

export function lastExchange(turns: readonly CheckAssistantTurn[]): CheckAssistantTurn[] {
  const lastUser = turns.map((t) => t.role).lastIndexOf('user');
  if (lastUser < 0) {
    const reply = [...turns].reverse().find((t) => t.role === 'assistant');
    return reply ? [reply] : [];
  }
  const reply = turns.slice(lastUser + 1).filter((t) => t.role === 'assistant');
  return [turns[lastUser]!, ...(reply.length ? [reply[reply.length - 1]!] : [])];
}

function Corner({
  assistant,
  shown,
  onToggle,
  t,
}: {
  assistant: CheckAssistant;
  shown: boolean;
  onToggle: () => void;
  t: Translate;
}) {
  const state = assistant.view?.state ?? 'starting';
  const model = assistant.view?.model ?? '';
  if (state === 'ended')
    return (
      <span data-assistant-state="ended" className="flex items-center gap-[8px] text-row text-text-secondary">
        <Dot className="text-idle" />
        <span>
          {t('assistant.ended')}{' '}
          <TextLink intent="plain" onClick={onToggle}>
            {shown ? t('assistant.hideTalk') : t('assistant.seeTalk')}
          </TextLink>
        </span>
      </span>
    );
  if (state === 'unavailable' || assistant.failed)
    return (
      <span data-assistant-state="unavailable" className="flex items-center gap-[8px] text-row text-text-secondary">
        <Dot className="text-danger" />
        <span>
          {t('assistant.unavailable')}{' '}
          <TextLink intent="plain" disabled={assistant.sending} onClick={() => void assistant.retry()}>
            {t('assistant.retry')}
          </TextLink>
        </span>
      </span>
    );
  const online = state === 'online';
  return (
    <span
      data-assistant-state={online ? 'online' : 'starting'}
      className="flex items-center gap-[8px] text-row text-text-secondary"
    >
      <Dot hollow={!online} className="text-positive" />
      <span>{online ? t('assistant.online', { model }) : t('assistant.starting')}</span>
    </span>
  );
}

function Turns({ turns, compact }: { turns: readonly CheckAssistantTurn[]; compact: boolean }) {
  return (
    <div className="flex flex-col gap-[10px]">
      {turns.map((turn, i) =>
        turn.role === 'user' ? (
          <div
            key={i}
            className={cn(
              'self-end rounded-md bg-hover px-[12px] py-[8px] text-[13px] leading-[20px] text-text [overflow-wrap:anywhere]',
              compact ? 'max-w-[85%]' : 'max-w-[280px]',
            )}
          >
            {turn.text}
          </div>
        ) : (
          <p key={i} className="text-[13px] leading-[20px] text-text [overflow-wrap:anywhere]">
            {turn.text}
          </p>
        ),
      )}
    </div>
  );
}

export function CheckAssistantPanel({
  assistant,
  narrow,
  t,
}: {
  assistant: CheckAssistant;
  narrow: boolean;
  t: Translate;
}) {
  const [text, setText] = useState('');
  const [shown, setShown] = useState(false);
  const view = assistant.view;
  const ended = view?.state === 'ended';
  const unavailable = view?.state === 'unavailable' || assistant.failed;
  const live = view?.turns ?? [];
  const kept = view?.logs.length ? view.logs[view.logs.length - 1]!.turns : [];
  const all = ended && live.length === 0 ? kept : live;
  const exchange = lastExchange(all);
  const latestReply = [...all].reverse().find((x) => x.role === 'assistant') ?? null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const line = text.trim();
    if (!line || assistant.sending) return;
    if (await assistant.say(line)) setText('');
  };

  return (
    <Panel
      data-check-assistant
      className={cn('flex flex-col', narrow ? 'gap-[8px] px-[14px] py-[12px]' : 'gap-[12px] p-[16px]')}
    >
      <div className="flex items-center gap-[8px]">
        <h2
          className={cn(
            'grow font-semibold text-text',
            narrow ? 'text-[14px] leading-[20px]' : 'text-[15px] leading-[22px]',
          )}
        >
          {t('assistant.title')}
        </h2>
        <Corner assistant={assistant} shown={shown} onToggle={() => setShown((v) => !v)} t={t} />
      </div>
      {shown ? (
        <Turns turns={all} compact={narrow} />
      ) : narrow ? (
        latestReply ? (
          <p className="text-[13px] leading-[20px] text-text [overflow-wrap:anywhere]">
            {latestReply.text}
            {all.length > 1 && !ended ? (
              <>
                {' '}
                <TextLink intent="plain" onClick={() => setShown(true)}>
                  {t('assistant.seeTalk')}
                </TextLink>
              </>
            ) : null}
          </p>
        ) : null
      ) : exchange.length ? (
        <Turns turns={exchange} compact={false} />
      ) : null}
      {view?.working ? (
        <p role="status" className="text-meta text-text-muted">
          {t('assistant.working')}
        </p>
      ) : null}
      {ended ? null : (
        <form onSubmit={(e) => void submit(e)}>
          <TextField
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={2000}
            disabled={unavailable || assistant.sending}
            placeholder={t('assistant.placeholder')}
            aria-label={t('assistant.placeholder')}
            wrapperClassName={narrow ? 'h-[40px] px-[12px]' : undefined}
            className={narrow ? 'text-[14px]' : undefined}
          />
        </form>
      )}
    </Panel>
  );
}
