import { InlineAction } from '../../components/ui/InlineAction';
import { ChevronsUpDown } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';

import { PageBody, PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { Panel, PanelSection } from '../../components/ui/Panel';
import { StatusDot } from '../../components/ui/StatusDot';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { useFetchJson } from '../../hooks/useFetchJson';
import { useMessage } from '../../i18n';
import { apiFetch } from '../../lib/apiFetch';
import { ApiError, apiErrorFromBody, nmemFailure, readApiBody } from '../../lib/apiError';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { cn } from '../../lib/cn';
import { parseRuntimeTimestamp } from '../../lib/format';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import type { PolicyView } from './types';
import { buttonClass } from '../../components/ui/Button';
import { Button } from '../../components/ui/Button';

type ScopeType = 'default' | 'logical_channel' | 'messaging_group';
type Setting = PolicyView['settings'][number];
type Binding = PolicyView['bindings'][number];
type Capability = 'observe' | 'contribute' | 'curate' | 'admin';
type Translate = ReturnType<typeof useMessage>;
type Field = 'capability_mode' | 'working_memory_mode' | 'export_mode' | 'space';
type ModeField = 'capability_mode' | 'working_memory_mode' | 'export_mode';
type SpaceChoice = 'inherit' | 'named';

const CAPABILITY_RANK: Record<Capability, number> = { observe: 0, contribute: 1, curate: 2, admin: 3 };
const CAPABILITY_OPTIONS = ['inherit', 'observe', 'contribute', 'curate', 'admin'] as const;
const MODE_OPTIONS = ['inherit', 'enabled', 'disabled'] as const;
const SPACE_CHOICES: readonly SpaceChoice[] = ['inherit', 'named'];
const POLICY_LANES = [
  {
    field: 'capability_mode',
    draftKey: 'capabilityMode',
    label: 'memorySettings.column.capability',
    options: CAPABILITY_OPTIONS,
  },
  {
    field: 'working_memory_mode',
    draftKey: 'workingMemoryMode',
    label: 'memorySettings.column.workingMemory',
    options: MODE_OPTIONS,
  },
  { field: 'export_mode', draftKey: 'exportMode', label: 'memorySettings.column.export', options: MODE_OPTIONS },
] as const;
const UPDATE_PATH = '/api/nmem/policy/scopes/update';
const UNSET_PATH = '/api/nmem/policy/scopes/unset';
const NEW_EDITOR_KEY = 'new';
const CHANNEL_NAMES: Record<string, string> = {
  telegram: 'Telegram',
  discord: 'Discord',
  wechat: 'WeChat',
  slack: 'Slack',
  whatsapp: 'WhatsApp',
  web: 'Web',
  cli: 'CLI',
  imessage: 'iMessage',
  matrix: 'Matrix',
  teams: 'Teams',
  gchat: 'Google Chat',
  github: 'GitHub',
  linear: 'Linear',
  webex: 'Webex',
  resend: 'Resend',
  emacs: 'Emacs',
};
const PROVIDER_NAMES: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  gemini: 'Gemini',
  ollama: 'Ollama',
};

const SCOPE_GRID = 'grid grid-cols-[minmax(160px,1fr)_150px_150px_150px_170px_110px_150px] gap-[16px] px-[16px]';
const EFFECTIVE_GRID = 'grid grid-cols-[minmax(160px,1fr)_150px_150px_150px_170px_276px] gap-[16px] px-[16px]';
const ROW_ACTION = 'text-link hover:text-link hover:underline hover:decoration-1 hover:underline-offset-[3px]';
const HEAD = 'text-[12px] leading-[16px] text-text-muted';
const BAND =
  'flex items-center gap-[8px] rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[12px] py-[8px]';
const PLAIN_BUTTON = buttonClass({ variant: 'secondary' });
const SAVE_BUTTON = buttonClass({ variant: 'primary' });
const FIELD_BOX =
  'rounded-sm border border-border-strong py-[5px] text-[13px] leading-[18px] text-text outline-none focus:border-accent';

interface ScopeRow {
  key: string;
  scopeType: ScopeType;
  scopeId: string;
  name: string;
  detail: string | null;
  setting: Setting | undefined;
}

interface Draft {
  key: string;
  scopeType: ScopeType;
  scopeId: string;
  capabilityMode: string;
  workingMemoryMode: string;
  exportMode: string;
  spaceChoice: SpaceChoice;
  space: string;
}

interface PendingConfirm {
  key: string;
  path: string;
  payload: Record<string, unknown>;
  scopeName: string | null;
  facts:
    | { kind: 'update'; draft: Draft; original: Setting | undefined }
    | { kind: 'unset'; from: string | null; to: Capability; fromDefault: boolean; widens: boolean };
}

interface CellView {
  value: string;
  mono: boolean;
  own: boolean;
  source: string;
  sourceAccent: boolean;
}

function isCapability(value: unknown): value is Capability {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CAPABILITY_RANK, value);
}

function capabilityLabel(m: Translate, value: string): string {
  return isCapability(value) ? m(message(`memorySettings.capability.${value}`, {})) : value;
}

function modeLabel(m: Translate, value: string): string {
  return value === 'enabled' || value === 'disabled' ? m(message(`memorySettings.mode.${value}`, {})) : value;
}

