import type { ReactNode } from 'react';

import { cn } from '../../lib/cn';

export const CHAT_TURN_GAP = 'gap-[24px]';

function TurnMeta({ label, time, dateTime, assistant }: TurnHeader & { assistant: boolean }) {
  return (
    <span className="flex items-baseline gap-[8px]">
      <span
        className={cn('text-[12px] leading-[16px]', assistant ? 'font-medium text-text-secondary' : 'text-text-muted')}
      >
        {label}
      </span>
      {time ? (
        <time
          data-message-timestamp
          dateTime={dateTime}
          className="text-[12px] leading-[16px] tabular-nums text-text-muted"
        >
          {time}
        </time>
      ) : null}
    </span>
  );
}

interface TurnHeader {
  label: string;
  time?: string;
  dateTime?: string;
}

export function UserTurn({
  children,
  as: Tag = 'li',
  ...header
}: TurnHeader & { children: ReactNode; as?: 'li' | 'div' }) {
  return (
    <Tag data-chat-turn="user" className="flex flex-col items-end gap-[4px]">
      <TurnMeta {...header} assistant={false} />
      <div className="max-w-[640px] whitespace-pre-wrap break-words rounded-[12px] bg-hover px-[14px] py-[9px] text-[14px] leading-[22px] text-text">
        {children}
      </div>
    </Tag>
  );
}

export function AssistantTurn({
  children,
  as: Tag = 'li',
  ...header
}: TurnHeader & { children: ReactNode; as?: 'li' | 'div' }) {
  return (
    <Tag data-chat-turn="assistant" className="flex flex-col gap-[6px]">
      <TurnMeta {...header} assistant />
      <div className="max-w-[760px] break-words text-[14px] leading-[22px] text-text">{children}</div>
    </Tag>
  );
}

export function AssistantPendingHeader({ label }: { label: string }) {
  return <TurnMeta label={label} assistant />;
}
