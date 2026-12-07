import type { RouteOutlet } from '../../../hooks/useGroupConfigs';
import { useState, type KeyboardEvent, type ReactNode } from 'react';
import { AlertCircle, ChevronDown, Trash2, X } from 'lucide-react';

import { SemanticValueView } from '../../../components/runtime-board/SemanticValueView';
import { ConfirmHint } from '../../../components/ui/ConfirmHint';
import { Switch } from '../../../components/ui/Choice';
import { FormField } from '../../../components/ui/FormField';
import { Segment } from '../../../components/ui/Segment';
import { TextField } from '../../../components/ui/TextField';
import { cn } from '../../../lib/cn';
import { useMessage } from '../../../i18n';
import { useSemanticProjection } from '../../../hooks/useSemanticProjection';
import { RUNTIME_CHANNELS, type RuntimeChannel } from '../../../hooks/useGroupConfigs';
import { message, type MessageRef } from '../../../../../src/shared/i18n/messages';
import {
  CLI_SCOPE_OPTIONS,
  EFFORT_OPTIONS,
  REDACTED,
  mcpFieldPath,
  newKey,
  routeFieldPath,
  isApiKeyChannel,
  type ChangeField,
  type ConfigDraft,
  type FieldError,
  type FieldProblem,
  type McpDraft,
  type MountDraft,
  type PairDraft,
  type RouteDraft,
} from './draft';

const VAR_PLACEHOLDER = '${VAR}';

const PROBLEM: Record<FieldProblem, MessageRef> = {
  required: message('groups.configPage.problem.required', {}),
  tooLong: message('groups.configPage.problem.tooLong', {}),
  positiveInteger: message('groups.configPage.problem.positiveInteger', {}),
  nonNegativeInteger: message('groups.configPage.problem.nonNegativeInteger', {}),
  routeId: message('groups.configPage.problem.routeId', {}),
  routeIdRepeated: message('groups.configPage.problem.routeIdRepeated', {}),
  channel: message('groups.configPage.problem.channel', {}),
  outletRequired: message('groups.configPage.problem.outletRequired', {}),
  defaultRoute: message('groups.configPage.problem.defaultRoute', {}),
  mcpNameRepeated: message('groups.configPage.problem.mcpNameRepeated', {}),
  varReference: message('groups.configPage.problem.varReference', { placeholder: VAR_PLACEHOLDER }),
};

const LINK_BUTTON =
  'inline-flex items-center rounded-xs text-row text-link outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';
const ICON_BUTTON =
  'inline-flex size-[28px] shrink-0 items-center justify-center rounded-xs text-text-muted outline-none hover:bg-hover hover:text-text focus-visible:outline-2 focus-visible:outline-accent disabled:text-text-disabled disabled:hover:bg-transparent';
const MONO = 'font-mono text-[12px] leading-[16px]';
const EDGE =
  'shadow-[inset_0_0_0_1px_var(--border-strong)] hover:shadow-[inset_0_0_0_1px_var(--text-disabled)] focus-within:shadow-[inset_0_0_0_2px_var(--accent)]';
const FRAME = 'rounded-sm shadow-[inset_0_0_0_1px_var(--border)]';

export interface EditorProps {
  base: ConfigDraft;
  draft: ConfigDraft;
  onChange: (next: ConfigDraft) => void;
  changed: ReadonlySet<ChangeField>;
  errors: Readonly<Record<string, FieldError>>;
  folder: string;
  outlets: ReadonlyArray<RouteOutlet>;
}

function useErrorText(): (error?: FieldError) => string | null {
  const m = useMessage();
  return (error) => (error ? (error.raw ?? (error.problem ? m(PROBLEM[error.problem]) : null)) : null);
}

function ErrorText({ error }: { error?: FieldError }) {
  const text = useErrorText()(error);
  if (!error || !text) return null;
  return (
    <p role="alert" data-field-error="" className="flex items-start gap-[4px] text-meta text-danger-text">
      <AlertCircle size={12} aria-hidden className="mt-[2px] shrink-0 text-danger" />
      {text}
    </p>
  );
}

function Was({ value }: { value: string | null }) {
  const m = useMessage();
  return (
    <span data-was="" className="text-meta text-accent-text">
      {value === null || value === ''
        ? m(message('groups.configPage.wasEmpty', {}))
        : m(message('groups.configPage.was', { value }))}
    </span>
  );
}

function Section({
  title,
  note,
  sensitive,
  action,
  children,
  data,
  pad = true,
}: {
  title: string;
  note?: string;
  sensitive?: string;
  action?: ReactNode;
  children: ReactNode;
  data?: Record<string, string>;
  pad?: boolean;
}) {
  return (
    <section className="flex flex-col gap-[10px]" {...data}>
      <div className="flex flex-wrap items-center gap-x-[10px] gap-y-[2px]">
        <h2 className="text-[15px] font-semibold leading-[22px] text-text">{title}</h2>
        {note ? <span className="text-meta text-text-muted max-md:order-last max-md:basis-full">{note}</span> : null}
        {sensitive ? <ConfirmHint className="max-md:order-last max-md:basis-full">{sensitive}</ConfirmHint> : null}
        {action ? <div className="ml-auto">{action}</div> : null}
      </div>
      <div className={cn('flex flex-col rounded-md border border-border bg-surface', pad && 'gap-[16px] p-[16px]')}>
        {children}
      </div>
    </section>
  );
}

function Field({
  label,
  path,
  children,
  was,
  error,
  hint,
  labelClassName,
}: {
  label: string;
  path: string;
  children: ReactNode;
  was?: string | null | undefined;
  error?: FieldError;
  hint?: string;
  labelClassName?: string;
}) {
  const errorText = useErrorText()(error);
  return (
    <div data-field={path} id={`field-${path}`}>
      <FormField label={label} error={errorText ?? undefined} labelClassName={labelClassName}>
        <div className="flex flex-wrap items-center gap-x-[10px] gap-y-[6px]">
          {children}
          {hint ? <span className="text-row text-text-secondary max-md:text-meta">{hint}</span> : null}
        </div>
        {was !== undefined ? <Was value={was} /> : null}
      </FormField>
    </div>
  );
}

