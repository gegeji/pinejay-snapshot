import { useRef, useState } from 'react';

import type {
  ChronicleCheckPlanLine,
  ChronicleCheckView,
  ChronicleCheckViewBlock,
  ChronicleCheckViewOption,
} from '../../../../src/shared/contracts/shared/chronicle-wire';
import { message } from '../../../../src/shared/i18n/messages';
import { Button } from '../../components/ui/Button';
import { Notice } from '../../components/ui/Notice';
import { Panel } from '../../components/ui/Panel';
import type { CheckAnswerRecord, CheckIssue } from '../../hooks/useChronicleChecks';
import { useMessage } from '../../i18n';
import type { MessageRenderer } from './auditShared';
import { CheckActionError, postCheckAction } from './checkActions';
import {
  ChangeList,
  ChoiceOption,
  EntityPicker,
  Followup,
  MergeTable,
  PerStatementTable,
  questionText,
  SideFinding,
  type PickedEntity,
  type RowPick,
  type Translate,
} from './CheckViewBlocks';

const OPEN = ['open', 'asked'];
type Block<K extends ChronicleCheckViewBlock['kind']> = Extract<ChronicleCheckViewBlock, { kind: K }>;

export function translator(m: MessageRenderer): Translate {
  return (key, params = {}) => m(message(`chronicleChecks.detail.${key}` as never, params as never));
}

export function activeDraft(answers: CheckAnswerRecord[]): CheckAnswerRecord | null {
  const latest = answers[0];
  return latest && latest.state === 'preview' ? latest : null;
}

export function answerLabel(a: CheckAnswerRecord, t: Translate): string {
  const label = (a.plan as { label?: unknown } | null)?.label;
  if (typeof label === 'string' && label) return label;
  return t(`choice.${a.choice}`);
}

export function refusal(e: unknown, t: Translate): string {
  const text = e instanceof Error ? e.message : '';
  if (text.includes('CHECK_VIEW_STALE')) return t('stale');
  if (text.includes('CHECK_UNDO_CHANGED')) return t('error.undoChanged');
  if (text.includes('CHECK_CONTENT_CHANGED')) return t('error.changed');
  if (text.includes('CHECK_ALREADY_HANDLED')) return t('error.handled');
  if (text.includes('CHECK_ASSISTANT_UNAVAILABLE')) return t('error.assistant');
  if (text.includes('CHECK_MERGE_TYPE')) return t('error.mergeType');
  if (text.includes('CHECK_PROFILE_MERGED')) return t('error.mergeGone');
  if (text.includes('CHECK_MERGE_CHAIN')) return t('error.mergeChain');
  return e instanceof CheckActionError && e.status === 409 ? t('error.changed') : t('error.failed');
}

function blocksOf<K extends ChronicleCheckViewBlock['kind']>(view: ChronicleCheckView, kind: K): Array<Block<K>> {
  return view.blocks.filter((b): b is Block<K> => b.kind === kind);
}

function opened(view: ChronicleCheckView, id: string | null) {
  if (!id) return null;
  return view.blocks.find((b) => 'id' in b && b.id === id && b.kind !== 'choice') ?? null;
}

export function previewLines(draft: CheckAnswerRecord): ChronicleCheckPlanLine[] {
  const plan = (draft.plan ?? {}) as { planLines?: unknown; lines?: unknown };
  if (Array.isArray(plan.planLines)) return plan.planLines as ChronicleCheckPlanLine[];
  const written = (draft.result ?? {}) as { lines?: unknown };
  const source = Array.isArray(plan.lines) ? plan.lines : Array.isArray(written.lines) ? written.lines : [];
  const old = source as Array<{ kind: string; text: string }>;
  return old.map((l, step) => ({
    kind: (['retract', 'add', 'create'].includes(l.kind) ? l.kind : 'add') as ChronicleCheckPlanLine['kind'],
    text: l.text,
    step,
  }));
}

