import { Menu } from '@base-ui/react/menu';
import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { useTheme } from 'next-themes';
import { useMessage } from '../../i18n';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import { cn } from '../../lib/cn';
import { MENU_ITEM, MENU_SURFACE } from './Menu';

export type ThemeMode = 'light' | 'dark' | 'system';

const MODES: readonly ThemeMode[] = ['light', 'dark', 'system'];

const ICON: Record<ThemeMode, typeof Sun> = { light: Sun, dark: Moon, system: Monitor };

const THEME_LABELS: Record<ThemeMode, MessageRef> = {
  light: message('shell.theme.light', {}),
  dark: message('shell.theme.dark', {}),
  system: message('shell.theme.system', {}),
};

function useThemeMode(): [ThemeMode, (mode: ThemeMode) => void] {
  const { theme, setTheme } = useTheme();
  const current: ThemeMode = theme === 'light' || theme === 'dark' ? theme : 'system';
  return [current, setTheme];
}

export function ThemeMenu({ className, iconSize = 17 }: { className?: string; iconSize?: number }) {
  const m = useMessage();
  const [current, setMode] = useThemeMode();
  const CurrentIcon = ICON[current];
  const label = m(message('shell.theme.menu', { current: m(THEME_LABELS[current]) }));
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={label}
        title={label}
        data-theme-menu
        data-theme-current={current}
        className={cn(
          'inline-flex size-[40px] items-center justify-center rounded-md bg-transparent text-text-muted outline-none transition-colors',
          'hover:bg-hover hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
          className,
        )}
      >
        <CurrentIcon size={iconSize} aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="right" align="end" sideOffset={8}>
          <Menu.Popup className={cn(MENU_SURFACE, 'w-[200px]')}>
            <Menu.RadioGroup value={current} onValueChange={(next) => setMode(next as ThemeMode)}>
              {MODES.map((mode) => {
                const Icon = ICON[mode];
                return (
                  <Menu.RadioItem
                    key={mode}
                    value={mode}
                    className={cn(MENU_ITEM, 'data-[checked]:bg-nav-current data-[checked]:text-accent-text')}
                  >
                    <Icon size={14} aria-hidden className="shrink-0" />
                    <span className="grow">{m(THEME_LABELS[mode])}</span>
                    <Menu.RadioItemIndicator className="flex">
                      <Check size={14} aria-hidden />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                );
              })}
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

export function ThemeSegment({ className }: { className?: string }) {
  const m = useMessage();
  const [current, setMode] = useThemeMode();
  return (
    <div
      role="radiogroup"
      aria-label={m(message('shell.themeLabel', {}))}
      data-theme-current={current}
      className={cn('flex gap-[2px] rounded-sm bg-tag p-[3px]', className)}
    >
      {MODES.map((mode) => (
        <button
          key={mode}
          type="button"
          role="radio"
          aria-checked={current === mode}
          onClick={() => setMode(mode)}
          className={cn(
            'rounded-xs px-[10px] py-[3px] text-[12px] leading-[18px] text-text-secondary outline-none focus-visible:outline-2 focus-visible:outline-accent',
            current === mode && 'bg-surface font-semibold text-text shadow-[inset_0_0_0_1px_var(--border-strong)]',
          )}
        >
          {m(THEME_LABELS[mode])}
        </button>
      ))}
    </div>
  );
}
