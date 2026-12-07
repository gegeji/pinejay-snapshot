import { useState, type KeyboardEvent } from 'react';
import { ArrowDown, ArrowUp, Ellipsis } from 'lucide-react';
import type { OfficeDesk } from '../../../../src/extensions/development/desks';
import { message } from '../../../../src/shared/i18n/messages';
import { Button } from '../../components/ui/Button';
import { Dialog, DialogActions, DialogTitle } from '../../components/ui/Dialog';
import { Drawer } from '../../components/ui/Drawer';
import { ActionMenu, ActionMenuItem, SelectMenu } from '../../components/ui/Menu';
import { Notice } from '../../components/ui/Notice';
import { Dot } from '../../components/ui/StatusDot';
import { TextField } from '../../components/ui/TextField';
import { useMessage } from '../../i18n';
import { apiFetch } from '../../lib/apiFetch';
import { cn } from '../../lib/cn';

export type DeskChange = { name?: string; order?: number; hidden?: boolean; mergeInto?: string | null };

export function deskListOrder(desks: OfficeDesk[]): OfficeDesk[] {
  const byOrder = (a: OfficeDesk, b: OfficeDesk) => a.order - b.order || a.createdAt.localeCompare(b.createdAt);
  return [...desks.filter((desk) => !desk.hidden).sort(byOrder), ...desks.filter((desk) => desk.hidden).sort(byOrder)];
}

export function swapOrders(desk: OfficeDesk, neighbour: OfficeDesk, up: boolean): Array<[string, number]> {
  if (desk.order !== neighbour.order)
    return [
      [desk.id, neighbour.order],
      [neighbour.id, desk.order],
    ];
  const next = up ? Math.max(1, neighbour.order - 1) : Math.min(999, neighbour.order + 1);
  return [[desk.id, next]];
}

export function mergeTargets(desks: OfficeDesk[], desk: OfficeDesk): OfficeDesk[] {
  return desks.filter((entry) => entry.id !== desk.id);
}

