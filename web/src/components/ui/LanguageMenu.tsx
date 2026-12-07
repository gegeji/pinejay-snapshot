import { Menu } from '@base-ui/react/menu';
import { Check, Languages } from 'lucide-react';
import { changeLocale, useLocale, useMessage } from '../../i18n';
import { isSupportedLocale, message, supportedLocales } from '../../../../src/shared/i18n/messages';
import { cn } from '../../lib/cn';
import { LOCALE_NAMES } from './LanguageSelect';
import { MENU_ITEM, MENU_SURFACE } from './Menu';

export function LanguageMenu({ className, iconSize = 17 }: { className?: string; iconSize?: number }) {
  const m = useMessage();
  const locale = useLocale();
  const label = m(message('shell.language.select', { current: m(LOCALE_NAMES[locale]) }));
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={label}
        title={label}
        data-language-menu
        className={cn(
          'inline-flex size-[40px] items-center justify-center rounded-md bg-transparent text-text-muted outline-none transition-colors',
          'hover:bg-hover hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
          className,
        )}
      >
        <Languages size={iconSize} aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="right" align="end" sideOffset={8}>
          <Menu.Popup className={cn(MENU_SURFACE, 'w-[200px]')}>
            <Menu.RadioGroup
              value={locale}
              onValueChange={(next) => {
                if (isSupportedLocale(next)) void changeLocale(next);
              }}
            >
              {supportedLocales.map((option) => (
                <Menu.RadioItem
                  key={option}
                  value={option}
                  lang={option}
                  className={cn(MENU_ITEM, 'data-[checked]:bg-nav-current data-[checked]:text-accent-text')}
                >
                  <span className="grow">{m(LOCALE_NAMES[option])}</span>
                  <Menu.RadioItemIndicator className="flex">
                    <Check size={14} aria-hidden />
                  </Menu.RadioItemIndicator>
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