function Chip({ label, onRemove, removeLabel }: { label: string; onRemove: () => void; removeLabel: string }) {
  return (
    <span
      className={cn(
        'inline-flex h-[24px] items-center gap-[4px] rounded-[6px] bg-nav-current pl-[8px] pr-[6px] text-text',
        MONO,
      )}
    >
      {label}
      <button
        type="button"
        aria-label={removeLabel}
        onClick={onRemove}
        className="rounded-xs text-text-muted outline-none hover:text-text focus-visible:outline-2 focus-visible:outline-accent"
      >
        <X size={12} aria-hidden />
      </button>
    </span>
  );
}

function TagList({
  items,
  onChange,
  inputLabel,
  path,
  variant = 'boxed',
}: {
  items: string[];
  onChange: (next: string[]) => void;
  inputLabel: string;
  path: string;
  variant?: 'boxed' | 'loose' | 'bare';
}) {
  const m = useMessage();
  const [text, setText] = useState('');
  const add = () => {
    const value = text.trim();
    if (value && !items.includes(value)) onChange([...items, value]);
    setText('');
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      add();
    } else if (event.key === 'Backspace' && text === '' && items.length) {
      onChange(items.slice(0, -1));
    }
  };
  const chips = items.map((item) => (
    <Chip
      key={item}
      label={item}
      removeLabel={m(message('groups.configPage.removeItem', { item }))}
      onRemove={() => onChange(items.filter((entry) => entry !== item))}
    />
  ));
  const input = (
    <input
      aria-label={inputLabel}
      value={text}
      placeholder={items.length === 0 ? m(message('groups.configPage.tagInputHint', {})) : undefined}
      onChange={(event) => setText(event.target.value)}
      onKeyDown={onKey}
      onBlur={add}
      className={cn(
        'h-[24px] min-w-[80px] flex-1 bg-transparent text-row text-text outline-none placeholder:text-text-placeholder',
        MONO,
        'placeholder:font-sans placeholder:text-[13px]',
      )}
    />
  );
  if (variant === 'loose') {
    return (
      <div data-tag-list={path} className="flex min-w-0 flex-1 flex-col gap-[10px]">
        {items.length ? <div className="flex flex-wrap gap-[6px]">{chips}</div> : null}
        <TextField
          aria-label={inputLabel}
          value={text}
          placeholder={m(message('groups.configPage.tagInputHint', {}))}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKey}
          onBlur={add}
        />
      </div>
    );
  }
  if (variant === 'bare') {
    return (
      <div data-tag-list={path} className="flex min-w-0 flex-wrap items-center gap-[6px] md:flex-1">
        {chips}
        {input}
      </div>
    );
  }
  return (
    <div
      data-tag-list={path}
      className={cn(
        'flex min-h-[32px] min-w-0 flex-1 flex-wrap items-center gap-[6px] rounded-sm bg-surface px-[8px] py-[3px]',
        EDGE,
      )}
    >
      {chips}
      {input}
    </div>
  );
}

function ComboField({
  list,
  className,
  wrapperClassName,
  invalid,
  onChange,
  ...props
}: {
  list: string;
  className?: string;
  wrapperClassName?: string;
  invalid?: boolean;
  value: string;
  onChange: (value: string) => void;
  'aria-label': string;
}) {
  return (
    <span className={cn('relative block', wrapperClassName)}>
      <TextField
        list={list}
        invalid={invalid}
        onChange={(event) => onChange(event.target.value)}
        wrapperClassName="w-full"
        className={cn(
          'pr-[18px] [&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:inset-y-0 [&::-webkit-calendar-picker-indicator]:right-0 [&::-webkit-calendar-picker-indicator]:w-[32px] [&::-webkit-calendar-picker-indicator]:opacity-0',
          className,
        )}
        {...props}
      />
      <ChevronDown
        size={14}
        aria-hidden
        className="pointer-events-none absolute right-[10px] top-[9px] text-text-muted"
      />
    </span>
  );
}

