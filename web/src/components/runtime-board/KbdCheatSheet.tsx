import { useEffect } from 'react';
import { Dialog, DialogCloseButton, DialogTitle } from '../ui/Dialog';
import { Kbd } from '../ui/Kbd';
import { useMessage } from '../../i18n';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';

interface Binding {
  keys: string[];
  description: MessageRef;
}

interface Section {
  label: MessageRef;
  bindings: Binding[];
}

const SECTIONS: Section[] = [
  {
    label: message('shell.shortcuts.navigation', {}),
    bindings: [
      { keys: ['g', 'i'], description: message('shell.shortcuts.problems', {}) },
      { keys: ['g', 's'], description: message('shell.shortcuts.sessions', {}) },
      { keys: ['j'], description: message('shell.shortcuts.nextRow', {}) },
      { keys: ['k'], description: message('shell.shortcuts.previousRow', {}) },
      { keys: ['Enter'], description: message('shell.shortcuts.openRow', {}) },
    ],
  },
  {
    label: message('shell.shortcuts.filter', {}),
    bindings: [{ keys: ['/'], description: message('shell.shortcuts.focusFilter', {}) }],
  },
  {
    label: message('shell.shortcuts.other', {}),
    bindings: [
      { keys: ['Esc'], description: message('shell.shortcuts.closeOverlay', {}) },
      { keys: ['t'], description: message('shell.shortcuts.cycleTheme', {}) },
      { keys: ['r'], description: message('shell.shortcuts.refresh', {}) },
      { keys: ['?'], description: message('shell.shortcuts.toggle', {}) },
    ],
  },
];

export function KbdCheatSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const m = useMessage();
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent): void {
      if (e.key === 'Escape' || e.key === '?') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    }
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [open, onClose]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={m({ key: 'shell.shortcuts.title', params: {} })}
      backdropTestId="cheat-sheet-backdrop"
      popupData={{ 'data-cheat-sheet': '' }}
    >
      <header className="flex items-center justify-between gap-3">
        <DialogTitle>{m({ key: 'shell.shortcuts.title', params: {} })}</DialogTitle>
        <DialogCloseButton label={m({ key: 'shell.shortcuts.close', params: {} })} />
      </header>
      <div className="space-y-3">
        {SECTIONS.map((section) => (
          <section key={section.label.key}>
            <h3 className="text-caption text-text-muted">{m(section.label)}</h3>
            <dl className="mt-1 grid grid-cols-[120px_1fr] gap-x-3 gap-y-1">
              {section.bindings.map((b) => (
                <div key={b.keys.join('+') + b.description.key} className="contents">
                  <dt className="flex items-center gap-1">
                    {b.keys.map((k, i) => (
                      <Kbd key={`${k}-${i}`}>{k}</Kbd>
                    ))}
                  </dt>
                  <dd className="text-body text-text">{m(b.description)}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
