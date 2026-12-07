import { useState, type ReactNode } from 'react';
import { Plus } from 'lucide-react';

import type {
  ChronicleCheckMergeTable,
  ChronicleCheckPlanLine,
  ChronicleCheckViewBlock,
  ChronicleCheckViewEntity,
  ChronicleCheckViewEntityType,
  ChronicleCheckViewOption,
} from '../../../../src/shared/contracts/shared/chronicle-wire';
import { Button } from '../../components/ui/Button';
import { SelectMenu } from '../../components/ui/Menu';
import { SearchField, TextArea, TextField } from '../../components/ui/TextField';
import { TextLink, textLinkClass } from '../../components/ui/TextLink';
import { isQueryTable, useChronicleQuery } from '../../hooks/useChronicleQuery';
import { cn } from '../../lib/cn';
import { entityTypeLabel, type MessageRenderer } from './auditShared';

export type Translate = (key: string, params?: Record<string, string>) => string;
type Block<K extends ChronicleCheckViewBlock['kind']> = Extract<ChronicleCheckViewBlock, { kind: K }>;

export type RowPick = number | string;
export type PickedEntity = { id: number; name: string; type: string } | { new: { name: string; type: string } };

export const SELECTED = 'bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)]';
const BOX = 'rounded-sm border border-border bg-surface dark:border-transparent dark:bg-transparent';

export function optionLabel(o: ChronicleCheckViewOption, t: Translate): string {
  return o.copy ? t(`option.${o.copy}.label`, o.params ?? {}) : o.label;
}

export function optionConsequence(o: ChronicleCheckViewOption, t: Translate): string {
  return o.copy ? t(`option.${o.copy}.consequence`, o.params ?? {}) : o.consequence;
}

export function questionText(q: Block<'question'>, t: Translate): string {
  if (q.copy === 'statement' || q.copy === 'merge') return t(`question.${q.copy}`);
  if (q.copy === 'group') return t('question.group', { name: q.objectTitle });
  return q.text;
}

function Mark({ checked, multiple }: { checked: boolean; multiple: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'mt-[2px] flex size-[16px] shrink-0 items-center justify-center bg-surface',
        multiple ? 'rounded-[4px]' : 'rounded-full',
        checked
          ? multiple
            ? 'bg-accent-text text-on-accent'
            : 'shadow-[inset_0_0_0_5px_var(--accent)]'
          : 'shadow-[inset_0_0_0_1.5px_var(--border-strong)]',
      )}
    >
      {checked && multiple ? (
        <svg width="10" height="10" viewBox="0 0 24 24" aria-hidden>
          <path
            d="M5 12l5 5 9-10"
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : null}
    </span>
  );
}

export function ChoiceOption({
  option,
  checked,
  multiple,
  disabled,
  onToggle,
  name,
  t,
  children,
}: {
  option: ChronicleCheckViewOption;
  checked: boolean;
  multiple: boolean;
  disabled: boolean;
  onToggle: () => void;
  name: string;
  t: Translate;
  children?: ReactNode;
}) {
  const fragment = option.basis?.evidence[0]?.fragmentId ?? null;
  const broken = option.error && option.error !== 'CHECK_OPTION_NEEDS_INPUT' && !option.opens && !option.draft;
  return (
    <div data-option={option.id} className={cn('flex flex-col rounded-sm px-[12px] py-[10px]', checked && SELECTED)}>
      <label className="flex min-w-0 grow cursor-pointer gap-[12px]">
        <input
          type={multiple ? 'checkbox' : 'radio'}
          name={name}
          checked={checked}
          disabled={disabled || Boolean(broken)}
          onChange={onToggle}
          className="peer sr-only"
        />
        <span className="rounded-full peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent">
          <Mark checked={checked} multiple={multiple} />
        </span>
        <span className="flex min-w-0 grow flex-col gap-[2px]">
          <span className="text-[14px] font-semibold leading-[20px] text-text [overflow-wrap:anywhere]">
            {optionLabel(option, t)}
          </span>
          <span className="text-meta text-text-muted [overflow-wrap:anywhere]">{optionConsequence(option, t)}</span>
          {option.basis ? (
            <span className="pt-[4px] text-meta text-text-secondary [overflow-wrap:anywhere]">
              {t('basis', { text: option.basis.text })}
              {fragment !== null ? (
                <TextLink intent="go" to={`/m/chronicle/fragment/${fragment}`} className="ml-[4px] text-meta">
                  {t('seeQuote')}
                </TextLink>
              ) : null}
            </span>
          ) : null}
          {broken ? (
            <span className="text-meta text-danger-text [overflow-wrap:anywhere]">
              {t('notBuilt', { error: option.error ?? '' })}
            </span>
          ) : null}
        </span>
      </label>
      {children ? <div className="flex flex-col gap-[8px] pt-[10px] md:pl-[28px]">{children}</div> : null}
    </div>
  );
}

