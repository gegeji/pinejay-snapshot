import { useTranslation } from 'react-i18next';
import { useMessage } from '../i18n';
import { projectHostLogLine } from '../lib/host-log-projection';
import {
  diffSemanticValues,
  projectSemanticValue,
  semanticFieldLabel,
  type SemanticDiffOptions,
  type SemanticFormatOptions,
} from '../lib/semantic-projection';

export function useSemanticProjection() {
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'zh-CN';
  const m = useMessage();
  return {
    hostLog: (raw: string) => projectHostLogLine(raw, { locale, m }),
    project: (value: unknown, options: SemanticFormatOptions = {}) =>
      projectSemanticValue(value, { ...options, locale, m }),
    diff: (before: unknown, after: unknown, options: SemanticDiffOptions = {}) =>
      diffSemanticValues(before, after, { ...options, locale, m }),
    fieldLabel: (key: string) => semanticFieldLabel(key, m),
  };
}
