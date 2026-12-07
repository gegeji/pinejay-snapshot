import type { useMessage } from '../../i18n';
import type { TranscriptItemView } from '../../hooks/useSessionDetail';

type MessageRenderer = ReturnType<typeof useMessage>;

export function retryText(item: TranscriptItemView, m: MessageRenderer): string {
  const semantic = item.semantic;
  if (semantic?.type !== 'model_retry') return '';
  const { status, attempt, maxRetries, retryInMs } = semantic;
  if (attempt === null || maxRetries === null || retryInMs === null)
    return m({ key: 'sessionTurns.process.retryPlain', params: {} });
  const seconds = (retryInMs / 1000).toFixed(1);
  return status === 429
    ? m({ key: 'sessionTurns.process.retry429', params: { seconds, attempt, max: maxRetries } })
    : status !== null
      ? m({ key: 'sessionTurns.process.retryStatus', params: { status, seconds, attempt, max: maxRetries } })
      : m({ key: 'sessionTurns.process.retryNoStatus', params: { seconds, attempt, max: maxRetries } });
}
