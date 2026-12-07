import { useEffect } from 'react';
import type { RuntimeBoardShellSnapshot } from '../types-snapshot-v2';

const SCRIPT_ID = 'nanoclaw-snapshot';

function ensureScriptElement(): HTMLScriptElement | null {
  if (typeof document === 'undefined') return null;
  let el = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
  if (el) return el;
  el = document.createElement('script');
  el.id = SCRIPT_ID;
  el.type = 'application/json';
  el.setAttribute('data-schema-version', '2');
  document.body.insertBefore(el, document.body.firstChild);
  return el;
}

export function SnapshotEmbed({ snapshot }: { snapshot: RuntimeBoardShellSnapshot | null }) {
  useEffect(() => {
    if (!snapshot) return;
    const el = ensureScriptElement();
    if (!el) return;
    let serialized: string;
    try {
      serialized = JSON.stringify(snapshot);
    } catch (error) {
      el.setAttribute('data-serialize-error', error instanceof Error ? error.message : String(error));
      console.error('Snapshot embed could not serialize the shell snapshot', error);
      return;
    }
    el.removeAttribute('data-serialize-error');
    el.textContent = serialized;
    el.setAttribute('data-generated-at', snapshot.generatedAt);
    el.setAttribute('data-view', snapshot.view);
  }, [snapshot]);

  return null;
}