export const LINE_TONE: Partial<Record<ChronicleCheckPlanLine['kind'], string>> = {
  retract: 'text-danger-text',
  leave: 'text-danger-text',
  add: 'text-positive',
  join: 'text-positive',
  alias: 'text-positive',
  rewrite: 'text-accent-text',
  occurrence: 'text-accent-text',
  merge: 'text-accent-text',
  rank: 'text-accent-text',
};

export function lineText(l: ChronicleCheckPlanLine, t: Translate, m: MessageRenderer): string {
  switch (l.kind) {
    case 'create':
      return t('line.createText', { type: entityTypeLabel(l.to ?? '', m), name: l.text });
    case 'close':
      return t(l.text === 'ask_later' ? 'line.askLater' : 'line.unknown');
    case 'rank':
      return t('line.to', { from: l.text, to: t(`rank.${l.to ?? 'normal'}`) });
    case 'occurrence':
      return l.to ? t('line.to', { from: l.text, to: l.to }) : t('line.off', { text: l.text });
    case 'join':
      return l.text;
    default:
      return l.to ? t('line.to', { from: l.text, to: l.to }) : l.text;
  }
}

export function ChangeList({
  lines,
  title,
  t,
  m,
}: {
  lines: ChronicleCheckPlanLine[];
  title?: string;
  t: Translate;
  m: MessageRenderer;
}) {
  return (
    <div data-change-list className={cn('flex flex-col gap-[8px] px-[14px] py-[12px]', BOX)}>
      <p className="text-meta text-text-muted">{title ?? t('previewTitle')}</p>
      {lines.map((l, i) => (
        <p key={i} className="flex gap-[10px]">
          <span className={cn('w-[40px] shrink-0 text-meta leading-[20px]', LINE_TONE[l.kind] ?? 'text-text-muted')}>
            {t(`line.${l.kind}`)}
          </span>
          <span
            className={cn(
              'min-w-0 text-row leading-[20px] [overflow-wrap:anywhere]',
              l.kind === 'retract' || l.kind === 'leave' ? 'text-text-secondary' : 'text-text',
            )}
          >
            {lineText(l, t, m)}
          </span>
        </p>
      ))}
    </div>
  );
}

function useEntitySearch(q: string, types: readonly string[]) {
  const query = useChronicleQuery(
    q.trim() ? `/api/chronicle/entities?${new URLSearchParams({ q: q.trim(), type: 'any', limit: '20' })}` : null,
    { identityBound: true },
  );
  const rows = isQueryTable(query.payload) ? query.payload.rows : [];
  return rows
    .map((r) => ({ id: Number(r.id), name: String(r.display_name ?? ''), type: String(r.type ?? '') }))
    .filter((r) => r.id > 0 && types.includes(r.type));
}

