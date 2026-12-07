import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { BackLink } from '../../components/ui/BackLink';
import { Button, buttonClass } from '../../components/ui/Button';
import { Notice } from '../../components/ui/Notice';
import { PageScaffold, useIsNarrow } from '../../components/ui/PageScaffold';
import { Segment } from '../../components/ui/Segment';
import { StatusDot } from '../../components/ui/StatusDot';
import { TextArea, TextField } from '../../components/ui/TextField';
import { TextLink } from '../../components/ui/TextLink';
import { useFetchJson } from '../../hooks/useFetchJson';
import { useLocale } from '../../i18n';
import { apiFetch } from '../../lib/apiFetch';
import { cn } from '../../lib/cn';
import {
  DraftReviewBody,
  DraftSubmitted,
  choicesFor,
  clockTime,
  dayTime,
  shortDate,
  useDraftCopy,
  type Choices,
  type DraftPreview,
  type DraftVersion,
} from './draftReview';

interface DraftItem {
  documentKey: string;
  articleId: string;
  title: string;
  firstLine: string;
  createdAt: number;
  updatedAt: number;
  chars: number;
  status: 'new' | 'changed' | 'conflict';
  changeCount: number;
  contentSha256: string;
  skippedAt?: string | null;
}

interface DraftList {
  ok: boolean;
  configured: boolean;
  sourceUnreadable: boolean;
  book: string;
  latestUpdate: number | null;
  items: DraftItem[];
  skipped: DraftItem[];
  documents: Array<{ documentKey: string; version: number; title: string | null }>;
}

interface DraftDetail {
  ok: boolean;
  item: DraftItem | null;
  text: string | null;
  variants: Array<{ deviceLabel: string; content: string }> | null;
  preview: DraftPreview | null;
  versions: DraftVersion[];
  tooLong?: boolean;
}

const LIST_URL = '/api/chronicle/drafts';
const OPTIONS = { checkHttp: true } as const;

const newOpId = () => crypto.randomUUID();