function explicitValue(setting: Setting | undefined, field: Field): string | null {
  if (!setting) return null;
  if (field === 'space') return setting.space?.trim() || null;
  const value = setting[field];
  return value && value !== 'inherit' ? value : null;
}

function fieldLabel(m: Translate, field: Field, value: string): string {
  if (field === 'space') return value;
  return field === 'capability_mode' ? capabilityLabel(m, value) : modeLabel(m, value);
}

function choiceLabel(m: Translate, field: ModeField, value: string): string {
  return value === 'inherit' ? m(message('memorySettings.option.inherit', {})) : fieldLabel(m, field, value);
}

function scopeCell(m: Translate, row: ScopeRow, field: Field, defaultSetting: Setting | undefined): CellView {
  const own = explicitValue(row.setting, field);
  const isDefault = row.scopeType === 'default';
  if (own) {
    return {
      value: fieldLabel(m, field, own),
      mono: field === 'space',
      own: true,
      source: m(message('memorySettings.source.row', {})),
      sourceAccent: !isDefault,
    };
  }
  const inherited = isDefault ? null : explicitValue(defaultSetting, field);
  const source = isDefault
    ? m(message(field === 'space' ? 'memorySettings.source.defaultSpace' : 'memorySettings.source.builtIn', {}))
    : m(message('memorySettings.source.inheritDefault', {}));
  return {
    value: inherited
      ? fieldLabel(m, field, inherited)
      : m(message(field === 'space' ? 'memorySettings.defaultSpaceName' : 'memorySettings.unspecified', {})),
    mono: field === 'space' && inherited !== null,
    own: false,
    source,
    sourceAccent: false,
  };
}

function inheritedLine(m: Translate, scopeType: ScopeType, field: Field, defaultSetting: Setting | undefined): string {
  if (scopeType === 'default') {
    return m(message(field === 'space' ? 'memorySettings.source.defaultSpace' : 'memorySettings.source.builtIn', {}));
  }
  const inherited = explicitValue(defaultSetting, field);
  return m(
    message('memorySettings.editor.inheritedFrom', {
      parent: m(message('memorySettings.band.default', {})),
      value: inherited
        ? fieldLabel(m, field, inherited)
        : m(message(field === 'space' ? 'memorySettings.defaultSpaceName' : 'memorySettings.unspecified', {})),
    }),
  );
}

function effectiveSource(m: Translate, source: string | undefined): string {
  if (!source) return '';
  if (source === 'built_in') return m(message('memorySettings.source.builtIn', {}));
  if (source === 'system:chronicle' || source === 'system:tool-access') return m(message('memorySettings.source.system', {}));
  if (source.startsWith('logical_channel:')) return m(message('memorySettings.source.fromLogicalChannel', {}));
  if (source.startsWith('messaging_group:')) return m(message('memorySettings.source.fromMessagingGroup', {}));
  if (source.startsWith('default:')) return m(message('memorySettings.source.fromDefault', {}));
  return source;
}

function fallbackCapability(
  row: ScopeRow,
  defaultSetting: Setting | undefined,
): { to: Capability; fromDefault: boolean } {
  const inherited = explicitValue(defaultSetting, 'capability_mode');
  if (isCapability(inherited)) return { to: inherited, fromDefault: true };
  const reviewChannel = row.scopeType === 'logical_channel' && row.scopeId === 'talk_review';
  return { to: reviewChannel ? 'curate' : 'contribute', fromDefault: false };
}

function draftFor(row: ScopeRow): Draft {
  const setting = row.setting;
  return {
    key: row.key,
    scopeType: row.scopeType,
    scopeId: row.scopeId,
    capabilityMode: setting?.capability_mode ?? 'inherit',
    workingMemoryMode: setting?.working_memory_mode ?? 'inherit',
    exportMode: setting?.export_mode ?? 'inherit',
    spaceChoice: setting?.space ? 'named' : 'inherit',
    space: setting?.space ?? '',
  };
}

function newDraft(): Draft {
  return {
    key: NEW_EDITOR_KEY,
    scopeType: 'logical_channel',
    scopeId: '',
    capabilityMode: 'inherit',
    workingMemoryMode: 'inherit',
    exportMode: 'inherit',
    spaceChoice: 'inherit',
    space: '',
  };
}

function draftSpace(draft: Draft): string | null {
  return draft.spaceChoice === 'named' ? draft.space.trim() : null;
}

function storedSpace(setting: Setting | undefined): string | null {
  return setting?.space?.trim() || null;
}

function updatePayload(draft: Draft, original: Setting | undefined): Record<string, unknown> {
  const body: Record<string, unknown> = {
    opId: crypto.randomUUID(),
    scopeType: draft.scopeType,
    scopeId: draft.scopeType === 'default' ? '' : draft.scopeId,
    capabilityMode: draft.capabilityMode,
    workingMemoryMode: draft.workingMemoryMode,
    exportMode: draft.exportMode,
  };
  const space = draftSpace(draft);
  if (space !== storedSpace(original)) body.space = space;
  return body;
}

