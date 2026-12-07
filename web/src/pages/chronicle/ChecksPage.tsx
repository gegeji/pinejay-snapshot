import { IssueOriginProvider } from './checkShared';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { message } from '../../../../src/shared/i18n/messages';
import { Notice } from '../../components/ui/Notice';
import { PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { TextLink } from '../../components/ui/TextLink';
import {
  FINDING_GROUPS,
  useFindingBoard,
  type BoardFinding,
  type FindingGroup,
} from '../../hooks/useCheckFindingBoard';
import { useChecksHome } from '../../hooks/useChecksHome';
import { useChronicleQuery } from '../../hooks/useChronicleQuery';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { useLocale, useMessage } from '../../i18n';
import { UndoDialog } from './CheckFindingsBoard';
import { FindingsTable, ProgressTable, SummaryCards, WaitingList } from './ChecksHomeParts';

const WAITING_LIMIT = 50;
const MORE_PAGE = 50;

export default function ChecksPage() {
  const m = useMessage();
  const locale = useLocale();
  const narrow = useNarrowScreen();
  const firstPage = narrow ? 3 : 5;
  const [params, setParams] = useSearchParams();
  const linked = params.get('group');
  const [group, setGroup] = useState<FindingGroup>(
    (FINDING_GROUPS as readonly string[]).includes(linked ?? '') ? (linked as FindingGroup) : 'all',
  );
  const [extraPages, setExtraPages] = useState(0);
  const [undoing, setUndoing] = useState<BoardFinding | null>(null);
  const rawEntity = params.get('entity_id');
  const entityId = rawEntity && /^[1-9]\d*$/.test(rawEntity) ? Number(rawEntity) : null;
  const entityName = useEntityName(entityId);
  const home = useChecksHome();
  const board = useFindingBoard({
    group,
    firstPage,
    pageSize: MORE_PAGE,
    extraPages,
    entityId,
    waitingLimit: WAITING_LIMIT,
  });
  const shown = board.data.findings;

  const refresh = () => {
    void home.refresh();
    void board.refresh();
  };
  const homeLoading = !home.summary && !home.error;
  const boardLoading = !board.settled && !board.error && extraPages === 0;
  const bothError = home.error && board.error ? home.error : null;

  return (
    <IssueOriginProvider label={m(message('chronicleChecks.title', {}))}>
      <PageScaffold>
        <PageHeader
          eyebrow={m(message('shell.nav.chronicle', {}))}
          title={m(message('chronicleChecks.title', {}))}
        />
        <main className="mx-auto flex w-full max-w-[1440px] flex-col gap-[28px] px-[16px] pb-[40px] md:px-[32px]">
          {entityId !== null ? (
            <Notice tone="info" className="self-start">
              <span className="flex flex-wrap items-baseline gap-x-[16px]">
                <span>{m(message('chronicleChecks.entityFilter.label', { name: entityName ?? `#${entityId}` }))}</span>
                <TextLink
                  intent="action"
                  onClick={() => {
                    const next = new URLSearchParams(params);
                    next.delete('entity_id');
                    setExtraPages(0);
                    setParams(next);
                  }}
                >
                  {m(message('chronicleChecks.entityFilter.clear', {}))}
                </TextLink>
              </span>
            </Notice>
          ) : null}
          {homeLoading && boardLoading ? (
            <p className="py-10 text-row text-text-muted">{m(message('chronicleAuditor.loading', {}))}</p>
          ) : bothError ? (
            <Notice tone="error">
              <div className="flex flex-col gap-[6px]">
                <p>{m(message('chronicleChecks.loadFailed', {}))}</p>
                <TextLink intent="action" className="self-start" onClick={refresh}>
                  {m(message('chronicleChecks.retry', {}))}
                </TextLink>
                <p className="font-mono text-meta text-text-muted">{bothError}</p>
              </div>
            </Notice>
          ) : (
            <>
              {home.error ? (
                <Notice tone="error">
                  <div className="flex flex-col gap-[6px]">
                    <p>{m(message('chronicleChecks.loadFailed', {}))}</p>
                    <TextLink intent="action" className="self-start" onClick={refresh}>
                      {m(message('chronicleChecks.retry', {}))}
                    </TextLink>
                    <p className="font-mono text-meta text-text-muted">{home.error}</p>
                  </div>
                </Notice>
              ) : home.summary ? (
                <SummaryCards summary={home.summary} m={m} locale={locale} />
              ) : (
                <p className="py-4 text-row text-text-muted">{m(message('chronicleAuditor.loading', {}))}</p>
              )}
              {board.error ? (
                <Notice tone="error">
                  <div className="flex flex-col gap-[6px]">
                    <p>{m(message('chronicleChecks.loadFailed', {}))}</p>
                    <TextLink intent="action" className="self-start" onClick={refresh}>
                      {m(message('chronicleChecks.retry', {}))}
                    </TextLink>
                    <p className="font-mono text-meta text-text-muted">{board.error}</p>
                  </div>
                </Notice>
              ) : boardLoading ? (
                <p className="py-6 text-row text-text-muted">{m(message('chronicleAuditor.loading', {}))}</p>
              ) : (
                <>
                  <WaitingList
                    rows={board.data.waiting}
                    total={home.summary?.waiting ?? board.data.waiting.length}
                    m={m}
                    onChanged={refresh}
                  />
                  <FindingsTable
                    findings={shown}
                    counts={board.data.counts}
                    remaining={board.settled ? board.data.remaining : 0}
                    group={group}
                    onGroup={(next) => {
                      setGroup(next);
                      setExtraPages(0);
                    }}
                    onMore={() => setExtraPages((count) => count + 1)}
                    onUndo={setUndoing}
                    m={m}
                    locale={locale}
                  />
                </>
              )}
              {home.summary ? <ProgressTable rows={home.progress} m={m} locale={locale} narrow={narrow} /> : null}
            </>
          )}
        </main>
        {undoing ? (
          <UndoDialog
            finding={undoing}
            onClose={() => setUndoing(null)}
            onDone={() => {
              setUndoing(null);
              refresh();
            }}
          />
        ) : null}
      </PageScaffold>
    </IssueOriginProvider>
  );
}

function useEntityName(entityId: number | null): string | null {
  const q = useChronicleQuery(entityId === null ? null : `/api/chronicle/profiles/${entityId}?limit=1`, {
    identityBound: true,
  });
  const entity = (q.payload as { entity?: { display_name?: unknown } } | null)?.entity;
  return typeof entity?.display_name === 'string' ? entity.display_name : null;
}
