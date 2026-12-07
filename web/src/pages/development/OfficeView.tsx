import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { OfficeDesk, OfficeView as OfficeData, WorkEvent } from '../../../../src/extensions/development/desks';
import type { WorkItemListEntry } from '../../../../src/extensions/development/types';
import { message } from '../../../../src/shared/i18n/messages';
import { useDocumentVisible } from '../../hooks/useDocumentVisible';
import { useLocale, useMessage } from '../../i18n';
import { formatNumber } from '../../../../src/shared/i18n/format';
import { bubbleLines, layoutOffice, OfficeScene, type OfficeAct, type OfficeCounts } from './OfficeScene';
import { DeskListDrawer } from './DeskListDrawer';
import { STAGE_LABELS } from './shared';

const POLL_MS = 10_000;
const LIST_EVERY = 6;
const ACT_MS = 2_800;
const MERGE_MS = 5_200;
const QUEUE_MAX = 4;
const ROWS_SHOWN = 3;
const QUIET_FROM = 23;
const QUIET_TO = 8;

type OfficeResponse = OfficeData & { events: WorkEvent[] };

export function isQuietHour(date: Date): boolean {
  const hour = date.getHours();
  return hour >= QUIET_FROM || hour < QUIET_TO;
}

function usePrefersReducedMotion(): boolean {
  const query = '(prefers-reduced-motion: reduce)';
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const list = window.matchMedia(query);
    const update = () => setReduced(list.matches);
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, []);
  return reduced;
}

export function officeCounts(items: WorkItemListEntry[], now: Date) {
  const counts = {
    triage: 0,
    deferred: 0,
    todo: 0,
    review: 0,
    mergeable: 0,
    followUp: 0,
    doneToday: 0,
    mergedUnverified: 0,
  };
  const today = now.toDateString();
  for (const item of items) {
    if (item.stage === 'triage') counts.triage += 1;
    else if (item.stage === 'deferred') counts.deferred += 1;
    else if (item.stage === 'todo') counts.todo += 1;
    else if (item.stage === 'review') counts.review += 1;
    else if (item.stage === 'mergeable') counts.mergeable += 1;
    else if (item.stage === 'follow-up') {
      counts.followUp += 1;
      if (item.flags?.includes('merged-unverified')) counts.mergedUnverified += 1;
    } else if (item.stage === 'done' && new Date(item.updatedAt).toDateString() === today) counts.doneToday += 1;
  }
  return counts;
}

export function seatOf(desks: OfficeDesk[], seat: string | undefined): number {
  if (!seat) return -1;
  return desks.findIndex(
    (desk) =>
      desk.id === seat ||
      desk.machine === seat ||
      desk.seats?.includes(seat) ||
      desk.members.some((member) => member.id === seat),
  );
}

export function actFor(
  event: WorkEvent,
  desks: OfficeDesk[],
  key: number,
  lastDesk: Map<string, string>,
): OfficeAct | null {
  const located = (...seats: Array<string | undefined>) =>
    seats.map((seat) => seatOf(desks, seat)).find((slot) => slot >= 0) ?? -1;
  if (event.kind === 'status' && event.from === null) return { kind: 'arrive', key };
  if (event.kind === 'started') {
    const slot = located(event.desk, event.machine);
    return slot < 0 ? null : { kind: 'start', key, slot };
  }
  if (event.kind === 'sent-back') {
    const slot = located(event.itemId ? lastDesk.get(event.itemId) : undefined, event.desk, event.machine);
    return { kind: 'sent-back', key, slot: slot < 0 ? null : slot };
  }
  if (event.kind === 'integrated') return { kind: 'merge', key };
  return null;
}

function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const measure = () => setWidth(node.clientWidth);
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  return [ref, width] as const;
}

function minutesSince(iso: string, now: number): number {
  return Math.max(1, Math.round((now - Date.parse(iso)) / 60_000));
}

