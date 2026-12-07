import { X } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import { Drawer } from '../../components/ui/Drawer';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';

export type TurnDrawerTab = 'process' | 'settings' | 'content';

const TABS: Array<{
  id: TurnDrawerTab;
  key: 'sessionTurns.drawer.tabProcess' | 'sessionTurns.drawer.tabSettings' | 'sessionTurns.drawer.tabContent';
}> = [
  { id: 'process', key: 'sessionTurns.drawer.tabProcess' },
  { id: 'settings', key: 'sessionTurns.drawer.tabSettings' },
  { id: 'content', key: 'sessionTurns.drawer.tabContent' },
];

const STEP_BUTTON =
  'focus-ring rounded-xs text-[13px] leading-[18px] text-text-secondary outline-none hover:text-text disabled:cursor-default disabled:text-text-disabled';

export function TurnDetailDrawer({
  open,
  onClose,
  title,
  range,
  onPrevious,
  onNext,
  turnId,
  process,
  settings,
  content,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  range: string | null;
  onPrevious: (() => void) | null;
  onNext: (() => void) | null;
  turnId: string | null;
  process: ReactNode;
  settings: ReactNode;
  content: ReactNode;
}) {
  const m = useMessage();
  const [tab, setTab] = useState<TurnDrawerTab>('process');
  const close = () => {
    setTab('process');
    onClose();
  };
  const header = (
    <div className="flex flex-col gap-[6px] px-[24px] pb-[10px] pt-[18px]">
      <div className="flex min-w-0 items-center gap-[12px]">
        <h2
          className="min-w-0 flex-1 truncate text-[17px] font-semibold leading-[24px] text-text"
          data-turn-drawer-title
        >
          {title}
        </h2>
        <button
          type="button"
          className={STEP_BUTTON}
          disabled={!onPrevious}
          onClick={() => onPrevious?.()}
          data-turn-drawer-previous
        >
          {m({ key: 'sessionTurns.drawer.previous', params: {} })}
        </button>
        <button
          type="button"
          className={STEP_BUTTON}
          disabled={!onNext}
          onClick={() => onNext?.()}
          data-turn-drawer-next
        >
          {m({ key: 'sessionTurns.drawer.next', params: {} })}
        </button>
        <button
          type="button"
          onClick={close}
          aria-label={m({ key: 'sessionTurns.drawer.close', params: {} })}
          className="focus-ring flex size-[24px] shrink-0 items-center justify-center rounded-xs text-text-secondary outline-none hover:bg-hover hover:text-text"
          data-turn-drawer-close
        >
          <X size={16} aria-hidden />
        </button>
      </div>
      {range ? <p className="text-[12px] leading-[16px] text-text-muted">{range}</p> : null}
      <div role="tablist" className="mt-[4px] flex gap-[20px]">
        {TABS.map((entry) => {
          const current = tab === entry.id;
          return (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={current}
              data-turn-drawer-tab={entry.id}
              onClick={() => setTab(entry.id)}
              className={cn(
                'focus-ring flex flex-col gap-[7px] rounded-xs text-[14px] leading-[20px] outline-none',
                current ? 'font-semibold text-text' : 'text-text-secondary hover:text-text',
              )}
            >
              <span>{m({ key: entry.key, params: {} })}</span>
              <span aria-hidden className={cn('h-[2px] rounded-[2px]', current ? 'bg-accent' : 'bg-transparent')} />
            </button>
          );
        })}
      </div>
    </div>
  );
  return (
    <Drawer
      open={open}
      onClose={close}
      width={640}
      modal={false}
      fullScreenNarrow
      ariaLabel={m({ key: 'sessionTurns.drawer.aria', params: {} })}
      header={header}
      bodyClassName="px-[24px] pb-[24px] pt-[14px]"
    >
      <div role="tabpanel" data-turn-drawer data-turn-drawer-panel={tab} data-turn-drawer-turn={turnId ?? undefined}>
        {tab === 'process' ? process : tab === 'settings' ? settings : content}
      </div>
    </Drawer>
  );
}
