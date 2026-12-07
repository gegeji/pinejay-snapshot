import { useLocation } from 'react-router-dom';

import { message } from '../../../src/shared/i18n/messages';
import { EmptyState, ErrorState, Skeleton } from '../components/ui/Notice';
import { PageBody, PageScaffold } from '../components/ui/PageScaffold';
import { TextLink } from '../components/ui/TextLink';
import { useModules } from '../hooks/useModules';
import { useMessage } from '../i18n';
import type { WebPanelContribution } from './contributions';
import { PanelContributionView } from './PanelSlot';

function pageForPath(pages: readonly WebPanelContribution[], path: string): WebPanelContribution | undefined {
  const exact = pages.find((entry) => entry.route?.path === path);
  if (exact) return exact;
  let best: WebPanelContribution | undefined;
  for (const entry of pages) {
    const base = entry.route?.path;
    if (!entry.route?.subtree || !base || !path.startsWith(`${base}/`)) continue;
    if (!best || base.length > (best.route?.path.length ?? 0)) best = entry;
  }
  return best;
}

export default function ModulePage() {
  const m = useMessage();
  const { pathname } = useLocation();
  const { forSlot, loading, error } = useModules();
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const page = pageForPath(forSlot('page'), path);

  if (page) {
    return <PanelContributionView<'page'> contribution={page} props={{}} />;
  }
  if (loading) {
    return (
      <PageScaffold data-view="module">
        <PageBody className="pt-[26px]">
          <Skeleton label={m(message('shell.app.loading', {}))} />
        </PageBody>
      </PageScaffold>
    );
  }
  return (
    <PageScaffold data-view="module">
      <PageBody className="flex items-start justify-center pt-[64px]">
        {error ? (
          <ErrorState title={m(message('shell.module.readFailed', {}))} />
        ) : (
          <EmptyState
            title={m(message('shell.module.disabledTitle', {}))}
            description={m(message('shell.module.disabledBody', {}))}
            action={
              <TextLink intent="go" to="/">
                {m(message('shell.module.backToOverview', {}))}
              </TextLink>
            }
          />
        )}
      </PageBody>
    </PageScaffold>
  );
}