type Pending =
  | { send: 'confirm'; choice: Record<string, unknown> }
  | { send: 'preview'; choice: Record<string, unknown> | null }
  | { send: 'none' };

export function CheckIssueAnswer({ issue, refresh }: { issue: CheckIssue; refresh: () => Promise<void> }) {
  const m = useMessage();
  const t = translator(m);
  const view = issue.view!;
  const source = view.source;
  const choice = blocksOf(view, 'choice')[0] ?? null;
  const question = blocksOf(view, 'question')[0] ?? null;
  const changes = new Map(blocksOf(view, 'change-list').map((c) => [c.option, c.lines]));
  const draft = activeDraft(issue.answers);
  const draftOption = (draft?.input as { option?: unknown } | null)?.option;
  const [selected, setSelected] = useState<string[]>(
    typeof draftOption === 'string' ? [draftOption] : choice?.recommended ? [choice.recommended] : [],
  );
  const [rows, setRows] = useState<Record<string, Record<string, RowPick>>>({});
  const [picked, setPicked] = useState<Record<string, PickedEntity[]>>({});
  const [mergePicks, setMergePicks] = useState<Record<string, number>>({});
  const [text, setText] = useState('');
  const [hidden, setHidden] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const op = useRef<{ signature: string; id: string } | null>(null);
  const revision = issue.answerRevision ?? issue.revision;

  const opIdFor = (signature: string) => {
    if (!op.current || op.current.signature !== signature) op.current = { signature, id: crypto.randomUUID() };
    return op.current.id;
  };
  async function post(path: string, body: Record<string, unknown>) {
    const signature = JSON.stringify([path, body]);
    try {
      return await postCheckAction(`issues/${issue.id}/${path}`, body, opIdFor(signature));
    } finally {
      op.current = null;
    }
  }
  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(refusal(e, t));
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  const chosen = choice?.options.filter((o) => selected.includes(o.id)) ?? [];
  const single: ChronicleCheckViewOption | null = chosen.length === 1 ? chosen[0]! : null;
  const target = single ? opened(view, single.opens) : null;

  function pending(): Pending {
    if (chosen.length === 0) return { send: 'none' };
    if (chosen.length > 1)
      return chosen.every((o) => o.confirmable)
        ? {
            send: 'confirm',
            choice: { kind: 'option', source, option: chosen[0]!.id, also: chosen.slice(1).map((o) => o.id) },
          }
        : { send: 'none' };
    const o = single!;
    if (o.merge) {
      const choiceBody = { kind: 'merge', source, keep: o.merge.keep, picks: mergePicks };
      return Object.keys(mergePicks).length
        ? { send: 'preview', choice: choiceBody }
        : { send: 'confirm', choice: choiceBody };
    }
    if (o.draft) return { send: 'preview', choice: { kind: 'option', source, option: o.id } };
    if (target?.kind === 'per-statement') {
      const p = rows[target.id] ?? {};
      return target.rows.every((r) => p[String(r.statementId)] !== undefined)
        ? { send: 'preview', choice: { kind: 'rows', source, block: target.id, picks: p } }
        : { send: 'preview', choice: null };
    }
    if (target?.kind === 'entity-picker') {
      const p = picked[target.id] ?? [];
      return p.length
        ? {
            send: 'preview',
            choice: {
              kind: 'pick',
              source,
              block: target.id,
              picks: p.map((x) => ('id' in x ? { id: x.id } : { new: x.new })),
            },
          }
        : { send: 'preview', choice: null };
    }
    if (target?.kind === 'followup')
      return {
        send: 'preview',
        choice: text.trim()
          ? { kind: 'rewrite', text: text.trim(), ...(target.copy === 'write' ? {} : { about: target.question }) }
          : null,
      };
    if (o.confirmable && o.steps) return { send: 'confirm', choice: { kind: 'option', source, option: o.id } };
    return { send: 'none' };
  }
  const next = pending();

  const toggle = (o: ChronicleCheckViewOption) => {
    setHidden(draft?.id ?? null);
    setSelected((s) => (choice?.multiple ? (s.includes(o.id) ? s.filter((x) => x !== o.id) : [...s, o.id]) : [o.id]));
  };
  const showDraft = draft !== null && hidden !== draft.id;

  const confirmNow = (body: Record<string, unknown>) =>
    run(async () => {
      const shown = (await post('choose', { revision, choice: body })) as { answerId?: number; state?: string };
      if (shown.state === 'preview' && shown.answerId) await post('apply-draft', { answerId: shown.answerId });
    });
  const preview = (body: Record<string, unknown>) =>
    run(async () => {
      const shown = (await post('choose', { revision, choice: body })) as { state?: string };
      if (shown.state === 'assistant') setText('');
    });

  if (!OPEN.includes(issue.status) || !choice) return null;
  const stale = view.fallback === 'stale';
  return (
    <Panel data-check-answer className="flex flex-col gap-[14px] px-[20px] pb-[18px] pt-[16px]">
      <div className="flex flex-col gap-[4px]">
        <p className="text-row text-text-muted">{t('answerTitle')}</p>
        <p className="text-[15px] font-semibold leading-[22px] text-text [overflow-wrap:anywhere]">
          {question ? questionText(question, t) : issue.question}
        </p>
      </div>
      {stale ? (
        <Notice tone="warn" compact>
          {t('stale')}
        </Notice>
      ) : null}
      <div
        role={choice.multiple ? 'group' : 'radiogroup'}
        aria-label={t('answerTitle')}
        className="flex flex-col gap-[4px]"
      >
        {choice.options.map((o) => {
          const on = selected.includes(o.id);
          const lines = changes.get(o.id);
          const openedBlock = on && chosen.length === 1 ? opened(view, o.opens) : null;
          const draftHere = on && showDraft && chosen.length === 1;
          return (
            <div key={o.id} className="flex flex-col">
              <ChoiceOption
                option={o}
                checked={on}
                multiple={choice.multiple}
                disabled={busy}
                onToggle={() => toggle(o)}
                name={`answer-${issue.id}`}
                t={t}
              >
                {on ? (
                  <>
                    {o.merge ? <MergeTable table={o.merge} picks={mergePicks} setPicks={setMergePicks} t={t} /> : null}
                    {openedBlock?.kind === 'per-statement' && !draftHere ? (
                      <PerStatementTable
                        block={openedBlock}
                        picks={rows[openedBlock.id] ?? {}}
                        setPicks={(p) => setRows({ ...rows, [openedBlock.id]: p })}
                        disabled={busy}
                        t={t}
                        m={m}
                      />
                    ) : null}
                    {openedBlock?.kind === 'entity-picker' && !draftHere ? (
                      <EntityPicker
                        block={openedBlock}
                        picks={picked[openedBlock.id] ?? []}
                        setPicks={(p) => setPicked({ ...picked, [openedBlock.id]: p })}
                        disabled={busy}
                        t={t}
                        m={m}
                      />
                    ) : null}
                    {openedBlock?.kind === 'followup' && !draftHere ? (
                      <Followup
                        block={openedBlock}
                        text={text}
                        setText={setText}
                        disabled={busy}
                        onAnswer={(a) => preview({ kind: 'rewrite', text: a, about: openedBlock.question })}
                        t={t}
                      />
                    ) : null}
                    {draftHere ? (
                      <ChangeList lines={previewLines(draft)} t={t} m={m} />
                    ) : lines && !Object.keys(mergePicks).length ? (
                      <ChangeList lines={lines} t={t} m={m} />
                    ) : null}
                  </>
                ) : null}
              </ChoiceOption>
            </div>
          );
        })}
      </div>
      {error ? (
        <Notice tone="error" compact>
          {error}
        </Notice>
      ) : null}
      <div className="flex flex-col gap-[8px] md:flex-row md:items-center">
        <p className="text-meta text-text-muted max-md:order-last max-md:text-center md:grow">{t('undoHint')}</p>
        {showDraft ? (
          <>
            <Button
              className="max-md:order-2 max-md:h-[44px] max-md:w-full"
              disabled={busy}
              onClick={() => setHidden(draft.id)}
            >
              {t('revise')}
            </Button>
            <Button
              variant="primary"
              className="max-md:order-1 max-md:h-[44px] max-md:w-full"
              disabled={busy}
              onClick={() => run(async () => void (await post('apply-draft', { answerId: draft.id })))}
            >
              {t('applyDraft')}
            </Button>
          </>
        ) : next.send === 'preview' ? (
          <Button
            variant="primary"
            className="max-md:h-[44px] max-md:w-full"
            disabled={busy || next.choice === null}
            onClick={() => next.choice && preview(next.choice)}
          >
            {t('seeChanges')}
          </Button>
        ) : (
          <Button
            variant="primary"
            className="max-md:h-[44px] max-md:w-full"
            disabled={busy || next.send === 'none'}
            onClick={() => next.send === 'confirm' && confirmNow(next.choice)}
          >
            {t('applyDraft')}
          </Button>
        )}
      </div>
    </Panel>
  );
}