function draftChanges(m: Translate, draft: Draft, original: Setting | undefined): string[] {
  const change = (label: MessageRef, from: string, to: string) =>
    m(message('memorySettings.confirmUpdate.change', { field: m(label), from, to }));
  const inherit = m(message('memorySettings.option.inherit', {}));
  const changes = POLICY_LANES.flatMap((lane) => {
    const before = original?.[lane.field] ?? 'inherit';
    const after = draft[lane.draftKey];
    return before === after
      ? []
      : [change(message(lane.label, {}), choiceLabel(m, lane.field, before), choiceLabel(m, lane.field, after))];
  });
  const beforeSpace = storedSpace(original);
  const afterSpace = draftSpace(draft);
  if (beforeSpace !== afterSpace) {
    changes.push(change(message('memorySettings.column.space', {}), beforeSpace ?? inherit, afterSpace ?? inherit));
  }
  return changes;
}

function draftIsValid(draft: Draft): boolean {
  if (draft.scopeType !== 'default' && !draft.scopeId) return false;
  return draft.spaceChoice !== 'named' || draft.space.trim().length > 0;
}

const shortDate = (value: string | null | undefined): string => {
  const parsed = value ? parseRuntimeTimestamp(value) : null;
  if (!parsed) return '—';
  const date = new Date(parsed);
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

function Cell({ view }: { view: CellView }) {
  return (
    <div className="flex min-w-0 flex-col gap-[2px]">
      <span className={cn('break-words', 'text-[13px] leading-[18px]', view.own ? 'text-text' : 'text-text-secondary')}>
        {view.value}
      </span>
      <span className="text-[12px] leading-[16px] text-text-muted">{view.source}</span>
    </div>
  );
}

function SquareSelect({
  label,
  value,
  onChange,
  disabled,
  className,
  fitContent = false,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  className?: string;
  fitContent?: boolean;
  children: ReactNode;
}) {
  return (
    <span className={cn('relative flex min-w-0', className)}>
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        className={cn(
          FIELD_BOX,
          'min-w-0 appearance-none truncate bg-surface pl-[10px] pr-[24px] disabled:opacity-50',
          fitContent ? 'w-auto min-w-[120px]' : 'w-full',
        )}
      >
        {children}
      </select>
      <ChevronsUpDown
        size={10}
        aria-hidden
        className="pointer-events-none absolute right-[10px] top-1/2 -translate-y-1/2 text-text-muted"
      />
    </span>
  );
}

function ConfirmRow({
  pending,
  busy,
  onCancel,
  onConfirm,
}: {
  pending: PendingConfirm;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const m = useMessage();
  const scope = pending.scopeName ?? m(message('memorySettings.allSessions', {}));
  const facts = pending.facts;
  const from =
    facts.kind === 'unset'
      ? facts.from
        ? capabilityLabel(m, facts.from)
        : m(message('memorySettings.unspecified', {}))
      : '';
  const changes = facts.kind === 'update' ? draftChanges(m, facts.draft, facts.original) : [];
  const title =
    facts.kind === 'update'
      ? message('memorySettings.confirmUpdate.title', { scope })
      : message(facts.widens ? 'memorySettings.confirmUnset.titleWiden' : 'memorySettings.confirmUnset.titleChange', {
          scope,
        });
  const body =
    facts.kind === 'update'
      ? changes.length
        ? message('memorySettings.confirmUpdate.body', {
            changes: changes.join(m(message('memorySettings.confirmUpdate.separator', {}))),
          })
        : message('memorySettings.confirmUpdate.fallback', {})
      : message('memorySettings.confirmUnset.body', {
          from,
          to: capabilityLabel(m, facts.to),
          target: m(message(facts.fromDefault ? 'memorySettings.band.default' : 'memorySettings.source.builtIn', {})),
          effect: m(message(`memorySettings.effect.${facts.to}`, {})),
        });
  return (
    <div className="flex flex-wrap items-start justify-between gap-[24px] border-t border-border bg-item-current px-[16px] py-[14px]">
      <div className="flex max-w-[900px] flex-col gap-[6px]">
        <p className="text-[13px] font-semibold leading-[16px] text-text">{m(title)}</p>
        <p className="text-[13px] leading-[18px] text-text">{m(body)}</p>
        {facts.kind === 'unset' ? (
          <p className="text-[12px] leading-[16px] text-text-muted">
            {m(message('memorySettings.confirmUnset.undo', { from }))}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 gap-[10px]">
        <button type="button" disabled={busy} onClick={onCancel} className={PLAIN_BUTTON}>
          {m(message('memorySettings.cancel', {}))}
        </button>
        <button type="button" disabled={busy} onClick={onConfirm} className={SAVE_BUTTON}>
          {m(
            message(
              facts.kind === 'update' ? 'memorySettings.confirmUpdate.confirm' : 'memorySettings.confirmUnset.confirm',
              {},
            ),
          )}
        </button>
      </div>
    </div>
  );
}

export default function MemorySettingsPage() {
  const policy = useFetchJson<PolicyView>('/api/nmem/policy');
  const m = useMessage();
  const narrow = useNarrowScreen();
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'neutral' | 'error'; text: MessageRef } | null>(null);

  const data = policy.data;
  const { defaultRow, channelRows, groupRows } = useMemo(() => {
    const settings = data?.settings ?? [];
    const bindings = data?.bindings ?? [];
    const channelNames = new Map((data?.logicalChannels ?? []).map((channel) => [channel.id, channel.name]));
    const groups = new Map((data?.messagingGroups ?? []).map((group) => [group.id, group]));
    const byName = (a: ScopeRow, b: ScopeRow) => a.name.localeCompare(b.name);
    const rowsFor = (scopeType: 'logical_channel' | 'messaging_group'): ScopeRow[] =>
      settings
        .filter((setting) => setting.scope_type === scopeType)
        .map((setting) => {
          const inUse = bindings.filter((binding) =>
            scopeType === 'logical_channel'
              ? binding.logicalChannelId === setting.scope_id
              : binding.messagingGroupId === setting.scope_id,
          ).length;
          const group = scopeType === 'messaging_group' ? groups.get(setting.scope_id) : undefined;
          const channel = group ? (CHANNEL_NAMES[group.channelType] ?? group.channelType) : '';
          const detail =
            scopeType === 'logical_channel'
              ? inUse
                ? m(message('memorySettings.sessionsInUse', { n: inUse }))
                : null
              : inUse
                ? m(message('memorySettings.channelSessionsInUse', { channel, n: inUse }))
                : channel || null;
          return {
            key: `${scopeType}:${setting.scope_id}`,
            scopeType,
            scopeId: setting.scope_id,
            name:
              (scopeType === 'logical_channel' ? channelNames.get(setting.scope_id) : group?.name) ?? setting.scope_id,
            detail,
            setting,
          };
        })
        .sort(byName);
    return {
      defaultRow: {
        key: 'default:',
        scopeType: 'default' as const,
        scopeId: '',
        name: m(message('memorySettings.allSessions', {})),
        detail: bindings.length
          ? m(
              message('memorySettings.allSessionsDetail', {
                sessions: m(message('memorySettings.sessionsInUse', { n: bindings.length })),
              }),
            )
          : m(message('memorySettings.allSessions', {})),
        setting: settings.find((setting) => setting.scope_type === 'default'),
      },
      channelRows: rowsFor('logical_channel'),
      groupRows: rowsFor('messaging_group'),
    };
  }, [data, m]);
  const defaultSetting = defaultRow.setting;

  async function write(
    path: string,
    body: Record<string, unknown>,
    onRequiresConfirm: (payload: Record<string, unknown>) => void,
  ) {
    setBusy(true);
    setNotice(null);
    try {
      const response = await apiFetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = (await readApiBody(response)) as { error?: string; requiresConfirm?: boolean; opId?: string } | null;
      if (response.status === 409 && json?.requiresConfirm) {
        onRequiresConfirm({ ...body, opId: json.opId ?? body.opId, confirm: true });
        return;
      }
      if (!response.ok) throw apiErrorFromBody(response, json);
      if (!json) throw new ApiError(response.status, productFailure('nmem_invalid_json', {}));
      setPending(null);
      setDraft(null);
      setNotice({ tone: 'neutral', text: message('memorySettings.saved', {}) });
      await policy.refresh();
    } catch (error) {
      setNotice({
        tone: 'error',
        text: nmemFailure(error, productFailure('nmem_policy_save_failed', {})).message,
      });
    } finally {
      setBusy(false);
    }
  }

  function restoreInheritance(row: ScopeRow) {
    setPending(null);
    setDraft(null);
    const body = { opId: crypto.randomUUID(), scopeType: row.scopeType, scopeId: row.scopeId };
    void write(UNSET_PATH, body, (payload) => {
      const from = explicitValue(row.setting, 'capability_mode');
      const { to, fromDefault } = fallbackCapability(row, defaultSetting);
      const widens = isCapability(from) && CAPABILITY_RANK[to] > CAPABILITY_RANK[from];
      setPending({
        key: row.key,
        path: UNSET_PATH,
        payload,
        scopeName: row.scopeType === 'default' ? null : row.name,
        facts: { kind: 'unset', from, to, fromDefault, widens },
      });
    });
  }

  function openEditor(next: Draft) {
    setPending(null);
    setNotice(null);
    setDraft(next);
  }

  function closeEditor() {
    setPending(null);
    setDraft(null);
  }

  function save(current: Draft, scopeName: string, original: Setting | undefined) {
    setPending(null);
    void write(UPDATE_PATH, updatePayload(current, original), (payload) => {
      setPending({
        key: current.key,
        path: UPDATE_PATH,
        payload,
        scopeName: current.scopeType === 'default' ? null : scopeName,
        facts: { kind: 'update', draft: { ...current }, original: original ? { ...original } : undefined },
      });
    });
  }

  function unsetScopes(scopeType: ScopeType): Array<{ id: string; name: string }> {
    const taken = new Set(
      (data?.settings ?? []).filter((setting) => setting.scope_type === scopeType).map((setting) => setting.scope_id),
    );
    const source =
      scopeType === 'logical_channel'
        ? (data?.logicalChannels ?? [])
        : scopeType === 'messaging_group'
          ? (data?.messagingGroups ?? [])
          : [];
    return source
      .filter((scope) => !taken.has(scope.id))
      .map((scope) => ({ id: scope.id, name: scope.name || scope.id }));
  }

  function draftSource(current: Draft, field: ModeField, value: string, original: Setting | undefined, isNew: boolean) {
    if (value === 'inherit') {
      return { text: inheritedLine(m, current.scopeType, field, defaultSetting), accent: false };
    }
    const before = original?.[field] ?? 'inherit';
    return {
      text:
        isNew || before === value
          ? m(message('memorySettings.source.row', {}))
          : m(message('memorySettings.editor.changedFrom', { from: choiceLabel(m, field, before) })),
      accent: true,
    };
  }

  function renderEditor(current: Draft, row: ScopeRow | null) {
    const isNew = row === null;
    const scopeOptions = isNew ? unsetScopes(current.scopeType) : [];
    const scopeName = isNew
      ? (scopeOptions.find((scope) => scope.id === current.scopeId)?.name ?? current.scopeId)
      : row.name;
    const update = (patch: Partial<Draft>) => setDraft({ ...current, ...patch });
    const bandLabel =
      current.scopeType === 'logical_channel'
        ? 'memorySettings.band.logicalChannel'
        : current.scopeType === 'messaging_group'
          ? 'memorySettings.band.messagingGroup'
          : 'memorySettings.band.default';
    const laneTop = isNew ? 'pt-[22px]' : '';
    const policyLane = (lane: (typeof POLICY_LANES)[number]) => {
      const value = current[lane.draftKey];
      const source = draftSource(current, lane.field, value, row?.setting, isNew);
      return (
        <div key={lane.field} className={cn('flex min-w-0 flex-col gap-[4px]', laneTop)}>
          <SquareSelect
            label={m(message(lane.label, {}))}
            value={value}
            disabled={busy}
            onChange={(next) => setDraft({ ...current, [lane.draftKey]: next })}
          >
            {lane.options.map((option) => (
              <option key={option} value={option}>
                {choiceLabel(m, lane.field, option)}
              </option>
            ))}
          </SquareSelect>
          <span className={cn('text-[12px] leading-[16px]', source.accent ? 'text-accent-text' : 'text-text-muted')}>
            {source.text}
          </span>
        </div>
      );
    };
    return (
      <div
        className={cn(
          SCOPE_GRID,
          'items-start bg-item-current py-[12px]',
          isNew ? 'border-b border-border' : 'border-t border-border',
        )}
      >
        {isNew ? (
          <div className="flex min-w-0 flex-col gap-[6px]">
            <span className="text-[13px] font-semibold leading-[16px] text-text">
              {m(message('memorySettings.editor.addTitle', {}))}
            </span>
            <div className="flex gap-[8px]">
              <SquareSelect
                label={m(message('memorySettings.editor.scopeType', {}))}
                value={current.scopeType}
                disabled={busy}
                fitContent
                className="shrink-0"
                onChange={(next) => update({ scopeType: next as ScopeType, scopeId: '' })}
              >
                <option value="logical_channel">{m(message('memorySettings.band.logicalChannel', {}))}</option>
                <option value="messaging_group">{m(message('memorySettings.band.messagingGroup', {}))}</option>
              </SquareSelect>
              <SquareSelect
                label={m(message('memorySettings.editor.scopeObject', {}))}
                value={current.scopeId}
                disabled={busy}
                className="max-w-[220px] flex-1"
                onChange={(next) => update({ scopeId: next })}
              >
                <option value="">{m(message('memorySettings.editor.chooseScope', {}))}</option>
                {scopeOptions.map((scope) => (
                  <option key={scope.id} value={scope.id}>
                    {scope.name}
                  </option>
                ))}
              </SquareSelect>
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-[2px] pt-[6px]">
            <span className="truncate text-[13px] font-semibold leading-[16px] text-text">
              {m(message('memorySettings.editor.editTitle', { scope: row.name }))}
            </span>
            <span className="flex gap-x-4 truncate text-[12px] leading-[16px] text-text-muted">
              <span>{m(message(bandLabel, {}))}</span>
              {row.detail ? <span className="truncate">{row.detail}</span> : null}
            </span>
          </div>
        )}
        {POLICY_LANES.map(policyLane)}
        <div className={cn('flex min-w-0 flex-col gap-[4px]', laneTop)}>
          <SquareSelect
            label={m(message('memorySettings.column.space', {}))}
            value={current.spaceChoice}
            disabled={busy}
            onChange={(next) => update({ spaceChoice: next as SpaceChoice })}
          >
            {SPACE_CHOICES.map((choice) => (
              <option key={choice} value={choice}>
                {m(message(`memorySettings.spaceChoice.${choice}`, {}))}
              </option>
            ))}
          </SquareSelect>
          {current.spaceChoice === 'named' ? (
            <input
              aria-label={m(message('memorySettings.editor.spaceName', {}))}
              value={current.space}
              disabled={busy}
              onChange={(event) => update({ space: event.target.value })}
              className={cn(FIELD_BOX, 'min-w-0 bg-inset px-[10px] font-mono text-[12px]/[16px]')}
            />
          ) : (
            <span className="text-[12px] leading-[16px] text-text-muted">
              {inheritedLine(m, current.scopeType, 'space', defaultSetting)}
            </span>
          )}
        </div>
        <span />
        <div className={cn('flex gap-[8px]', laneTop)}>
          <button type="button" disabled={busy} onClick={closeEditor} className={PLAIN_BUTTON}>
            {m(message('memorySettings.cancel', {}))}
          </button>
          <button
            type="button"
            disabled={busy || !draftIsValid(current)}
            onClick={() => save(current, scopeName, row?.setting)}
            className={SAVE_BUTTON}
          >
            {m(message('memorySettings.save', {}))}
          </button>
        </div>
      </div>
    );
  }

  function renderPendingFor(key: string) {
    return pending?.key === key ? (
      <ConfirmRow
        pending={pending}
        busy={busy}
        onCancel={() => setPending(null)}
        onConfirm={() => void write(pending.path, pending.payload, () => undefined)}
      />
    ) : null;
  }

  function renderScopeRow(row: ScopeRow, topBorder = false) {
    const updatedAt = row.setting?.updated_at ? parseRuntimeTimestamp(row.setting.updated_at) : null;
    const editing = draft?.key === row.key;
    const confirmingUnset = pending?.key === row.key && pending.path === UNSET_PATH;
    return (
      <div key={row.key}>
        <div
          className={cn(
            SCOPE_GRID,
            'items-center py-[12px]',
            topBorder && 'border-t border-border',
            (editing || confirmingUnset) && 'bg-item-current',
          )}
        >
          <div className="flex min-w-0 flex-col gap-[2px]">
            <span className="truncate text-[13px] leading-[18px] text-text">
              {row.scopeType === 'default' ? m(message('memorySettings.band.default', {})) : row.name}
            </span>
            {row.detail ? (
              <span className="truncate text-[12px] leading-[16px] text-text-muted">{row.detail}</span>
            ) : null}
          </div>
          <Cell view={scopeCell(m, row, 'capability_mode', defaultSetting)} />
          <Cell view={scopeCell(m, row, 'working_memory_mode', defaultSetting)} />
          <Cell view={scopeCell(m, row, 'export_mode', defaultSetting)} />
          <Cell view={scopeCell(m, row, 'space', defaultSetting)} />
          {updatedAt ? (
            <span className="text-right text-[13px] leading-[18px] tabular-nums text-text-secondary">
              {shortDate(row.setting?.updated_at)}
            </span>
          ) : (
            <span className="text-right text-[12px] leading-[16px] text-text-muted">
              {m(message('memorySettings.noValue', {}))}
            </span>
          )}
          <div className="flex justify-end gap-[16px]">
            <InlineAction
              className={ROW_ACTION}
              disabled={busy}
              aria-expanded={editing}
              aria-current={editing ? 'true' : undefined}
              onClick={() => openEditor(draftFor(row))}
            >
              {m(message('memorySettings.edit', {}))}
            </InlineAction>
            {row.scopeType !== 'default' ? (
              <InlineAction
                className={ROW_ACTION}
                disabled={busy}
                aria-current={confirmingUnset ? 'true' : undefined}
                onClick={() => restoreInheritance(row)}
              >
                {m(message('memorySettings.restoreInherit', {}))}
              </InlineAction>
            ) : null}
          </div>
        </div>
        {editing && draft ? renderEditor(draft, row) : null}
        {renderPendingFor(row.key)}
      </div>
    );
  }

  function renderBinding(binding: Binding) {
    const effective = binding.effective;
    const space = typeof effective.space === 'string' && effective.space ? effective.space : null;
    const container = binding.containerStatus;
    const containerDot = (
      <StatusDot tone={container === 'running' ? 'positive' : 'idle'} className="text-meta">
        {container === 'running' || container === 'idle' || container === 'stopped'
          ? m(message(`memorySettings.container.${container}`, {}))
          : container}
      </StatusDot>
    );
    const tools = [...binding.tools.mcp, ...binding.tools.builtIn];
    const enforcement = binding.tools.enforcement;
    const mode = (enabled: unknown) => modeLabel(m, enabled === true ? 'enabled' : 'disabled');
    const effectiveCell = (value: string, source: string | undefined, mono = false, own = true): CellView => ({
      value,
      mono,
      own,
      source: effectiveSource(m, source),
      sourceAccent: false,
    });
    return (
      <div
        key={binding.sessionId}
        className={cn(EFFECTIVE_GRID, 'items-start border-t border-border py-[12px] first:border-t-0')}
      >
        <div className="flex min-w-0 flex-col gap-[2px]">
          <span className="truncate text-[13px] leading-[18px] text-text">{binding.agentName}</span>
          {containerDot}
        </div>
        <Cell
          view={effectiveCell(capabilityLabel(m, String(effective.capability ?? '')), binding.sources.capability)}
        />
        <Cell view={effectiveCell(mode(effective.workingMemoryEnabled), binding.sources.workingMemory)} />
        <Cell view={effectiveCell(mode(effective.exportEnabled), binding.sources.export)} />
        <Cell
          view={effectiveCell(
            space ?? m(message('memorySettings.defaultSpaceName', {})),
            binding.sources.space,
            space !== null,
            space !== null,
          )}
        />
        <div className="flex min-w-0 flex-col gap-[4px]">
          <span className="break-words font-mono text-[12px] leading-[16px] text-text-secondary">
            {tools.length ? tools.join(', ') : m(message('memorySettings.toolsUnattached', {}))}
          </span>
          {enforcement === 'hard_allowlist' || enforcement === 'provider_advisory' ? (
            <span className="text-[12px] leading-[16px] text-text-muted">
              {m(
                message(
                  enforcement === 'hard_allowlist'
                    ? 'memorySettings.enforcement.hardAllowlist'
                    : 'memorySettings.enforcement.providerAdvisory',
                  {},
                ),
              )}
            </span>
          ) : null}
          {binding.tools.runningTurnMayBeStale ? (
            <span className="text-[12px] leading-[16px] text-accent-text">
              {m(message('memorySettings.staleTools', {}))}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  const bands: Array<{ label: MessageRef; rows: ScopeRow[] }> = [
    { label: message('memorySettings.band.logicalChannel', {}), rows: channelRows },
    { label: message('memorySettings.band.messagingGroup', {}), rows: groupRows },
  ];
  const addingNew = draft?.key === NEW_EDITOR_KEY;

  function scrollable(node: ReactNode) {
    return (
      <div className="overflow-x-auto">
        <div className="min-w-[1180px]">{node}</div>
      </div>
    );
  }

  function renderScopeCard(row: ScopeRow) {
    const editing = draft?.key === row.key;
    const confirmingUnset = pending?.key === row.key && pending.path === UNSET_PATH;
    const cardName = row.scopeType === 'default' ? m(message('memorySettings.band.default', {})) : row.name;
    const cardDetail =
      row.scopeType === 'default'
        ? m(message('memorySettings.sessionsInUse', { n: data?.bindings.length ?? 0 }))
        : row.detail;
    const capability = scopeCell(m, row, 'capability_mode', defaultSetting);
    const workingMemory = scopeCell(m, row, 'working_memory_mode', defaultSetting);
    const exportCell = scopeCell(m, row, 'export_mode', defaultSetting);
    const note = (view: CellView) =>
      view.own ? m(message('memorySettings.narrow.sourceNote', { source: view.source })) : '';
    const spaceName =
      explicitValue(row.setting, 'space') ??
      (row.scopeType === 'default' ? null : explicitValue(defaultSetting, 'space'));
    return (
      <div key={row.key} className={cn('flex flex-col', (editing || confirmingUnset) && 'bg-item-current')}>
        <div className="flex flex-col gap-[2px] px-[16px] py-[12px]">
          <span className="text-row text-text">
            {cardDetail ? m(message('memorySettings.narrow.title', { name: cardName, detail: cardDetail })) : cardName}
          </span>
          <span className="text-row text-text-secondary">
            {m(
              message('memorySettings.narrow.summary', {
                capability: capability.value,
                capabilitySource: note(capability),
                workingMemory: workingMemory.value,
                workingMemorySource: note(workingMemory),
                export: exportCell.value,
                exportSource: note(exportCell),
              }),
            )}
          </span>
          <span className="text-row text-text-secondary">
            {m(
              message('memorySettings.narrow.spaceUpdated', {
                space: spaceName
                  ? m(message('memorySettings.namedSpace', { name: spaceName }))
                  : m(message('memorySettings.defaultSpaceName', {})),
                date: shortDate(row.setting?.updated_at),
              }),
            )}
          </span>
          <div className="flex gap-[16px] pt-[6px]">
            <InlineAction
              className={ROW_ACTION}
              disabled={busy}
              aria-expanded={editing}
              aria-current={editing ? 'true' : undefined}
              onClick={() => openEditor(draftFor(row))}
            >
              {m(message('memorySettings.edit', {}))}
            </InlineAction>
            {row.scopeType !== 'default' ? (
              <InlineAction
                className={ROW_ACTION}
                disabled={busy}
                aria-current={confirmingUnset ? 'true' : undefined}
                onClick={() => restoreInheritance(row)}
              >
                {m(message('memorySettings.restoreInherit', {}))}
              </InlineAction>
            ) : null}
          </div>
        </div>
        {editing && draft ? scrollable(renderEditor(draft, row)) : null}
        {renderPendingFor(row.key)}
      </div>
    );
  }

  function renderBindingCard(binding: Binding) {
    const effective = binding.effective;
    const space = typeof effective.space === 'string' && effective.space ? effective.space : null;
    const container = binding.containerStatus;
    const tools = [...binding.tools.mcp, ...binding.tools.builtIn];
    const enforcement = binding.tools.enforcement;
    const mode = (enabled: unknown) => modeLabel(m, enabled === true ? 'enabled' : 'disabled');
    return (
      <div key={binding.sessionId} className="flex flex-col gap-[2px] px-[16px] py-[12px]">
        <div className="flex items-baseline justify-between gap-[12px]">
          <span className="min-w-0 text-row text-text">{binding.agentName}</span>
          <StatusDot tone={container === 'running' ? 'positive' : 'idle'} className="shrink-0 text-meta">
            {container === 'running' || container === 'idle' || container === 'stopped'
              ? m(message(`memorySettings.container.${container}`, {}))
              : container}
          </StatusDot>
        </div>
        <span className="text-meta text-text-secondary">
          {m(
            message('memorySettings.narrow.effective', {
              capability: capabilityLabel(m, String(effective.capability ?? '')),
              workingMemory: mode(effective.workingMemoryEnabled),
              export: mode(effective.exportEnabled),
              space: space
                ? m(message('memorySettings.namedSpace', { name: space }))
                : m(message('memorySettings.defaultSpaceName', {})),
            }),
          )}
        </span>
        <span className="break-words font-mono text-[12px] leading-[16px] text-text-secondary">
          {tools.length ? tools.join(', ') : m(message('memorySettings.toolsUnattached', {}))}
        </span>
        {enforcement === 'hard_allowlist' || enforcement === 'provider_advisory' ? (
          <span className="text-meta text-text-muted">
            {m(
              message(
                enforcement === 'hard_allowlist'
                  ? 'memorySettings.enforcement.hardAllowlist'
                  : 'memorySettings.enforcement.providerAdvisory',
                {},
              ),
            )}
          </span>
        ) : null}
        {binding.tools.runningTurnMayBeStale ? (
          <span className="text-meta text-accent-text">{m(message('memorySettings.staleTools', {}))}</span>
        ) : null}
      </div>
    );
  }

  const intro = m(message('memorySettings.intro', {}));
  return (
    <PageScaffold className="h-full">
      <PageHeader
        eyebrow={m(message('shell.nav.other', {}))}
        title={m(message('memorySettings.title', {}))}
        note={intro}
        stackActions
        actions={
          data ? (
            <Button
              type="button"
              disabled={busy}
              onClick={() => openEditor(newDraft())}
              className="max-md:w-full max-md:justify-center"
            >
              {m(message('memorySettings.addScope', {}))}
            </Button>
          ) : undefined
        }
      />
      <PageBody className="flex flex-col gap-[16px] [&>*]:shrink-0">
        {policy.error ? (
          <p className="text-row text-danger-text">
            {m(nmemFailure(policy.error, productFailure('nmem_policy_read_failed', {})).message)}
          </p>
        ) : null}
        {notice ? (
          <p
            role="status"
            className={cn('text-row', notice.tone === 'error' ? 'text-danger-text' : 'text-text-secondary')}
          >
            {m(notice.text)}
          </p>
        ) : null}

        {!data ? (
          policy.error ? null : (
            <p className="text-row text-text-muted">{m(message('memorySettings.loading', {}))}</p>
          )
        ) : narrow ? (
          <>
            <PanelSection title={m(message('memorySettings.band.default', {}))} action={undefined}>
              <p className="-mt-[4px] text-meta text-text-muted">{m(message('memorySettings.band.defaultNote', {}))}</p>
              <Panel>{renderScopeCard(defaultRow)}</Panel>
            </PanelSection>
            {addingNew && draft ? (
              <Panel className="bg-item-current">
                {scrollable(renderEditor(draft, null))}
                {renderPendingFor(NEW_EDITOR_KEY)}
              </Panel>
            ) : null}
            {bands.map((band) =>
              band.rows.length ? (
                <PanelSection key={band.label.key} title={m(band.label)} count={band.rows.length}>
                  <Panel className="divide-y divide-border">{band.rows.map(renderScopeCard)}</Panel>
                </PanelSection>
              ) : null,
            )}
            <PanelSection title={m(message('memorySettings.effectiveTitle', {}))} count={data.bindings.length}>
              <Panel className="divide-y divide-border">
                {data.bindings.length ? (
                  data.bindings.map(renderBindingCard)
                ) : (
                  <p className="px-[16px] py-[24px] text-row text-text-muted">
                    {m(message('memorySettings.effectiveEmpty', {}))}
                  </p>
                )}
              </Panel>
            </PanelSection>
          </>
        ) : (
          <>
            <Panel className="overflow-x-auto p-[4px]">
              <div className="min-w-[1180px]">
                <div className={cn(SCOPE_GRID, 'py-[10px]')}>
                  {(['scope', 'capability', 'workingMemory', 'export', 'space', 'updatedAt', 'actions'] as const).map(
                    (key) => (
                      <span key={key} className={cn(HEAD, (key === 'updatedAt' || key === 'actions') && 'text-right')}>
                        {m(message(`memorySettings.column.${key}`, {}))}
                      </span>
                    ),
                  )}
                </div>
                {addingNew && draft ? renderEditor(draft, null) : null}
                {addingNew ? renderPendingFor(NEW_EDITOR_KEY) : null}
                <div className={BAND}>
                  <span className="text-[13px] font-semibold leading-[18px] text-text">
                    {m(message('memorySettings.band.defaultFallback', {}))}
                  </span>
                </div>
                {renderScopeRow(defaultRow)}
                {bands.map((band) =>
                  band.rows.length ? (
                    <div key={band.label.key}>
                      <div className={BAND}>
                        <span className="text-[13px] font-semibold leading-[18px] text-text">{m(band.label)}</span>
                        <span className="text-[12px] leading-[16px] tabular-nums text-text-muted">
                          {band.rows.length}
                        </span>
                      </div>
                      {band.rows.map((row, index) => renderScopeRow(row, index > 0))}
                    </div>
                  ) : null,
                )}
              </div>
            </Panel>

            <PanelSection
              title={m(message('memorySettings.effectiveTitle', {}))}
              count={data.bindings.length}
              className="pt-[12px]"
            >
              <Panel className="overflow-x-auto">
                <div className="min-w-[1180px]">
                  <div className={cn(EFFECTIVE_GRID, 'py-[10px]')}>
                    {(['session', 'capability', 'workingMemory', 'export', 'space', 'tools'] as const).map((key) => (
                      <span key={key} className={HEAD}>
                        {m(message(`memorySettings.column.${key}`, {}))}
                      </span>
                    ))}
                  </div>
                  {data.bindings.length ? (
                    data.bindings.map(renderBinding)
                  ) : (
                    <p className="px-[16px] py-[24px] text-row text-text-muted">
                      {m(message('memorySettings.effectiveEmpty', {}))}
                    </p>
                  )}
                </div>
              </Panel>
            </PanelSection>
          </>
        )}
      </PageBody>
    </PageScaffold>
  );
}