function SelectBox({
  value,
  onChange,
  options,
  label,
  className,
  invalid,
}: {
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string; placeholder?: boolean }>;
  label: string;
  className?: string;
  invalid?: boolean;
}) {
  const current = options.find((option) => option.value === value);
  return (
    <label
      className={cn(
        'relative flex h-[32px] items-center justify-between gap-[6px] rounded-sm bg-surface px-[10px] text-row text-text',
        invalid ? 'border border-danger' : EDGE,
        className,
      )}
    >
      <span className={cn('truncate', current?.placeholder && 'text-text-muted')}>{current?.label}</span>
      <ChevronDown size={14} aria-hidden className="shrink-0 text-text-muted" />
      <select
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="absolute inset-0 cursor-pointer appearance-none opacity-0"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.placeholder}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

const CHANNEL_RUNTIME_NAMES: Record<string, string> = { codex: 'Codex', claude: 'Claude' };

function channelLabel(channel: RuntimeChannel | '', oauth: string, apiKey: string): string {
  if (!channel) return '';
  const [runtime] = channel.split('-');
  return `${CHANNEL_RUNTIME_NAMES[runtime] ?? runtime} ${isApiKeyChannel(channel) ? apiKey : oauth}`;
}

export function channelDisplayName(channel: RuntimeChannel, m: (reference: MessageRef) => string): string {
  return channelLabel(channel, m(message('groups.configPage.oauth', {})), m(message('groups.configPage.apiKey', {})));
}

function RouteCell({
  label,
  className,
  was,
  children,
}: {
  label: string;
  className?: string;
  was?: string | null;
  children: ReactNode;
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-[4px]', className)}>
      <span className="text-meta text-text-muted md:hidden">{label}</span>
      {children}
      {was !== undefined && was !== null ? <Was value={was} /> : null}
    </div>
  );
}

const ROUTE_COLUMNS = {
  radio: 'w-[36px] shrink-0',
  id: 'w-[96px] shrink-0',
  channel: 'w-[140px] shrink-0',
  outlet: 'w-[112px] shrink-0',
  trash: 'w-[28px] shrink-0',
} as const;

function channelFamily(channel: RuntimeChannel | ''): RouteOutlet['protocolFamily'] {
  return channel.startsWith('claude-') ? 'anthropic' : 'openai';
}

function RoutesSection({ base, draft, onChange, errors, outlets }: EditorProps) {
  const m = useMessage();
  const baseByKey = new Map(base.routes.map((route) => [route.key, route]));
  const update = (key: string, patch: Partial<RouteDraft>) =>
    onChange({ ...draft, routes: draft.routes.map((route) => (route.key === key ? { ...route, ...patch } : route)) });
  const add = () => {
    const route: RouteDraft = {
      key: newKey('route'),
      id: draft.routes.some((r) => r.id === 'primary') ? '' : 'primary',
      channel: 'codex-oauth',
      model: '',
      outlet: '',
    };
    onChange({
      ...draft,
      routes: [...draft.routes, route],
      defaultRouteKey: draft.defaultRouteKey ?? route.key,
    });
  };
  const remove = (key: string) => {
    const routes = draft.routes.filter((route) => route.key !== key);
    onChange({
      ...draft,
      routes,
      defaultRouteKey: draft.defaultRouteKey === key ? (routes[0]?.key ?? null) : draft.defaultRouteKey,
    });
  };
  const oauth = m(message('groups.configPage.oauth', {}));
  const apiKey = m(message('groups.configPage.apiKey', {}));
  const channelOptions = RUNTIME_CHANNELS.map((channel) => ({
    value: channel,
    label: channelLabel(channel, oauth, apiKey),
  }));
  const models = [...new Set(base.routes.map((route) => route.model))];
  const chooseOutlet = m(message('groups.configPage.apiOutlet', {}));
  const outletOptions = (route: RouteDraft) => {
    const ids = outlets.filter((o) => o.protocolFamily === channelFamily(route.channel)).map((o) => o.id);
    if (route.outlet && !ids.includes(route.outlet)) ids.unshift(route.outlet);
    return [{ value: '', label: chooseOutlet, placeholder: true }, ...ids.map((id) => ({ value: id, label: id }))];
  };
  const head = 'text-meta text-text-muted';
  return (
    <Section
      title={m(message('groups.configPage.routes', {}))}
      sensitive={m(message('groups.configPage.sensitiveRoutes', {}))}
      action={
        <button type="button" className={LINK_BUTTON} onClick={add}>
          {m(message('groups.configPage.addRoute', {}))}
        </button>
      }
      data={{ 'data-section': 'routes' }}
      pad={false}
    >
      <datalist id="group-config-models">
        {models.map((model) => (
          <option key={model} value={model} />
        ))}
      </datalist>
      <div className="flex flex-col gap-[12px] px-[16px] pb-[16px] pt-[12px] max-md:gap-[6px] max-md:p-[4px]">
        {draft.routes.length === 0 ? (
          <p className="text-row text-text-muted max-md:p-[12px]">{m(message('groups.configPage.noRoutes', {}))}</p>
        ) : (
          <div className="flex items-center gap-[12px] max-md:hidden">
            <span className={cn(head, ROUTE_COLUMNS.radio)}>{m(message('groups.configPage.routeDefault', {}))}</span>
            <span className={cn(head, ROUTE_COLUMNS.id)}>{m(message('groups.configPage.routeId', {}))}</span>
            <span className={cn(head, ROUTE_COLUMNS.channel)}>{m(message('groups.configPage.channel', {}))}</span>
            <span className={cn(head, 'min-w-0 flex-1')}>{m(message('groups.configPage.model', {}))}</span>
            <span className={cn(head, ROUTE_COLUMNS.outlet)}>{m(message('groups.configPage.outlet', {}))}</span>
            <span className={ROUTE_COLUMNS.trash} />
          </div>
        )}
        {draft.routes.map((route, index) => {
          const was = baseByKey.get(route.key);
          const isDefault = draft.defaultRouteKey === route.key;
          const idError = errors[routeFieldPath(route, 'id')];
          const channelError = errors[routeFieldPath(route, 'channel')];
          const modelError = errors[routeFieldPath(route, 'model')];
          const outletError = errors[routeFieldPath(route, 'outlet')];
          const label = route.id || `#${index + 1}`;
          const noOutlet = m(message('groups.configPage.noOutlet', {}));
          const outletText = (r: RouteDraft) => (isApiKeyChannel(r.channel) ? r.outlet : noOutlet);
          const wasChannel = was && was.channel !== route.channel ? channelLabel(was.channel, oauth, apiKey) : null;
          const wasModel = was && was.model !== route.model ? was.model : null;
          const wasOutlet = was && outletText(was) !== outletText(route) ? outletText(was) : null;
          const lostDefault = !!was && base.defaultRouteKey === route.key && !isDefault;
          return (
            <div
              key={route.key}
              data-route={route.id}
              data-field={routeFieldPath(route, 'id')}
              id={`field-${routeFieldPath(route, 'id')}`}
              className="flex flex-col gap-[6px] max-md:p-[12px]"
            >
              <div className="grid grid-cols-2 gap-x-[8px] gap-y-[12px] md:flex md:items-start md:gap-[12px]">
                <div className="col-span-2 flex items-center gap-[10px] max-md:order-0 md:contents">
                  <div className={cn(ROUTE_COLUMNS.radio, 'flex h-[32px] items-center')}>
                    <input
                      type="radio"
                      name="group-config-default-route"
                      aria-label={m(message('groups.configPage.defaultRouteAria', { route: label }))}
                      checked={isDefault}
                      onChange={() => onChange({ ...draft, defaultRouteKey: route.key })}
                      className="size-[16px] shrink-0 cursor-pointer appearance-none rounded-full bg-surface shadow-[inset_0_0_0_1px_var(--text-disabled)] outline-none checked:shadow-[inset_0_0_0_5px_var(--accent-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                    />
                  </div>
                  <div
                    className={cn('flex min-w-0 flex-col gap-[4px] max-md:flex-1', ROUTE_COLUMNS.id, 'max-md:w-auto')}
                  >
                    <TextField
                      aria-label={m(message('groups.configPage.routeIdAria', { route: label }))}
                      value={route.id}
                      invalid={!!idError}
                      className={MONO}
                      onChange={(event) => update(route.key, { id: event.target.value })}
                    />
                    {!was ? (
                      <span className="text-meta text-accent-text">{m(message('groups.configPage.added', {}))}</span>
                    ) : null}
                    {lostDefault ? (
                      <span data-was="" className="text-meta text-accent-text">
                        {m(message('groups.configPage.wasDefault', {}))}
                      </span>
                    ) : null}
                  </div>
                  {isDefault ? (
                    <span className="text-meta text-text-muted md:hidden">
                      {m(message('groups.configPage.routeIsDefault', {}))}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className={cn(ICON_BUTTON, 'max-md:ml-auto md:order-last', ROUTE_COLUMNS.trash, 'md:mt-[2px]')}
                    aria-label={m(message('groups.configPage.removeRoute', { route: label }))}
                    disabled={isDefault && draft.routes.length > 1}
                    onClick={() => remove(route.key)}
                  >
                    <Trash2 size={15} aria-hidden />
                  </button>
                </div>
                <RouteCell
                  label={m(message('groups.configPage.channel', {}))}
                  className={cn(ROUTE_COLUMNS.channel, 'max-md:order-1 max-md:w-auto')}
                  was={wasChannel}
                >
                  <SelectBox
                    label={m(message('groups.configPage.routeChannelAria', { route: label }))}
                    value={route.channel}
                    onChange={(channel) =>
                      update(route.key, {
                        channel: channel as RuntimeChannel,
                        ...(isApiKeyChannel(channel as RuntimeChannel) ? {} : { outlet: '' }),
                      })
                    }
                    options={channelOptions}
                  />
                </RouteCell>
                <RouteCell
                  label={m(message('groups.configPage.model', {}))}
                  className="col-span-2 flex-1 max-md:order-3 md:col-span-1"
                  was={wasModel}
                >
                  <ComboField
                    aria-label={m(message('groups.configPage.routeModelAria', { route: label }))}
                    list="group-config-models"
                    value={route.model}
                    invalid={!!modelError}
                    onChange={(model) => update(route.key, { model })}
                  />
                </RouteCell>
                <RouteCell
                  label={m(message('groups.configPage.outlet', {}))}
                  className={cn(ROUTE_COLUMNS.outlet, 'max-md:order-2 max-md:w-auto')}
                  was={wasOutlet}
                >
                  {isApiKeyChannel(route.channel) ? (
                    <SelectBox
                      label={m(message('groups.configPage.routeOutletAria', { route: label }))}
                      value={route.outlet}
                      invalid={!!outletError}
                      onChange={(outlet) => update(route.key, { outlet })}
                      options={outletOptions(route)}
                    />
                  ) : (
                    <span className="flex h-[32px] items-center px-[2px] text-row text-text-muted">{noOutlet}</span>
                  )}
                </RouteCell>
              </div>
              <ErrorText error={idError} />
              <ErrorText error={channelError} />
              <ErrorText error={modelError} />
              <ErrorText error={outletError} />
            </div>
          );
        })}
        {errors.runtimeRoutes ? (
          <div data-field="runtimeRoutes" id="field-runtimeRoutes">
            <ErrorText error={errors.runtimeRoutes} />
          </div>
        ) : null}
      </div>
    </Section>
  );
}

function ParamsSection({ base, draft, onChange, changed, errors, folder }: EditorProps) {
  const m = useMessage();
  const cliLabel: Record<string, MessageRef> = {
    disabled: message('groups.configPage.cliDisabled', {}),
    group: message('groups.configPage.cliGroup', {}),
    global: message('groups.configPage.cliGlobal', {}),
  };
  const effortOptions = [
    { value: '', label: m(message('groups.configPage.effortDefault', {})) },
    ...EFFORT_OPTIONS.map((value) => ({ value, label: value })),
  ];
  return (
    <Section title={m(message('groups.configPage.identityParams', {}))} data={{ 'data-section': 'params' }}>
      <Field
        label={m(message('groups.configPage.name', {}))}
        path="name"
        was={changed.has('name') ? base.name : undefined}
        error={errors.name}
      >
        <TextField
          aria-label={m(message('groups.configPage.name', {}))}
          value={draft.name}
          invalid={!!errors.name}
          wrapperClassName="min-w-0 flex-1"
          onChange={(event) => onChange({ ...draft, name: event.target.value })}
        />
      </Field>
      <Field label={m(message('groups.configPage.workspace', {}))} path="folder">
        <span
          className={cn(
            'flex h-[32px] min-w-0 flex-1 items-center rounded-sm bg-inset px-[10px] text-text-secondary shadow-[inset_0_0_0_1px_var(--border)]',
            MONO,
          )}
        >
          <span className="truncate">{`groups/${folder}`}</span>
        </span>
      </Field>
      <Field
        label={m(message('groups.configPage.assistantName', {}))}
        path="assistantName"
        was={changed.has('assistantName') ? base.assistantName : undefined}
        error={errors.assistantName}
      >
        <TextField
          aria-label={m(message('groups.configPage.assistantName', {}))}
          value={draft.assistantName}
          invalid={!!errors.assistantName}
          wrapperClassName="min-w-0 flex-1"
          onChange={(event) => onChange({ ...draft, assistantName: event.target.value })}
        />
      </Field>
      <Field
        label={m(message('groups.configPage.reasoningEffort', {}))}
        path="effort"
        was={changed.has('effort') ? (base.effort ?? m(message('groups.configPage.effortUnset', {}))) : undefined}
        error={errors.effort}
      >
        <Segment
          value={draft.effort ?? ''}
          options={effortOptions}
          onChange={(value) => onChange({ ...draft, effort: value === '' ? null : value })}
          size="compact"
          className="max-w-full"
        />
      </Field>
      <Field
        label={m(message('groups.configPage.maxMessages', {}))}
        path="maxMessagesPerPrompt"
        hint={m(message('groups.configPage.maxMessagesHint', {}))}
        was={changed.has('maxMessagesPerPrompt') ? base.maxMessages : undefined}
        error={errors.maxMessagesPerPrompt}
      >
        <TextField
          aria-label={m(message('groups.configPage.maxMessages', {}))}
          inputMode="numeric"
          value={draft.maxMessages}
          invalid={!!errors.maxMessagesPerPrompt}
          wrapperClassName="w-[72px]"
          onChange={(event) => onChange({ ...draft, maxMessages: event.target.value })}
        />
      </Field>
      <Field
        label={m(message('groups.configPage.cliScope', {}))}
        path="cliScope"
        was={changed.has('cliScope') && cliLabel[base.cliScope] ? m(cliLabel[base.cliScope]) : undefined}
        error={errors.cliScope}
      >
        <Segment
          value={draft.cliScope}
          options={CLI_SCOPE_OPTIONS.map((value) => ({ value, label: m(cliLabel[value]) }))}
          onChange={(value) => onChange({ ...draft, cliScope: value })}
        />
      </Field>
      <Field
        label={m(message('groups.configPage.containerImage', {}))}
        path="imageTag"
        was={changed.has('imageTag') ? base.imageTag : undefined}
        error={errors.imageTag}
      >
        <TextField
          aria-label={m(message('groups.configPage.containerImage', {}))}
          value={draft.imageTag}
          invalid={!!errors.imageTag}
          className={MONO}
          wrapperClassName="min-w-0 flex-1"
          onChange={(event) => onChange({ ...draft, imageTag: event.target.value })}
        />
      </Field>
    </Section>
  );
}

function FlagsSection({ base, draft, onChange, changed, errors }: EditorProps) {
  const m = useMessage();
  const onOff = (on: boolean) =>
    on ? m(message('groups.configPage.enabled', {})) : m(message('groups.configPage.disabled', {}));
  const small = 'h-[28px]';
  return (
    <Section title={m(message('groups.configPage.featureFlags', {}))} data={{ 'data-section': 'flags' }}>
      <div className="flex items-center gap-[16px]" data-field="agentlyMailEnabled">
        <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
          <span className="text-row text-text">{m(message('groups.configPage.agentlyMail', {}))}</span>
          <span className="text-row text-text-secondary max-md:text-meta">
            {m(message('groups.configPage.agentlyMailHint', {}))}
          </span>
          {changed.has('agentlyMailEnabled') ? <Was value={onOff(base.agentlyMailEnabled)} /> : null}
        </div>
        <Switch
          checked={draft.agentlyMailEnabled}
          aria-label={m(message('groups.configPage.agentlyMail', {}))}
          onCheckedChange={(on) => onChange({ ...draft, agentlyMailEnabled: on })}
        />
      </div>
      <div data-field="skillUsageRetentionDays" id="field-skillUsageRetentionDays" className="flex flex-col gap-[6px]">
        <div className="flex items-center gap-[10px]">
          <span className="flex-1 text-row text-text">{m(message('groups.configPage.skillUsageRetention', {}))}</span>
          <TextField
            aria-label={m(message('groups.configPage.skillUsageRetention', {}))}
            inputMode="numeric"
            value={draft.skillUsageRetentionDays}
            invalid={!!errors.skillUsageRetentionDays}
            wrapperClassName={cn(small, 'w-[56px]')}
            onChange={(event) => onChange({ ...draft, skillUsageRetentionDays: event.target.value })}
          />
          <span className="text-row text-text-secondary">{m(message('groups.configPage.daysSuffix', {}))}</span>
        </div>
        {changed.has('skillUsageRetentionDays') ? <Was value={base.skillUsageRetentionDays} /> : null}
        <ErrorText error={errors.skillUsageRetentionDays} />
      </div>
    </Section>
  );
}

function SkillsSection({ base, draft, onChange, changed, errors }: EditorProps) {
  const m = useMessage();
  const errorText = useErrorText();
  const listWas = (items: string[]) =>
    items.length ? items.join(m(message('groups.configPage.listSeparator', {}))) : null;
  const wide = 'sm:w-[136px]';
  return (
    <Section title={m(message('groups.configPage.skillsPackages', {}))} data={{ 'data-section': 'skills' }}>
      <div data-field="skills" id="field-skills">
        <FormField
          label={m(message('groups.configPage.skills', {}))}
          labelClassName={wide}
          error={errorText(errors.skills) ?? undefined}
        >
          <Segment
            value={draft.skillsMode}
            options={[
              { value: 'all', label: m(message('groups.configPage.skillsAll', {})) },
              { value: 'list', label: m(message('groups.configPage.skillsList', {})) },
            ]}
            onChange={(value) => onChange({ ...draft, skillsMode: value })}
            className="self-start"
          />
          {draft.skillsMode === 'list' ? (
            <TagList
              path="skills"
              variant="loose"
              items={draft.skills}
              inputLabel={m(message('groups.configPage.addSkill', {}))}
              onChange={(skills) => onChange({ ...draft, skills })}
            />
          ) : null}
          {changed.has('skills') ? (
            <Was
              value={base.skillsMode === 'all' ? m(message('groups.configPage.allSkills', {})) : listWas(base.skills)}
            />
          ) : null}
        </FormField>
      </div>
      <FormFieldTags
        label={m(message('groups.configPage.aptPackages', {}))}
        path="packagesApt"
        items={draft.packagesApt}
        was={changed.has('packagesApt') ? listWas(base.packagesApt) : undefined}
        labelClassName={wide}
        onChange={(packagesApt) => onChange({ ...draft, packagesApt })}
      />
      <FormFieldTags
        label={m(message('groups.configPage.npmPackages', {}))}
        path="packagesNpm"
        items={draft.packagesNpm}
        was={changed.has('packagesNpm') ? listWas(base.packagesNpm) : undefined}
        labelClassName={wide}
        onChange={(packagesNpm) => onChange({ ...draft, packagesNpm })}
      />
    </Section>
  );
}

function FormFieldTags({
  label,
  path,
  items,
  was,
  labelClassName,
  onChange,
}: {
  label: string;
  path: string;
  items: string[];
  was: string | null | undefined;
  labelClassName?: string;
  onChange: (next: string[]) => void;
}) {
  return (
    <Field label={label} path={path} was={was} labelClassName={labelClassName}>
      <TagList path={path} items={items} inputLabel={label} onChange={onChange} />
    </Field>
  );
}

function PairRows({
  server,
  kind,
  list,
  onList,
  errors,
}: {
  server: McpDraft;
  kind: 'env' | 'headers';
  list: PairDraft[];
  onList: (next: PairDraft[]) => void;
  errors: Readonly<Record<string, FieldError>>;
}) {
  const m = useMessage();
  const update = (key: string, patch: Partial<PairDraft>) =>
    onList(list.map((pair) => (pair.key === key ? { ...pair, ...patch } : pair)));
  return (
    <div className="flex flex-col gap-[6px]">
      {list.map((pair) => {
        const path = mcpFieldPath(server, `${kind}.${pair.name.trim() || pair.key}`);
        const hidden = pair.value === REDACTED;
        return (
          <div key={pair.key} className="flex flex-col gap-[4px]" data-field={path} id={`field-${path}`}>
            <div className="flex items-center gap-[6px]">
              <TextField
                aria-label={m(message('groups.configPage.pairName', {}))}
                value={pair.name}
                className={MONO}
                wrapperClassName="w-[110px] shrink-0 md:w-[130px]"
                onChange={(event) => update(pair.key, { name: event.target.value })}
              />
              {hidden ? (
                <span className="flex h-[32px] min-w-0 flex-1 items-center gap-[8px] rounded-sm border border-dashed border-border-strong px-[10px] text-row text-text-muted">
                  <span className="truncate">{m(message('groups.configPage.redactedValue', {}))}</span>
                  <button
                    type="button"
                    className={cn(LINK_BUTTON, 'shrink-0')}
                    onClick={() => update(pair.key, { value: '' })}
                  >
                    {m(message('groups.configPage.replaceValue', {}))}
                  </button>
                </span>
              ) : (
                <TextField
                  aria-label={m(message('groups.configPage.pairValue', { name: pair.name }))}
                  placeholder={VAR_PLACEHOLDER}
                  value={pair.value}
                  invalid={!!errors[path]}
                  className={MONO}
                  wrapperClassName="min-w-0 flex-1"
                  onChange={(event) => update(pair.key, { value: event.target.value })}
                />
              )}
              <button
                type="button"
                className={ICON_BUTTON}
                aria-label={m(message('groups.configPage.removeItem', { item: pair.name }))}
                onClick={() => onList(list.filter((entry) => entry.key !== pair.key))}
              >
                <X size={14} aria-hidden />
              </button>
            </div>
            <ErrorText error={errors[path]} />
          </div>
        );
      })}
      <button
        type="button"
        className={cn(LINK_BUTTON, 'self-start')}
        onClick={() => onList([...list, { key: newKey(kind), name: '', value: '' }])}
      >
        {m(message('groups.configPage.addPair', {}))}
      </button>
    </div>
  );
}

function McpRow({ label, children, top = false }: { label: string; children: ReactNode; top?: boolean }) {
  return (
    <div
      className={cn('flex flex-col gap-[4px] md:flex-row md:gap-[12px]', top ? 'md:items-start' : 'md:items-center')}
    >
      <span
        className={cn(
          'shrink-0 text-meta text-text-muted md:w-[72px] md:text-row md:text-text-secondary',
          top && 'md:pt-[7px]',
        )}
      >
        {label}
      </span>
      {children}
    </div>
  );
}

function McpSection({ base, draft, onChange, errors }: EditorProps) {
  const m = useMessage();
  const projection = useSemanticProjection();
  const baseKeys = new Set(base.mcp.map((server) => server.key));
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set(draft.mcp.slice(1).map((s) => s.key)));
  const setOpen = (key: string, open: boolean) =>
    setFolded((current) => {
      const next = new Set(current);
      if (open) next.delete(key);
      else next.add(key);
      return next;
    });
  const update = (key: string, patch: Partial<McpDraft>) =>
    onChange({ ...draft, mcp: draft.mcp.map((server) => (server.key === key ? { ...server, ...patch } : server)) });
  const add = () =>
    onChange({
      ...draft,
      mcp: [
        ...draft.mcp,
        {
          key: newKey('mcp'),
          name: '',
          transport: 'command',
          command: '',
          args: [],
          url: '',
          env: [],
          headers: [],
          extra: {},
        },
      ],
    });
  return (
    <section className="flex flex-col gap-[10px]">
      <Section
        title={m(message('groups.configPage.mcpServices', {}))}
        sensitive={m(message('groups.configPage.sensitive', {}))}
        action={
          <button type="button" className={LINK_BUTTON} onClick={add}>
            {m(message('groups.configPage.addMcp', {}))}
          </button>
        }
        data={{ 'data-section': 'mcp', 'data-mcp-servers': '' }}
        pad={false}
      >
        <div className="flex flex-col gap-[12px] p-[12px]">
          {draft.mcp.length === 0 ? (
            <p className="px-[4px] py-[2px] text-row text-text-muted">{m(message('groups.configPage.none', {}))}</p>
          ) : null}
          {draft.mcp.map((server, index) => {
            const nameError = errors[mcpFieldPath(server, 'name')];
            const serverBase = mcpFieldPath(server, '').replace(/\.$/, '');
            const serverError = errors[serverBase];
            const fieldError = errors[mcpFieldPath(server, server.transport === 'command' ? 'command' : 'url')];
            const hasProblem = !!(nameError || serverError || fieldError);
            const isFolded = folded.has(server.key) && !hasProblem;
            const transportLabel =
              server.transport === 'command'
                ? m(message('groups.configPage.mcpTransportCommand', {}))
                : m(message('groups.configPage.mcpTransportUrl', {}));
            return (
              <div
                key={server.key}
                data-mcp-server={server.name}
                id={`field-${serverBase}`}
                className={cn('flex flex-col', FRAME)}
              >
                {isFolded ? (
                  <div className="flex items-center gap-[8px] p-[12px] md:hidden">
                    <span className={cn('min-w-0 truncate text-text', MONO)}>{server.name || `#${index + 1}`}</span>
                    <span className="shrink-0 text-meta text-text-muted">{transportLabel}</span>
                    <button
                      type="button"
                      aria-expanded={false}
                      className={cn(LINK_BUTTON, 'ml-auto shrink-0')}
                      onClick={() => setOpen(server.key, true)}
                    >
                      {m(message('groups.configPage.mcpExpand', {}))}
                    </button>
                  </div>
                ) : null}
                <div className={cn('flex flex-col gap-[10px] p-[12px] md:gap-[12px]', isFolded && 'max-md:hidden')}>
                  <div className="flex items-center gap-[8px] md:gap-[10px]" data-field={mcpFieldPath(server, 'name')}>
                    <TextField
                      aria-label={m(message('groups.configPage.mcpName', {}))}
                      value={server.name}
                      invalid={!!nameError}
                      className={MONO}
                      wrapperClassName="min-w-0 flex-1 md:w-[160px] md:flex-none"
                      onChange={(event) => update(server.key, { name: event.target.value })}
                    />
                    <Segment
                      value={server.transport}
                      options={[
                        { value: 'command', label: m(message('groups.configPage.mcpTransportCommand', {})) },
                        { value: 'url', label: m(message('groups.configPage.mcpTransportUrl', {})) },
                      ]}
                      onChange={(transport) => update(server.key, { transport })}
                    />
                    {!baseKeys.has(server.key) ? (
                      <span className="text-meta text-accent-text">{m(message('groups.configPage.added', {}))}</span>
                    ) : null}
                    {index > 0 || folded.has(server.key) ? (
                      <button
                        type="button"
                        aria-expanded
                        className={cn(LINK_BUTTON, 'shrink-0 md:hidden')}
                        onClick={() => setOpen(server.key, false)}
                      >
                        {m(message('groups.configPage.mcpCollapse', {}))}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={cn(ICON_BUTTON, 'ml-auto')}
                      aria-label={m(message('groups.configPage.removeMcp', { name: server.name || `#${index + 1}` }))}
                      onClick={() => onChange({ ...draft, mcp: draft.mcp.filter((entry) => entry.key !== server.key) })}
                    >
                      <Trash2 size={15} aria-hidden />
                    </button>
                  </div>
                  <ErrorText error={nameError ?? serverError} />
                  {server.transport === 'command' ? (
                    <>
                      <div data-field={mcpFieldPath(server, 'command')} id={`field-${mcpFieldPath(server, 'command')}`}>
                        <McpRow label={m(message('groups.configPage.mcpCommand', {}))}>
                          <TextField
                            aria-label={m(message('groups.configPage.mcpCommand', {}))}
                            value={server.command}
                            invalid={!!fieldError}
                            className={MONO}
                            wrapperClassName="min-w-0 md:flex-1"
                            onChange={(event) => update(server.key, { command: event.target.value })}
                          />
                        </McpRow>
                      </div>
                      <McpRow label={m(message('groups.configPage.mcpArgs', {}))}>
                        <TagList
                          path={mcpFieldPath(server, 'args')}
                          variant="bare"
                          items={server.args}
                          inputLabel={m(message('groups.configPage.mcpArgs', {}))}
                          onChange={(args) => update(server.key, { args })}
                        />
                      </McpRow>
                      <McpRow label={m(message('groups.configPage.mcpEnv', {}))} top>
                        <div className="min-w-0 md:flex-1">
                          <PairRows
                            server={server}
                            kind="env"
                            list={server.env}
                            errors={errors}
                            onList={(env) => update(server.key, { env })}
                          />
                        </div>
                      </McpRow>
                    </>
                  ) : (
                    <>
                      <div data-field={mcpFieldPath(server, 'url')} id={`field-${mcpFieldPath(server, 'url')}`}>
                        <McpRow label={m(message('groups.configPage.mcpUrl', {}))}>
                          <TextField
                            aria-label={m(message('groups.configPage.mcpUrl', {}))}
                            value={server.url}
                            invalid={!!fieldError}
                            className={MONO}
                            wrapperClassName="min-w-0 md:flex-1"
                            onChange={(event) => update(server.key, { url: event.target.value })}
                          />
                        </McpRow>
                      </div>
                      <McpRow label={m(message('groups.configPage.mcpHeaders', {}))} top>
                        <div className="min-w-0 md:flex-1">
                          <PairRows
                            server={server}
                            kind="headers"
                            list={server.headers}
                            errors={errors}
                            onList={(headers) => update(server.key, { headers })}
                          />
                        </div>
                      </McpRow>
                    </>
                  )}
                  {fieldError ? <ErrorText error={fieldError} /> : null}
                  {Object.keys(server.extra).length ? (
                    <McpRow label={m(message('groups.configPage.mcpExtraFields', {}))} top>
                      <div className="min-w-0 md:flex-1">
                        <SemanticValueView value={projection.project(server.extra)} compact />
                      </div>
                    </McpRow>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </Section>
      <p className="text-meta text-text-muted">
        {m(message('groups.configPage.mcpSecretNotice', { placeholder: VAR_PLACEHOLDER }))}
      </p>
    </section>
  );
}

function MountsSection({ base, draft, onChange, errors }: EditorProps) {
  const m = useMessage();
  const baseByKey = new Map(base.mounts.map((mount) => [mount.key, mount]));
  const update = (key: string, patch: Partial<MountDraft>) =>
    onChange({ ...draft, mounts: draft.mounts.map((mount) => (mount.key === key ? { ...mount, ...patch } : mount)) });
  const head = 'text-meta text-text-muted';
  return (
    <Section
      title={m(message('groups.configPage.additionalMounts', {}))}
      sensitive={m(message('groups.configPage.sensitive', {}))}
      action={
        <button
          type="button"
          className={LINK_BUTTON}
          onClick={() =>
            onChange({
              ...draft,
              mounts: [...draft.mounts, { key: newKey('mount'), hostPath: '', containerPath: '', readonly: true }],
            })
          }
        >
          {m(message('groups.configPage.addMount', {}))}
        </button>
      }
      data={{ 'data-section': 'mounts' }}
      pad={false}
    >
      <div className="flex flex-col gap-[12px] px-[16px] pb-[16px] pt-[12px] max-md:p-[12px]">
        {draft.mounts.length === 0 ? (
          <p className="text-row text-text-muted">{m(message('groups.configPage.none', {}))}</p>
        ) : (
          <div className="flex items-center gap-[12px] max-md:hidden">
            <span className={cn(head, 'min-w-0 flex-1')}>{m(message('groups.configPage.mountHostPath', {}))}</span>
            <span className={cn(head, 'min-w-0 flex-1')}>{m(message('groups.configPage.mountContainerPath', {}))}</span>
            <span className={cn(head, 'w-[112px] shrink-0')}>{m(message('groups.configPage.mountAccess', {}))}</span>
            <span className="w-[28px] shrink-0" />
          </div>
        )}
        {draft.mounts.map((mount, index) => {
          const path = `additionalMounts.${index}.hostPath`;
          const error = errors[path] ?? errors[`additionalMounts.${index}`];
          const was = baseByKey.get(mount.key);
          return (
            <div
              key={mount.key}
              data-mount=""
              data-field={path}
              id={`field-additionalMounts.${index}`}
              className={cn(
                'flex flex-col gap-[6px] max-md:p-[12px]',
                'max-md:rounded-sm max-md:shadow-[inset_0_0_0_1px_var(--border)]',
              )}
            >
              <div className="flex flex-col gap-[10px] md:flex-row md:items-start md:gap-[12px]">
                <div className="flex min-w-0 flex-1 flex-col gap-[4px]">
                  <span className="text-meta text-text-muted md:hidden">
                    {m(message('groups.configPage.mountHostPath', {}))}
                  </span>
                  <TextField
                    id={`field-${path}`}
                    aria-label={m(message('groups.configPage.mountHostPath', {}))}
                    value={mount.hostPath}
                    invalid={!!error}
                    className={MONO}
                    onChange={(event) => update(mount.key, { hostPath: event.target.value })}
                  />
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-[4px]">
                  <span className="text-meta text-text-muted md:hidden">
                    {m(message('groups.configPage.mountContainerPath', {}))}
                  </span>
                  <TextField
                    aria-label={m(message('groups.configPage.mountContainerPath', {}))}
                    value={mount.containerPath}
                    className={MONO}
                    onChange={(event) => update(mount.key, { containerPath: event.target.value })}
                  />
                </div>
                <div className="flex items-center justify-between md:contents">
                  <div className="md:flex md:h-[32px] md:w-[112px] md:shrink-0 md:items-center">
                    <Segment
                      value={mount.readonly ? 'ro' : 'rw'}
                      options={[
                        { value: 'ro', label: m(message('groups.configPage.readonly', {})) },
                        { value: 'rw', label: m(message('groups.configPage.readwrite', {})) },
                      ]}
                      onChange={(value) => update(mount.key, { readonly: value === 'ro' })}
                    />
                  </div>
                  <button
                    type="button"
                    className={cn(ICON_BUTTON, 'md:mt-[2px]')}
                    aria-label={m(
                      message('groups.configPage.removeMount', { path: mount.hostPath || `#${index + 1}` }),
                    )}
                    onClick={() =>
                      onChange({ ...draft, mounts: draft.mounts.filter((entry) => entry.key !== mount.key) })
                    }
                  >
                    <Trash2 size={15} aria-hidden />
                  </button>
                </div>
              </div>
              {!was ? (
                <span className="text-meta text-accent-text">{m(message('groups.configPage.added', {}))}</span>
              ) : null}
              <ErrorText error={error} />
            </div>
          );
        })}
      </div>
    </Section>
  );
}

export function GroupConfigEditor(props: EditorProps) {
  return (
    <div className="grid items-start gap-[32px] lg:grid-cols-2" data-group-config-editor="">
      <div className="flex min-w-0 flex-col gap-[28px]">
        <RoutesSection {...props} />
        <ParamsSection {...props} />
        <FlagsSection {...props} />
      </div>
      <div className="flex min-w-0 flex-col gap-[28px]">
        <SkillsSection {...props} />
        <McpSection {...props} />
        <MountsSection {...props} />
      </div>
    </div>
  );
}