export function OfficeView({
  items,
  refreshItems,
  deskListOpen = false,
  onCloseDeskList = () => {},
}: {
  items: WorkItemListEntry[];
  deskListOpen?: boolean;
  onCloseDeskList?: () => void;
  refreshItems: () => void;
}) {
  const m = useMessage();
  const locale = useLocale();
  const visible = useDocumentVisible();
  const [frame, frameWidth] = useWidth();
  const reduced = usePrefersReducedMotion();
  const [office, setOffice] = useState<OfficeData | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const [queue, setQueue] = useState<WorkEvent[]>([]);
  const [act, setAct] = useState<OfficeAct | null>(null);
  const [reload, setReload] = useState(0);
  const [returns, setReturns] = useState<number[]>([]);
  const cursor = useRef<number | null>(null);
  const lastDesk = useRef(new Map<string, string>());
  const actKey = useRef(0);
  const previousStates = useRef(new Map<string, OfficeDesk['state']>());
  const refreshRef = useRef(refreshItems);
  refreshRef.current = refreshItems;

  useEffect(() => {
    if (!visible) return undefined;
    let stopped = false;
    const controller = new AbortController();
    let polls = 0;
    async function poll() {
      const after = cursor.current;
      polls += 1;
      try {
        const response = await fetch(
          `/api/runtime-board/development/office${after === null ? '' : `?after=${after}`}`,
          { signal: controller.signal, credentials: 'same-origin' },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = (await response.json()) as OfficeResponse;
        if (stopped) return;
        setFailed(false);
        setNow(new Date());
        setOffice(body);
        if (after !== null && body.events.length) setQueue((current) => [...current, ...body.events].slice(-QUEUE_MAX));
        for (const event of body.events)
          if (event.kind === 'started' && event.itemId && (event.desk ?? event.machine))
            lastDesk.current.set(event.itemId, (event.desk ?? event.machine)!);
        cursor.current = body.events.at(-1)?.seq ?? Math.max(after ?? 0, body.lastEvent);
        if (after !== null && (body.events.length || polls % LIST_EVERY === 0)) refreshRef.current();
      } catch (error) {
        if (!stopped && !(error instanceof DOMException && error.name === 'AbortError')) setFailed(true);
      }
    }
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => {
      stopped = true;
      controller.abort();
      clearInterval(timer);
    };
  }, [visible, reload]);

  const desks = useMemo(() => (office?.desks ?? []).filter((desk) => !desk.hidden), [office]);
  const hostId = (desks.find((desk) => office?.host && desk.machine === office.host) ?? desks[0])?.id;

  useEffect(() => {
    const before = previousStates.current;
    const returned = desks.findIndex((desk) => before.get(desk.id) === 'away' && desk.state !== 'away');
    previousStates.current = new Map(desks.map((desk) => [desk.id, desk.state]));
    if (returned >= 0 && !reduced) setReturns((current) => [...current, returned].slice(-QUEUE_MAX));
  }, [desks, reduced]);

  useEffect(() => {
    if (reduced) {
      setQueue((current) => (current.length ? [] : current));
      setReturns((current) => (current.length ? [] : current));
      setAct(null);
      return undefined;
    }
    if (act) {
      const timer = setTimeout(() => setAct(null), act.kind === 'merge' ? MERGE_MS : ACT_MS);
      return () => clearTimeout(timer);
    }
    if (!queue.length) {
      if (!returns.length) return undefined;
      const [slot, ...later] = returns;
      setReturns(later);
      actKey.current += 1;
      setAct({ kind: 'return', key: actKey.current, slot });
      return undefined;
    }
    const [next, ...rest] = queue;
    setQueue(rest);
    actKey.current += 1;
    setAct(actFor(next, desks, actKey.current, lastDesk.current));
    return undefined;
  }, [act, queue, returns, desks, reduced]);

  const counts = useMemo(() => officeCounts(items, now), [items, now]);
  const sceneCounts: OfficeCounts = counts;
  const quiet = isQuietHour(now);
  const labels = {
    triage: m(STAGE_LABELS.triage),
    todo: m(STAGE_LABELS.todo),
    review: m(STAGE_LABELS.review),
    mergeable: m(STAGE_LABELS.mergeable),
    followUp: m(STAGE_LABELS['follow-up']),
    state: (desk: OfficeDesk) =>
      desk.state === 'working'
        ? m(message('development.office.state.working', { count: desk.work.length }))
        : m(
            message(
              desk.state === 'present' ? 'development.office.state.present' : 'development.office.state.away',
              {},
            ),
          ),
    rows: (desk: OfficeDesk) => ({
      rows: desk.work.slice(0, ROWS_SHOWN).map((work) => ({
        role: m(
          message(
            work.role === 'verification'
              ? 'development.office.role.verification'
              : 'development.office.role.implementation',
            {},
          ),
        ),
        title: work.title,
        time: m(message('development.office.minutes', { minutes: minutesSince(work.startedAt, now.getTime()) })),
      })),
      more:
        desk.work.length > ROWS_SHOWN
          ? m(message('development.office.more', { count: desk.work.length - ROWS_SHOWN }))
          : null,
    }),
  };
  const title = m(message('development.office.aria', {}));
  const layout = useMemo(
    () =>
      layoutOffice(
        frameWidth || 1312,
        desks.map((desk) => ({ lines: bubbleLines(desk.work.length), host: desk.id === hostId })),
      ),
    [frameWidth, desks, hostId],
  );
  const stageRow: Array<[string, number]> = [
    [m(STAGE_LABELS.triage), counts.triage],
    [m(STAGE_LABELS.deferred), counts.deferred],
    [m(STAGE_LABELS.todo), counts.todo],
    [m(STAGE_LABELS.review), counts.review],
    [m(STAGE_LABELS.mergeable), counts.mergeable],
    [m(STAGE_LABELS['follow-up']), counts.followUp],
    [m(message('development.office.doneToday', {})), counts.doneToday],
  ];
  return (
    <section className="flex flex-col gap-[16px]" data-office>
      <DeskListDrawer
        open={deskListOpen}
        onClose={onCloseDeskList}
        desks={office?.desks ?? []}
        onChanged={() => setReload((count) => count + 1)}
      />
      <div
        ref={frame}
        className="overflow-hidden rounded-lg border border-border bg-[var(--office-bg)]"
        data-office-frame
        data-office-reduced={reduced || undefined}
      >
        <OfficeScene
          layout={layout}
          title={title}
          desks={desks}
          counts={sceneCounts}
          labels={labels}
          quiet={quiet}
          act={reduced ? null : act}
        />
      </div>
      {failed && !office ? (
        <p className="text-meta text-text-muted">{m(message('development.office.unavailable', {}))}</p>
      ) : null}
      <dl className="flex flex-wrap gap-x-[28px] gap-y-[8px]" data-office-counts>
        {stageRow.map(([label, value]) => (
          <div key={label} className="flex items-baseline gap-[6px]">
            <dt className="text-row text-text-muted">{label}</dt>
            <dd className="text-[15px] font-semibold leading-[22px] tabular-nums text-text">
              {formatNumber(value, locale)}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