async function writeDesk(id: string, change: DeskChange): Promise<string | null> {
  try {
    const response = await apiFetch(`/api/runtime-board/development/office/desks/${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(change),
    });
    if (response.ok) return null;
    const body = (await response.json().catch(() => ({}))) as { detail?: string; error?: string };
    return body.detail ?? body.error ?? `HTTP ${response.status}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function DeskListDrawer({
  open,
  onClose,
  desks,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  desks: OfficeDesk[];
  onChanged: () => void;
}) {
  const m = useMessage();
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [merging, setMerging] = useState<OfficeDesk | null>(null);
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const rows = deskListOrder(desks);
  const shown = rows.filter((desk) => !desk.hidden);

  async function run(writes: Array<[string, DeskChange]>) {
    setBusy(true);
    setFailure(null);
    for (const [id, change] of writes) {
      const problem = await writeDesk(id, change);
      if (problem) {
        setFailure(problem);
        break;
      }
    }
    setBusy(false);
    onChanged();
  }

  function move(desk: OfficeDesk, up: boolean) {
    const index = shown.findIndex((entry) => entry.id === desk.id);
    const neighbour = shown[index + (up ? -1 : 1)];
    if (!neighbour) return;
    void run(swapOrders(desk, neighbour, up).map(([id, order]) => [id, { order }]));
  }

  function startRename(desk: OfficeDesk) {
    setEditing(desk.id);
    setDraft(desk.name);
  }

  function rename(desk: OfficeDesk) {
    const name = draft.trim();
    setEditing(null);
    if (!name || name === desk.name) return;
    void run([[desk.id, { name }]]);
  }

  function onKey(event: KeyboardEvent<HTMLInputElement>, desk: OfficeDesk) {
    if (event.key === 'Enter') rename(desk);
    if (event.key === 'Escape') {
      event.stopPropagation();
      setEditing(null);
    }
  }

  const stateWord = (desk: OfficeDesk) =>
    m(
      message(
        desk.state === 'working'
          ? 'development.office.state.working'
          : desk.state === 'present'
            ? 'development.office.state.present'
            : 'development.office.state.away',
        {},
      ),
    );
  const whereWho = (machine: string | null, agent: string | null) => {
    const host = machine ?? m(message('development.desks.noMachine', {}));
    return agent
      ? m(message('development.desks.machineAgent', { machine: host, agent }))
      : m(message('development.desks.machineOnly', { machine: host }));
  };

  return (
    <>
      <Drawer
        open={open}
        onClose={onClose}
        title={m(message('development.desks.title', {}))}
        width={420}
        fullScreenNarrow
        bodyClassName="px-[8px] pb-4"
      >
        {failure ? (
          <Notice tone="error" className="mx-[8px] mb-[8px]">
            {m(message('development.desks.failed', { detail: failure }))}
          </Notice>
        ) : null}
        {!rows.length ? (
          <p className="px-[8px] py-[12px] text-row text-text-muted">{m(message('development.desks.empty', {}))}</p>
        ) : null}
        <ul className="flex flex-col" data-desk-list>
          {rows.map((desk) => {
            const index = shown.findIndex((entry) => entry.id === desk.id);
            const merged = desk.members.slice(1);
            return (
              <li
                key={desk.id}
                data-desk-row={desk.id}
                data-desk-hidden={desk.hidden || undefined}
                className="flex min-h-[52px] items-center gap-[10px] rounded-sm px-[8px] py-[6px] hover:bg-hover"
              >
                <Dot
                  hollow={desk.state === 'present'}
                  className={desk.state === 'away' ? 'text-idle' : 'text-positive'}
                />
                <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
                  {editing === desk.id ? (
                    <TextField
                      autoFocus
                      aria-label={m(message('development.desks.rename', {}))}
                      value={draft}
                      maxLength={40}
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={(event) => onKey(event, desk)}
                      onBlur={() => setEditing(null)}
                      wrapperClassName="h-[28px]"
                    />
                  ) : (
                    <span
                      className={cn('truncate text-row font-semibold', desk.hidden ? 'text-text-muted' : 'text-text')}
                    >
                      {desk.name}
                    </span>
                  )}
                  <span className="truncate text-meta text-text-muted">
                    {m(
                      message(desk.hidden ? 'development.desks.metaHidden' : 'development.desks.meta', {
                        state: stateWord(desk),
                        where: whereWho(desk.machine, desk.agent),
                      }),
                    )}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-[2px]">
                  <Button
                    icon
                    size="sm"
                    variant="ghost"
                    aria-label={m(message('development.desks.up', {}))}
                    disabled={busy || desk.hidden || index <= 0}
                    onClick={() => move(desk, true)}
                  >
                    <ArrowUp size={16} aria-hidden />
                  </Button>
                  <Button
                    icon
                    size="sm"
                    variant="ghost"
                    aria-label={m(message('development.desks.down', {}))}
                    disabled={busy || desk.hidden || index < 0 || index >= shown.length - 1}
                    onClick={() => move(desk, false)}
                  >
                    <ArrowDown size={16} aria-hidden />
                  </Button>
                  <ActionMenu
                    trigger={
                      <Button
                        icon
                        size="sm"
                        variant="ghost"
                        aria-label={m(message('development.desks.more', {}))}
                        disabled={busy}
                      >
                        <Ellipsis size={16} aria-hidden />
                      </Button>
                    }
                  >
                    <ActionMenuItem onClick={() => startRename(desk)}>
                      {m(message('development.desks.rename', {}))}
                    </ActionMenuItem>
                    <ActionMenuItem
                      disabled={merged.length > 0 || mergeTargets(desks, desk).length === 0}
                      onClick={() => {
                        setMerging(desk);
                        setTarget(mergeTargets(desks, desk)[0]?.id ?? '');
                      }}
                    >
                      {m(message('development.desks.merge', {}))}
                    </ActionMenuItem>
                    {merged.map((member) => (
                      <ActionMenuItem key={member.id} onClick={() => void run([[member.id, { mergeInto: null }]])}>
                        {m(message('development.desks.split', { who: whereWho(member.machine, member.agent) }))}
                      </ActionMenuItem>
                    ))}
                    <ActionMenuItem onClick={() => void run([[desk.id, { hidden: !desk.hidden }]])}>
                      {m(message(desk.hidden ? 'development.desks.show' : 'development.desks.hide', {}))}
                    </ActionMenuItem>
                  </ActionMenu>
                </div>
              </li>
            );
          })}
        </ul>
      </Drawer>
      <Dialog open={merging !== null} onClose={() => setMerging(null)} dismissible={!busy} className="z-[80]">
        <DialogTitle>{m(message('development.desks.mergeTitle', { name: merging?.name ?? '' }))}</DialogTitle>
        {merging ? (
          <SelectMenu
            label={m(message('development.desks.mergeInto', {}))}
            value={target}
            onChange={setTarget}
            options={mergeTargets(desks, merging).map((desk) => ({ value: desk.id, label: desk.name }))}
            className="mt-[12px] self-start"
          />
        ) : null}
        <DialogActions>
          <Button variant="ghost" onClick={() => setMerging(null)}>
            {m(message('development.desks.cancel', {}))}
          </Button>
          <Button
            variant="primary"
            disabled={!target || busy}
            onClick={() => {
              const desk = merging;
              setMerging(null);
              if (desk && target) void run([[desk.id, { mergeInto: target }]]);
            }}
          >
            {m(message('development.desks.mergeConfirm', {}))}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