export function SideFindings({ issue, refresh }: { issue: CheckIssue; refresh: () => Promise<void> }) {
  const m = useMessage();
  const t = translator(m);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sides = issue.view?.source === 'generated' ? blocksOf(issue.view, 'side-finding') : [];
  if (sides.length === 0) return null;
  return (
    <>
      {sides.map((b, index) => (
        <SideFinding
          key={index}
          block={b}
          busy={busy}
          t={t}
          m={m}
          onSettle={async (action) => {
            setBusy(true);
            setError(null);
            try {
              await postCheckAction(`issues/${issue.id}/side-finding`, { index, action }, crypto.randomUUID());
            } catch (e) {
              setError(refusal(e, t));
            } finally {
              setBusy(false);
              await refresh();
            }
          }}
        />
      ))}
      {error ? (
        <Notice tone="error" compact>
          {error}
        </Notice>
      ) : null}
    </>
  );
}

export function ReopenIssue({ issue, refresh }: { issue: CheckIssue; refresh: () => Promise<void> }) {
  const m = useMessage();
  const t = translator(m);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="flex flex-col items-start gap-[4px] md:items-end">
      <Button
        className="max-md:h-[44px] max-md:w-full"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await postCheckAction(`issues/${issue.id}/reopen`, {}, crypto.randomUUID());
          } catch (e) {
            setError(refusal(e, t));
          } finally {
            setBusy(false);
            await refresh();
          }
        }}
      >
        {busy ? t('reopening') : t('reopen')}
      </Button>
      {error ? <span className="text-meta text-danger-text">{error}</span> : null}
    </span>
  );
}

export function autofixUndone(issue: CheckIssue): boolean {
  const latest = issue.answers[0];
  return !OPEN.includes(issue.status) && latest?.choice === 'autofix' && latest.state === 'undone';
}

export function UndoAnswer({ issue, refresh }: { issue: CheckIssue; refresh: () => Promise<void> }) {
  const m = useMessage();
  const t = translator(m);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="flex flex-col items-start gap-[4px] md:items-end">
      <Button
        variant="danger"
        className="max-md:h-[44px] max-md:w-full"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await postCheckAction(`issues/${issue.id}/undo-answer`, {}, crypto.randomUUID());
          } catch (e) {
            setError(refusal(e, t));
          } finally {
            setBusy(false);
            await refresh();
          }
        }}
      >
        {busy ? t('undoing') : t('undo')}
      </Button>
      {error ? <span className="text-meta text-danger-text">{error}</span> : null}
    </span>
  );
}
