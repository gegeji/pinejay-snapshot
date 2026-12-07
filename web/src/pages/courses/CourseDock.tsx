import { useState, type KeyboardEvent } from 'react';
import { Send } from 'lucide-react';

import { Button } from '../../components/ui/Button';
import { useMessage } from '../../i18n';
import { message as productMessage } from '../../../../src/shared/i18n/messages';
import type { CourseActionOption } from '../../hooks/useCourseLive';
import { cn } from '../../lib/cn';

const HIDDEN_ACTIONS = new Set(['enable_auto', 'pause_auto']);
export const MAX_MESSAGE_CHARS = 4096;

export function dockActions(actions: readonly CourseActionOption[] | undefined): CourseActionOption[] {
  return (actions ?? []).filter((action) => !HIDDEN_ACTIONS.has(action.key));
}

export function CourseDock({
  actions,
  notice,
  busy,
  onAction,
  onSend,
  className,
}: {
  actions: readonly CourseActionOption[];
  notice: string | null;
  busy: boolean;
  onAction: (action: CourseActionOption) => void;
  onSend: (text: string) => Promise<boolean>;
  className?: string;
}) {
  const m = useMessage();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const trimmed = text.trim();

  const submit = async () => {
    if (!trimmed || sending) return;
    setSending(true);
    const accepted = await onSend(trimmed);
    setSending(false);
    if (accepted) setText('');
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  };

  return (
    <div data-course-dock className={cn('flex flex-col gap-[10px]', className)}>
      {actions.length > 0 ? (
        <div className="flex flex-wrap gap-[8px] max-md:gap-[6px]">
          {actions.map((action) => (
            <Button
              key={action.token}
              variant={action.key === 'continue' ? 'primary' : 'secondary'}
              data-course-action={action.key}
              disabled={busy}
              onClick={() => onAction(action)}
              className={cn('rounded-sm', action.key === 'continue' && 'font-semibold')}
            >
              {action.label}
            </Button>
          ))}
        </div>
      ) : null}
      {notice ? (
        <p role="status" data-course-notice className="text-meta text-text-muted">
          {notice}
        </p>
      ) : null}
      <div className="flex items-center gap-[10px] rounded-[12px] border border-border bg-canvas py-[8px] pl-[14px] pr-[8px] focus-within:border-border-strong">
        <textarea
          rows={1}
          value={text}
          maxLength={MAX_MESSAGE_CHARS}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={m(productMessage('courses.live.askPlaceholder', {}))}
          aria-label={m(productMessage('courses.live.askPlaceholder', {}))}
          className="max-h-[120px] min-h-[24px] min-w-0 flex-1 resize-none bg-transparent py-[2px] text-[14px] leading-[20px] text-text outline-none placeholder:text-text-placeholder"
        />
        <button
          type="button"
          aria-label={m(productMessage('courses.live.send', {}))}
          disabled={!trimmed || sending}
          onClick={() => void submit()}
          className="focus-ring flex size-[30px] shrink-0 items-center justify-center rounded-full bg-text text-surface outline-none disabled:opacity-35"
        >
          <Send size={14} aria-hidden />
        </button>
      </div>
    </div>
  );
}