async function postAction(action: string, body: Record<string, unknown>) {
  const res = await apiFetch(`/api/chronicle/draft-actions/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ opId: newOpId(), ...body }),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

function draftsTitle(t: ReturnType<typeof useDraftCopy>, book: string | undefined): string {
  return book ? t('title', { book }) : t('titleNoBook');
}

function useDraftLabel() {
  const t = useDraftCopy();
  const locale = useLocale();
  return (item: Pick<DraftItem, 'title' | 'firstLine' | 'createdAt'>) => {
    if (item.title) return item.title;
    const first = item.firstLine.length > 14 ? `${item.firstLine.slice(0, 14)}…` : item.firstLine;
    return t('untitled', { date: shortDate(item.createdAt, locale), first });
  };
}

const TONE = { new: 'info', changed: 'warning', conflict: 'danger' } as const;

function useStatusLine() {
  const t = useDraftCopy();
  const locale = useLocale();
  return (item: DraftItem) => {
    const time = clockTime(item.updatedAt, locale);
    if (item.status === 'conflict') return t('statusConflict');
    if (item.status === 'changed') return t('statusChanged', { n: item.changeCount, time });
    return t('statusNew', { chars: item.chars.toLocaleString('en-US'), time });
  };
}

function DraftRows({ items, current }: { items: DraftItem[]; current: string | undefined }) {
  const label = useDraftLabel();
  const statusLine = useStatusLine();
  return (
    <div className="flex flex-col gap-[2px] rounded-[12px] bg-surface p-1 shadow-[inset_0_0_0_1px_var(--border)]">
      {items.map((item) => {
        const active = item.articleId === current;
        return (
          <Link
            key={item.documentKey}
            to={`/m/chronicle/drafts/${encodeURIComponent(item.articleId)}`}
            aria-current={active ? 'true' : undefined}
            className={cn(
              'focus-ring flex flex-col gap-1 rounded-sm px-3 py-[10px]',
              active ? 'bg-item-current' : 'hover:bg-hover',
            )}
          >
            <span
              className={cn('truncate text-[15px] leading-[22px] text-text md:text-body', active && 'font-semibold')}
            >
              {label(item)}
            </span>
            <StatusDot tone={TONE[item.status]}>
              <span className={cn('text-row', active ? 'text-text-secondary' : 'text-text-muted')}>
                {statusLine(item)}
              </span>
            </StatusDot>
          </Link>
        );
      })}
    </div>
  );
}

function ConflictPicker({
  detail,
  label,
  onContinue,
  onSkip,
  back,
}: {
  detail: DraftDetail;
  label: string;
  onContinue: (variant: number) => void;
  onSkip: () => void;
  back: React.ReactNode;
}) {
  const t = useDraftCopy();
  const [selected, setSelected] = useState(0);
  const variants = detail.variants ?? [];
  const chosen = variants[selected];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div data-scroll-restore="draft" className="flex flex-1 flex-col gap-4 overflow-y-auto px-4 pt-3 md:px-6 md:pt-5">
        {back}
        <div className="flex flex-col gap-1">
          <h2 className="text-[22px] font-semibold leading-7 text-text">{label}</h2>
          <StatusDot tone="danger">
            <span className="text-row text-text-muted">{t('statusConflictHead')}</span>
          </StatusDot>
        </div>
        {variants.map((variant, index) => (
          <button
            key={index}
            type="button"
            aria-pressed={index === selected}
            onClick={() => setSelected(index)}
            className={cn(
              'focus-ring flex flex-col gap-2 rounded-[12px] p-[14px] text-left',
              index === selected
                ? 'bg-item-current shadow-[inset_0_0_0_1px_var(--action-border)]'
                : 'bg-surface shadow-[inset_0_0_0_1px_var(--border)]',
            )}
          >
            <span className={cn('text-body text-text', index === selected && 'font-semibold')}>
              {t('device', { device: variant.deviceLabel, chars: variant.content.length.toLocaleString('en-US') })}
            </span>
            <DifferingWords variants={variants} index={index} />
          </button>
        ))}
        <p className="text-row text-text-muted">{t('conflictNote')}</p>
      </div>
      <div className="flex shrink-0 gap-2 border-t border-border bg-surface px-4 pb-6 pt-3 md:justify-end md:px-6 md:pb-3">
        <Button variant="secondary" className="w-24 shrink-0 md:w-20" onClick={onSkip}>
          {t('skip')}
        </Button>
        <Button variant="primary" className="flex-1 md:flex-none" onClick={() => onContinue(selected)}>
          {t('useVariant', { device: chosen?.deviceLabel ?? '' })}
        </Button>
      </div>
    </div>
  );
}

function DifferingWords({ variants, index }: { variants: NonNullable<DraftDetail['variants']>; index: number }) {
  const text = differingParagraphs(variants, index);
  const other = differingParagraphs(variants, index === 0 ? 1 : 0);
  let head = 0;
  while (head < text.length && text[head] === other[head]) head += 1;
  let tail = 0;
  while (
    tail < text.length - head &&
    tail < other.length - head &&
    text[text.length - 1 - tail] === other[other.length - 1 - tail]
  ) {
    tail += 1;
  }
  return (
    <span className="whitespace-pre-wrap text-[15px] leading-6 text-text">
      {text.slice(0, head)}
      <ins>{text.slice(head, text.length - tail)}</ins>
      {text.slice(text.length - tail)}
    </span>
  );
}

function differingParagraphs(variants: NonNullable<DraftDetail['variants']>, index: number): string {
  const others = new Set(variants.filter((_, i) => i !== index).flatMap((v) => v.content.split('\n')));
  return variants[index]!.content.split('\n')
    .filter((line) => line.trim() && !others.has(line))
    .join('\n');
}

function DraftDetailPane({
  articleId,
  list,
  refreshList,
}: {
  articleId: string;
  list: DraftList;
  refreshList: () => Promise<unknown> | void;
}) {
  const t = useDraftCopy();
  const locale = useLocale();
  const navigate = useNavigate();
  const label = useDraftLabel();
  const statusLine = useStatusLine();
  const narrow = useIsNarrow();
  const [variant, setVariant] = useState<number | null>(null);
  const url = `/api/chronicle/drafts/item?article=${encodeURIComponent(articleId)}${variant === null ? '' : `&variant=${variant}`}`;
  const detail = useFetchJson<DraftDetail>(url, OPTIONS);
  const [picked, setPicked] = useState<Choices>({});
  const [stale, setStale] = useState<{ time: string | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<DraftVersion[] | null>(null);
  const data = detail.data;
  const choices = useMemo(() => choicesFor(data?.preview?.changes ?? [], picked), [data?.preview, picked]);

  const heading = (entry: DraftItem) => entry.title || shortDate(entry.createdAt, locale);
  const back = narrow ? <BackLink to="/m/chronicle/drafts">{draftsTitle(t, list.book)}</BackLink> : null;
  const remaining = list.items.filter((i) => i.articleId !== articleId).length;
  const item = data?.item ?? list.items.find((i) => i.articleId === articleId) ?? null;

  if (done) {
    return (
      <DraftSubmitted
        title={item ? label(item) : ''}
        versions={done}
        remaining={remaining}
        back={back}
        onNext={() => navigate('/m/chronicle/drafts')}
      />
    );
  }
  if (detail.error) {
    return (
      <p role="alert" className="p-4 text-danger-text">
        {t('unreadable')}{' '}
        <TextLink intent="action" onClick={() => void detail.refresh()}>
          {t('retry')}
        </TextLink>
      </p>
    );
  }
  if (!data || !item) return <p className="p-4 text-text-muted">{t('loading')}</p>;

  const skip = async () => {
    await postAction('skip', { documentKey: item.documentKey, contentSha256: item.contentSha256 });
    await refreshList();
    navigate('/m/chronicle/drafts');
  };

  if (data.tooLong) {
    return (
      <div className="flex flex-col gap-3 p-4 md:p-6">
        {back}
        <h2 className="text-[22px] font-semibold leading-7 text-text">{heading(item)}</h2>
        <Notice
          tone="warn"
          action={
            <Button size="sm" onClick={() => void skip()}>
              {t('skip')}
            </Button>
          }
        >
          {t('tooLong', { limit: '50,000' })}
        </Notice>
      </div>
    );
  }
  if (data.variants && variant === null) {
    return (
      <ConflictPicker
        detail={data}
        label={label(item)}
        back={back}
        onSkip={() => void skip()}
        onContinue={setVariant}
      />
    );
  }
  if (data.text === null || !data.preview) return <p className="p-4 text-text-muted">{t('loading')}</p>;

  const submit = async () => {
    setBusy(true);
    setFailed(false);
    const { status, json } = await postAction('commit', {
      articleId,
      contentSha256: data.preview!.contentSha256,
      baseVersion: data.preview!.baseVersion,
      fingerprint: data.preview!.fingerprint,
      classifications: choices,
      ...(variant === null ? {} : { variant }),
    });
    setBusy(false);
    if (status === 200) {
      setDone(json.versions as DraftVersion[]);
      void refreshList();
    } else if (status === 409) {
      setStale({ time: typeof json.updatedAt === 'number' ? clockTime(json.updatedAt, locale) : null });
    } else {
      setFailed(true);
    }
  };

  const isChange = data.preview.baseVersion > 0;
  return (
    <DraftReviewBody
      key={item.documentKey}
      title={heading(item)}
      statusLine={
        isChange
          ? t('againstVersion', {
              version: data.preview.baseVersion,
              n: data.preview.changes.length,
              time: clockTime(item.updatedAt, locale),
            })
          : statusLine({ ...item, status: 'new' })
      }
      tone={isChange ? 'warning' : 'info'}
      text={data.text}
      preview={data.preview}
      previousAt={data.versions[0]?.committedAt ?? null}
      choices={choices}
      onChoose={(key, kind) => setPicked((current) => ({ ...current, [key]: kind }))}
      stale={stale}
      error={failed}
      busy={busy}
      onSubmit={() => void submit()}
      onSkip={() => void skip()}
      onRefresh={() => {
        setStale(null);
        void detail.refresh();
        void refreshList();
      }}
      back={back}
    />
  );
}

export default function DraftsPage() {
  const t = useDraftCopy();
  const locale = useLocale();
  const navigate = useNavigate();
  const narrow = useIsNarrow();
  const { articleId } = useParams();
  const list = useFetchJson<DraftList>(LIST_URL, OPTIONS);
  const data = list.data;
  const refresh = useCallback(() => list.refresh(), [list]);
  const only = data?.items.length === 1 ? data.items[0]!.articleId : null;

  useEffect(() => {
    if (only && !articleId) navigate(`/m/chronicle/drafts/${encodeURIComponent(only)}`, { replace: true });
  }, [only, articleId, navigate]);

  const showList = !narrow || !articleId;
  const showDetail = Boolean(articleId && data);
  const unreadable = Boolean(list.error) || Boolean(data?.sourceUnreadable);
  const latest = data?.latestUpdate ? t('latest', { time: dayTime(data.latestUpdate, locale, t('today')) }) : null;
  const pasteAction = (
    <Link to="/m/chronicle/drafts/paste" className={buttonClass({ variant: 'secondary', size: 'sm' })}>
      {t('paste')}
    </Link>
  );

  return (
    <PageScaffold>
      <div className={cn('flex min-h-0 flex-1 flex-col gap-5', narrow && articleId ? '' : 'px-4 py-4 md:px-8 md:py-6')}>
        {showList ? (
          <header className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-col gap-1">
              <p className="hidden text-meta text-text-muted md:block">{t('section')}</p>
              <h1 className="text-h1 text-text">{draftsTitle(t, data?.book)}</h1>
              {latest ? <p className="text-row text-text-muted md:hidden">{latest}</p> : null}
            </div>
            <div className="hidden items-center gap-4 md:flex">
              {latest ? <p className="text-row text-text-muted">{latest}</p> : null}
              {pasteAction}
            </div>
          </header>
        ) : null}
        {unreadable ? (
          <Notice tone="error" action={pasteAction}>
            {t('unreadable')}{' '}
            <TextLink intent="action" onClick={() => void list.refresh()}>
              {t('retry')}
            </TextLink>
          </Notice>
        ) : null}
        {data && !data.configured ? (
          <Notice tone="neutral" action={pasteAction}>
            {t('notConfigured')}
          </Notice>
        ) : null}
        <div className="flex min-h-0 flex-1 gap-4">
          {showList ? (
            <div className="flex w-full flex-col gap-3 md:w-[320px] md:shrink-0">
              {data && data.items.length > 0 ? <DraftRows items={data.items} current={articleId} /> : null}
              {data && data.items.length === 0 && data.configured ? (
                <p className="text-text-muted">{t('nothing')}</p>
              ) : null}
              {!data && !unreadable ? <p className="text-text-muted">{t('loading')}</p> : null}
              {data && data.skipped.length > 0 ? (
                <div className="flex justify-between px-4 text-row text-text-muted">
                  <span>{t('skippedCount', { n: data.skipped.length })}</span>
                  <TextLink intent="plain" to="/m/chronicle/drafts/skipped">
                    {t('view')}
                  </TextLink>
                </div>
              ) : null}
            </div>
          ) : null}
          {showDetail ? (
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden md:rounded-[12px] md:border md:border-border md:bg-surface">
              <DraftDetailPane key={articleId} articleId={articleId!} list={data!} refreshList={refresh} />
            </div>
          ) : null}
        </div>
      </div>
    </PageScaffold>
  );
}

export function DraftsSkippedPage() {
  const t = useDraftCopy();
  const locale = useLocale();
  const label = useDraftLabel();
  const list = useFetchJson<DraftList>(LIST_URL, OPTIONS);
  const restore = async (documentKey: string) => {
    await postAction('restore', { documentKey });
    await list.refresh();
  };
  return (
    <PageScaffold>
      <div className="flex flex-col gap-4 px-4 py-4 md:px-8 md:py-6">
        <BackLink to="/m/chronicle/drafts">{draftsTitle(t, list.data?.book)}</BackLink>
        <div className="flex flex-col gap-1">
          <h1 className="text-h1 text-text">{t('skippedTitle')}</h1>
          <p className="text-row text-text-muted">{t('skippedNote')}</p>
        </div>
        <div className="flex flex-col gap-[2px] rounded-[12px] bg-surface p-1 shadow-[inset_0_0_0_1px_var(--border)] md:w-[560px]">
          {(list.data?.skipped ?? []).map((item) => (
            <div key={item.documentKey} className="flex items-center gap-3 px-3 py-[10px]">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="truncate text-[15px] leading-[22px] text-text">{label(item)}</span>
                <span className="text-row text-text-muted">
                  {t('skippedRow', {
                    chars: item.chars.toLocaleString('en-US'),
                    date: item.skippedAt ? shortDate(item.skippedAt, locale) : '',
                  })}
                </span>
              </div>
              <Button variant="secondary" size="sm" onClick={() => void restore(item.documentKey)}>
                {t('restore')}
              </Button>
            </div>
          ))}
        </div>
      </div>
    </PageScaffold>
  );
}

export function DraftPastePage() {
  const t = useDraftCopy();
  const navigate = useNavigate();
  const list = useFetchJson<DraftList>(LIST_URL, OPTIONS);
  const [mode, setMode] = useState<'new' | 'version'>('new');
  const [documentKey, setDocumentKey] = useState('');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<DraftPreview | null>(null);
  const [tooLong, setTooLong] = useState(false);
  const [picked, setPicked] = useState<Choices>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [stale, setStale] = useState<{ time: string | null } | null>(null);
  const [done, setDone] = useState<DraftVersion[] | null>(null);
  const documents = list.data?.documents ?? [];
  const target = mode === 'version' ? documentKey : '';
  const ready = text.trim().length > 0 && (mode === 'new' || Boolean(documentKey));
  const back = <BackLink to="/m/chronicle/drafts">{draftsTitle(t, list.data?.book)}</BackLink>;

  const loadPreview = async () => {
    setBusy(true);
    setFailed(false);
    setTooLong(false);
    const { status, json } = await postAction('paste-preview', { text, documentKey: target || undefined });
    setBusy(false);
    if (status === 413) {
      setTooLong(true);
      return;
    }
    if (status !== 200) {
      setFailed(true);
      return;
    }
    setTooLong(false);
    setPreview(json.preview as DraftPreview);
    setStale(null);
  };

  if (done) {
    return (
      <PageScaffold>
        <DraftSubmitted
          title={title}
          versions={done}
          remaining={0}
          back={back}
          onNext={() => navigate('/m/chronicle/drafts')}
        />
      </PageScaffold>
    );
  }
  if (preview) {
    const choices = choicesFor(preview.changes, picked);
    return (
      <PageScaffold>
        <DraftReviewBody
          title={title || documents.find((d) => d.documentKey === documentKey)?.title || t('pasteNew')}
          statusLine={t('statusNew', { chars: text.length.toLocaleString('en-US'), time: '' })}
          tone={preview.baseVersion > 0 ? 'warning' : 'info'}
          text={text}
          preview={preview}
          previousAt={null}
          choices={choices}
          onChoose={(key, kind) => setPicked((current) => ({ ...current, [key]: kind }))}
          stale={stale}
          error={failed}
          busy={busy}
          onSkip={null}
          onRefresh={() => void loadPreview()}
          onSubmit={() => {
            setBusy(true);
            void postAction('paste-commit', {
              text,
              title,
              documentKey: target || undefined,
              baseVersion: preview.baseVersion,
              fingerprint: preview.fingerprint,
              classifications: choices,
            }).then(({ status, json }) => {
              setBusy(false);
              if (status === 200) setDone(json.versions as DraftVersion[]);
              else if (status === 409) setStale({ time: null });
              else setFailed(true);
            });
          }}
          back={back}
        />
      </PageScaffold>
    );
  }
  return (
    <PageScaffold>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1 flex-col gap-4 px-4 pt-3 md:w-[720px] md:px-8 md:pt-6">
          {back}
          <h1 className="text-h1 text-text">{t('paste')}</h1>
          <Segment<'new' | 'version'>
            value={mode}
            onChange={setMode}
            options={[
              { value: 'new', label: t('pasteNew') },
              { value: 'version', label: t('pasteVersion'), disabled: documents.length === 0 },
            ]}
            className="flex w-full [&>button]:flex-1"
          />
          {mode === 'version' ? (
            <label className="flex flex-col gap-[6px] text-row text-text-secondary">
              {t('pasteDocument')}
              <select
                value={documentKey}
                onChange={(event) => setDocumentKey(event.target.value)}
                className="h-10 rounded-sm bg-surface px-3 text-body text-text shadow-[inset_0_0_0_1px_var(--border-strong)]"
              >
                <option value="" />
                {documents.map((doc) => (
                  <option key={doc.documentKey} value={doc.documentKey}>
                    {doc.title || doc.documentKey}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label className="flex flex-col gap-[6px] text-row text-text-secondary">
              {t('pasteTitleLabel')}
              <TextField
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={t('pasteTitleHint')}
              />
            </label>
          )}
          <label className="flex min-h-0 flex-1 flex-col gap-[6px] text-row text-text-secondary">
            {t('pasteBodyLabel')}
            <TextArea
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={t('pasteBodyHint')}
              wrapperClassName="flex-1"
              className="h-full text-body"
            />
          </label>
          {failed ? (
            <p role="alert" className="text-row text-danger-text">
              {t('submitFailed')}
            </p>
          ) : null}
          {tooLong ? <Notice tone="warn">{t('tooLong', { limit: '50,000' })}</Notice> : null}
        </div>
        <div className="flex shrink-0 border-t border-border bg-surface px-4 pb-6 pt-3 md:px-8 md:pb-3">
          <Button
            variant="primary"
            className="flex-1 md:flex-none"
            disabled={!ready}
            busy={busy}
            onClick={() => void loadPreview()}
          >
            {t('pasteNext')}
          </Button>
        </div>
      </div>
    </PageScaffold>
  );
}
