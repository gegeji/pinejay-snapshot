import { useMessage } from '../../i18n';
import { message } from '../../../../src/shared/i18n/messages';
import { Button } from './Button';
import { Notice } from './Notice';

export function RefreshFailedBanner({ onRetry }: { onRetry: () => void }) {
  const m = useMessage();
  return (
    <Notice
      tone="warn"
      compact
      data-refresh-failed=""
      action={
        <Button size="sm" onClick={onRetry}>
          {m(message('shell.refreshFailed.retry', {}))}
        </Button>
      }
    >
      {m(message('shell.refreshFailed.text', {}))}
    </Notice>
  );
}
