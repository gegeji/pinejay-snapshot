import { ChevronDown, ChevronRight, Languages } from 'lucide-react';
import { changeLocale, useLocale, useMessage } from '../../i18n';
import {
  isSupportedLocale,
  message,
  supportedLocales,
  type MessageRef,
  type SupportedLocale,
} from '../../../../src/shared/i18n/messages';
import { cn } from '../../lib/cn';

export const LOCALE_NAMES: Record<SupportedLocale, MessageRef> = {
  'zh-CN': message('shell.language.names.zh-CN', {}),
  en: message('shell.language.names.en', {}),
  'zh-HK': message('shell.language.names.zh-HK', {}),
  ja: message('shell.language.names.ja', {}),
};

export function LanguageSelect({ variant = 'inline', className }: { variant?: 'inline' | 'row'; className?: string }) {
  const m = useMessage();
  const locale = useLocale();
  const label = m({ key: 'shell.language.select', params: { current: m(LOCALE_NAMES[locale]) } });
  const select = (
    <select
      data-language-select
      aria-label={label}
      value={locale}
      onChange={(event) => {
        const next = event.target.value;
        if (isSupportedLocale(next)) void changeLocale(next);
      }}
      className={cn(
        variant === 'row'
          ? 'absolute inset-0 cursor-pointer appearance-none opacity-0'
          : 'h-[32px] min-w-0 cursor-pointer appearance-none rounded-sm border border-border-strong bg-surface pr-[28px] pl-[30px] text-[13px] leading-[18px] text-text hover:bg-hover',
        'focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-border-strong focus-visible:outline-offset-2',
      )}
    >
      {supportedLocales.map((option) => (
        <option key={option} value={option} lang={option}>
          {m(LOCALE_NAMES[option])}
        </option>
      ))}
    </select>
  );
  if (variant === 'inline')
    return (
      <span className={cn('relative inline-flex items-center', className)}>
        <Languages
          size={14}
          aria-hidden
          className="pointer-events-none absolute left-[10px] shrink-0 text-text-muted"
        />
        {select}
        <ChevronDown
          size={14}
          aria-hidden
          className="pointer-events-none absolute right-[10px] shrink-0 text-text-muted"
        />
      </span>
    );
  return (
    <span
      className={cn(
        'relative inline-flex items-center gap-[6px] text-[13px] leading-[18px] text-text-secondary has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-border-strong',
        className,
      )}
    >
      {m(LOCALE_NAMES[locale])}
      <ChevronRight size={14} aria-hidden className="shrink-0 text-text-muted" />
      {select}
    </span>
  );
}