export function EntitySearch({
  types,
  exclude,
  onPick,
  placeholder,
  autoFocus,
  m,
}: {
  types: readonly string[];
  exclude: number[];
  onPick: (e: { id: number; name: string; type: string }) => void;
  placeholder: string;
  autoFocus?: boolean;
  m: MessageRenderer;
}) {
  const [q, setQ] = useState('');
  const found = useEntitySearch(q, types).filter((r) => !exclude.includes(r.id));
  return (
    <div className="relative w-full md:w-[280px]">
      <SearchField
        value={q}
        autoFocus={autoFocus}
        onChange={(e) => setQ(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
      />
      {q.trim() && found.length > 0 ? (
        <div className="absolute left-0 right-0 top-[36px] z-10 flex max-h-[240px] flex-col overflow-y-auto rounded-lg border border-border-strong bg-surface p-[4px] shadow-lg">
          {found.map((r) => (
            <button
              key={r.id}
              type="button"
              className="flex items-baseline gap-[8px] rounded-sm px-[8px] py-[6px] text-left text-row text-text hover:bg-hover"
              onClick={() => {
                onPick(r);
                setQ('');
              }}
            >
              <span>{r.name}</span>
              <span className="text-meta text-text-muted">{entityTypeLabel(r.type, m)}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function CreateEntity({
  type,
  onCreate,
  t,
  m,
}: {
  type: ChronicleCheckViewEntityType;
  onCreate: (name: string) => void;
  t: Translate;
  m: MessageRenderer;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const label = t('picker.create', { type: entityTypeLabel(type, m) });
  if (!open)
    return (
      <button type="button" className={textLinkClass('action', 'text-row')} onClick={() => setOpen(true)}>
        {label}
      </button>
    );
  return (
    <span className="flex items-center gap-[8px]">
      <TextField
        autoFocus
        value={name}
        maxLength={200}
        onChange={(e) => setName(e.target.value)}
        placeholder={t('picker.name')}
        aria-label={label}
        wrapperClassName="w-[180px]"
      />
      <Button
        size="sm"
        disabled={!name.trim()}
        onClick={() => {
          onCreate(name.trim());
          setName('');
          setOpen(false);
        }}
      >
        <Plus size={14} aria-hidden />
        {t('picker.add')}
      </Button>
    </span>
  );
}

const pickKey = (p: PickedEntity) => ('id' in p ? `e${p.id}` : `n${p.new.type}:${p.new.name}`);

export function EntityPicker({
  block,
  picks,
  setPicks,
  disabled,
  t,
  m,
}: {
  block: Block<'entity-picker'>;
  picks: PickedEntity[];
  setPicks: (p: PickedEntity[]) => void;
  disabled: boolean;
  t: Translate;
  m: MessageRenderer;
}) {
  const toggle = (p: PickedEntity) => {
    const on = picks.some((x) => pickKey(x) === pickKey(p));
    setPicks(on ? picks.filter((x) => pickKey(x) !== pickKey(p)) : block.multiple ? [...picks, p] : [p]);
  };
  const extra = picks.filter((p) => !('id' in p) || !block.recommended.some((r) => r.entity.id === p.id));
  const row = (key: string, p: PickedEntity, name: string, type: string, reason: string | null) => {
    const on = picks.some((x) => pickKey(x) === key);
    return (
      <label key={key} className={cn('flex cursor-pointer gap-[12px] rounded-sm px-[12px] py-[10px]', on && SELECTED)}>
        <input
          type={block.multiple ? 'checkbox' : 'radio'}
          checked={on}
          disabled={disabled}
          onChange={() => toggle(p)}
          className="peer sr-only"
        />
        <span className="rounded-full peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent">
          <Mark checked={on} multiple={block.multiple} />
        </span>
        <span className="flex min-w-0 grow flex-col gap-[2px]">
          <span className="flex items-baseline gap-[8px]">
            <span className="text-[14px] font-semibold leading-[20px] text-text">{name}</span>
            <span className="text-meta text-text-muted">{entityTypeLabel(type, m)}</span>
          </span>
          {reason ? <span className="text-meta text-text-secondary">{t('basis', { text: reason })}</span> : null}
        </span>
      </label>
    );
  };
  return (
    <div data-block="entity-picker" className="flex flex-col gap-[4px]">
      {block.recommended.map((r) =>
        row(
          `e${r.entity.id}`,
          { id: r.entity.id, name: r.entity.name, type: r.entity.type },
          r.entity.name,
          r.entity.type,
          r.reason,
        ),
      )}
      {extra.map((p) =>
        'id' in p
          ? row(pickKey(p), p, p.name, p.type, null)
          : row(pickKey(p), p, p.new.name, p.new.type, t('picker.new')),
      )}
      <div className="flex flex-wrap items-center gap-[8px] pb-[2px] pt-[6px] md:pl-[40px]">
        <EntitySearch
          types={block.types}
          exclude={picks.flatMap((p) => ('id' in p ? [p.id] : []))}
          onPick={(e) => toggle(e)}
          placeholder={t('picker.search')}
          m={m}
        />
        {block.allowCreate && !disabled ? (
          <CreateEntity
            type={block.types.includes('person') ? 'person' : block.types[0]!}
            onCreate={(name) =>
              toggle({ new: { name, type: block.types.includes('person') ? 'person' : block.types[0]! } })
            }
            t={t}
            m={m}
          />
        ) : null}
      </div>
    </div>
  );
}

const SEARCH = '__search';

export function PerStatementTable({
  block,
  picks,
  setPicks,
  disabled,
  t,
  m,
}: {
  block: Block<'per-statement'>;
  picks: Record<string, RowPick>;
  setPicks: (p: Record<string, RowPick>) => void;
  disabled: boolean;
  t: Translate;
  m: MessageRenderer;
}) {
  const [found, setFound] = useState<ChronicleCheckViewEntity[]>([]);
  const [searching, setSearching] = useState<number | null>(null);
  const done = block.rows.filter((r) => picks[String(r.statementId)] !== undefined).length;
  const first = block.rows[0]?.current ?? null;
  const shared = first !== null && block.rows.every((r) => r.current?.id === first.id) ? first : null;
  return (
    <div data-block="per-statement" className={cn('flex flex-col', BOX)}>
      <p className="px-[14px] pb-[4px] pt-[10px] text-meta text-text-muted">
        {t('rows.progress', { n: String(done), total: String(block.rows.length) })}
        {shared ? <span className="ml-[12px]">{t('rows.allCurrent', { name: shared.name })}</span> : null}
      </p>
      {block.rows.map((r) => {
        const key = String(r.statementId);
        const pick = picks[key];
        const options = [
          { value: '', label: t('rows.pick') },
          ...r.candidates.map((c) =>
            'id' in c
              ? { value: String(c.id), label: c.name }
              : { value: c.key, label: t('rows.newOne', { name: c.name }) },
          ),
          ...found
            .filter((f) => !r.candidates.some((c) => 'id' in c && c.id === f.id))
            .map((f) => ({ value: String(f.id), label: f.name })),
          ...(r.allow?.includes('unknown') ? [{ value: 'unknown', label: t('rows.unknown') }] : []),
          ...(r.allow?.includes('retract') ? [{ value: 'retract', label: t('rows.retract') }] : []),
          { value: SEARCH, label: t('rows.search') },
        ];
        return (
          <div
            key={key}
            data-row={r.statementId}
            className="flex flex-col gap-[6px] border-t border-border px-[14px] py-[10px] first-of-type:border-t-0 md:flex-row md:items-center md:gap-[16px]"
          >
            <div className="flex min-w-0 grow flex-col gap-[2px]">
              <span className="text-row text-text [overflow-wrap:anywhere]">{r.content}</span>
              {r.current && !shared ? (
                <span className="text-meta text-text-muted">{t('rows.current', { name: r.current.name })}</span>
              ) : null}
            </div>
            <div className="flex shrink-0 flex-col gap-[6px] md:w-[220px]">
              <SelectMenu
                label=""
                value={pick === undefined ? '' : String(pick)}
                disabled={disabled}
                options={options}
                onChange={(v) => {
                  if (v === SEARCH) return setSearching(r.statementId);
                  const next = { ...picks };
                  if (v === '') delete next[key];
                  else next[key] = /^\d+$/.test(v) ? Number(v) : v;
                  setPicks(next);
                }}
              />
              {searching === r.statementId ? (
                <EntitySearch
                  types={['person', 'group']}
                  exclude={[]}
                  autoFocus
                  placeholder={t('rows.searchPlaceholder')}
                  m={m}
                  onPick={(e) => {
                    setFound((f) => (f.some((x) => x.id === e.id) ? f : [...f, e as ChronicleCheckViewEntity]));
                    setPicks({ ...picks, [key]: e.id });
                    setSearching(null);
                  }}
                />
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function MergeTable({
  table,
  picks,
  setPicks,
  t,
}: {
  table: ChronicleCheckMergeTable;
  picks: Record<string, number>;
  setPicks: (p: Record<string, number>) => void;
  t: Translate;
}) {
  const [a, b] = table.entities;
  if (!a || !b) return null;
  const rows = [
    {
      attribute: 'name',
      label: t('mergeTable.name'),
      values: [[a.name], [b.name]] as [string[], string[]],
      conflict: a.name !== b.name,
    },
    ...table.facts,
  ];
  const cell = (values: string[]) => (values.length ? values.join('、') : t('mergeTable.none'));
  return (
    <div className="flex flex-col gap-[8px]">
      <div className={cn('overflow-x-auto', BOX)}>
        <table className="w-full min-w-[520px] border-collapse text-row">
          <thead>
            <tr className="text-left text-meta text-text-muted">
              <th className="px-[12px] py-[9px] font-normal">{t('mergeTable.field')}</th>
              {[a, b].map((e) => (
                <th key={e.id} className="px-[12px] py-[9px] font-normal">
                  {e.name}
                  <span className="ml-[8px]">{t('mergeTable.statements', { n: String(e.statements) })}</span>
                </th>
              ))}
              <th className="px-[12px] py-[9px] font-normal">{t('mergeTable.after')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((f) => {
              const pick = picks[f.attribute] ?? table.keep;
              const merged = f.conflict ? null : cell([...new Set([...f.values[0], ...f.values[1]])]);
              return (
                <tr key={f.attribute} className="border-t border-border">
                  <td className="px-[12px] py-[9px] text-text-muted">{f.label}</td>
                  {[0, 1].map((i) => (
                    <td key={i} className={cn('px-[12px] py-[9px]', f.conflict ? 'text-warning' : 'text-text')}>
                      {cell(f.values[i as 0 | 1])}
                    </td>
                  ))}
                  <td className="px-[12px] py-[6px] text-text">
                    {merged ?? (
                      <SelectMenu
                        label=""
                        value={String(pick)}
                        options={table.entities.map((e, i) => ({
                          value: String(e.id),
                          label: cell(f.values[i as 0 | 1]),
                        }))}
                        onChange={(v) => setPicks({ ...picks, [f.attribute]: Number(v) })}
                      />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-meta text-text-muted">{t('mergeTable.note')}</p>
    </div>
  );
}

export function Followup({
  block,
  text,
  setText,
  onAnswer,
  disabled,
  t,
}: {
  block: Block<'followup'>;
  text: string;
  setText: (v: string) => void;
  onAnswer: (answer: string) => void;
  disabled: boolean;
  t: Translate;
}) {
  if (block.copy === 'write')
    return (
      <TextArea
        value={text}
        onChange={(e) => setText(e.target.value)}
        maxLength={2000}
        rows={3}
        disabled={disabled}
        placeholder={t('placeholder')}
        aria-label={t('placeholder')}
      />
    );
  return (
    <div data-block="followup" className={cn('flex flex-col gap-[10px] px-[14px] py-[12px]', BOX)}>
      <div className="flex flex-col gap-[2px]">
        <p className="text-row font-semibold text-text [overflow-wrap:anywhere]">{block.question}</p>
        {block.why ? <p className="text-meta text-text-secondary [overflow-wrap:anywhere]">{block.why}</p> : null}
      </div>
      {block.answers.length > 0 ? (
        <div className="flex flex-wrap gap-[8px]">
          {block.answers.map((a) => (
            <Button key={a} size="sm" disabled={disabled} onClick={() => onAnswer(a)}>
              {a}
            </Button>
          ))}
        </div>
      ) : null}
      <TextArea
        value={text}
        onChange={(e) => setText(e.target.value)}
        maxLength={2000}
        rows={2}
        disabled={disabled}
        placeholder={t('followup.placeholder')}
        aria-label={t('followup.placeholder')}
      />
    </div>
  );
}

export function Quote({ block, t }: { block: Block<'quote'>; t: Translate }) {
  const parts: Array<{ text: string; mark: boolean }> = [];
  let rest = block.excerpt;
  while (rest) {
    let at = -1;
    let hit = '';
    for (const h of block.highlights) {
      const i = rest.indexOf(h);
      if (i >= 0 && (at < 0 || i < at)) {
        at = i;
        hit = h;
      }
    }
    if (at < 0) {
      parts.push({ text: rest, mark: false });
      break;
    }
    if (at > 0) parts.push({ text: rest.slice(0, at), mark: false });
    parts.push({ text: hit, mark: true });
    rest = rest.slice(at + hit.length);
  }
  return (
    <div
      data-block="quote"
      className="flex flex-col gap-[4px] rounded-md border border-border bg-surface px-[14px] py-[12px]"
    >
      <p className="text-row leading-[22px] text-text-secondary [overflow-wrap:anywhere]">
        {t('quoteOpen')}
        {parts.map((p, i) =>
          p.mark ? (
            <span key={i} className="font-semibold text-accent-text underline decoration-1 underline-offset-2">
              {p.text}
            </span>
          ) : (
            <span key={i}>{p.text}</span>
          ),
        )}
        {t('quoteClose')}
      </p>
      <p className="flex items-baseline gap-[6px] text-meta text-text-muted">
        <TextLink intent="go" to={`/m/chronicle/fragment/${block.fragmentId}`} className="text-meta">
          {t('open')}
        </TextLink>
      </p>
    </div>
  );
}

export function SideFinding({
  block,
  busy,
  onSettle,
  t,
  m,
}: {
  block: Block<'side-finding'>;
  busy: boolean;
  onSettle: (action: 'open' | 'ignore') => void;
  t: Translate;
  m: MessageRenderer;
}) {
  return (
    <section
      data-block="side-finding"
      className="flex flex-col gap-[12px] rounded-md border border-border bg-surface px-[20px] py-[16px]"
    >
      <div className="flex flex-col gap-[4px]">
        <p className="text-row text-text-muted">{t('side.title')}</p>
        <h2 className="text-[15px] font-semibold leading-[22px] text-text">{block.title}</h2>
        <p className="text-row text-text-secondary [overflow-wrap:anywhere]">{block.detail}</p>
      </div>
      {block.entities.length > 0 ? (
        <div className="flex flex-col rounded-sm border border-border">
          {block.entities.map((e) => (
            <div
              key={e.id}
              className="flex flex-col gap-[2px] border-t border-border px-[12px] py-[9px] first:border-t-0 md:flex-row md:gap-[16px]"
            >
              <TextLink
                intent="plain"
                to={`/m/chronicle/entity/${e.id}`}
                className="text-row text-text md:w-[200px] md:shrink-0"
              >
                {e.name}
              </TextLink>
              <span className="text-row text-text-muted md:w-[80px] md:shrink-0">{entityTypeLabel(e.type, m)}</span>
              {e.statements !== undefined ? (
                <span className="text-row text-text-secondary">
                  {t('side.statements', { n: String(e.statements) })}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      {block.settled ? (
        <p className="flex flex-wrap items-baseline gap-x-[10px] text-row text-text-secondary">
          {t(block.settled.action === 'open' ? 'side.opened' : 'side.ignored')}
          {block.settled.requestId ? (
            <TextLink intent="go" to={`/m/chronicle/clarifications/${block.settled.requestId}`}>
              {t('open')}
            </TextLink>
          ) : null}
        </p>
      ) : (
        <div className="flex flex-wrap gap-[8px]">
          <Button disabled={busy} onClick={() => onSettle('open')} className="max-md:h-[44px]">
            {t('side.open')}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => onSettle('ignore')} className="max-md:h-[44px]">
            {t('side.ignore')}
          </Button>
        </div>
      )}
    </section>
  );
}
