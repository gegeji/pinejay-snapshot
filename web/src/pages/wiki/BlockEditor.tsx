import { useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';

import { message } from '../../../../src/shared/i18n/messages';
import { Button } from '../../components/ui/Button';
import { TextArea } from '../../components/ui/TextField';
import {
  writeWiki,
  WikiWriteError,
  wikiRequestId,
  type WikiCitationSummary,
  type WikiEditSegment,
  type WikiPageBoardView,
  type WikiParagraphView,
} from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { AddCitation } from './AddCitation';
import {
  fillEditor,
  isMarker,
  markerElement,
  MARKER_ATTR,
  nodeBesideCaret,
  normalizeMarkers,
  paragraphCitations,
  paragraphSegments,
  plainText,
  richEditingSupported,
  segmentsFromPlain,
  serializeEditor,
} from './editorModel';

const CITE_DRAG = 'application/x-pinejay-cite';

function caretAfter(node: Node): void {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function rangeAtPoint(x: number, y: number): Range | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  if (typeof doc.caretRangeFromPoint === 'function') return doc.caretRangeFromPoint(x, y);
  const position = doc.caretPositionFromPoint?.(x, y);
  if (!position) return null;
  const range = document.createRange();
  range.setStart(position.offsetNode, position.offset);
  range.collapse(true);
  return range;
}

function selectedWords(range: Range): string {
  const holder = document.createElement('div');
  holder.append(range.cloneContents());
  holder.querySelectorAll(`[${MARKER_ATTR}]`).forEach((marker) => marker.remove());
  return (holder.textContent ?? '').replace(/\s+/g, ' ').trim();
}

export function BlockEditor({
  page,
  paragraph,
  onSaved,
  onCancel,
  plainOnly = false,
}: {
  page: WikiPageBoardView;
  paragraph: WikiParagraphView;
  onSaved: () => void;
  onCancel: () => void;
  plainOnly?: boolean;
}) {
  const m = useMessage();
  const [mode, setMode] = useState<'rich' | 'plain'>(() => (!plainOnly && richEditingSupported() ? 'rich' : 'plain'));
  const box = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const dragged = useRef<HTMLElement | null>(null);
  const draggedText = useRef<Range | null>(null);
  const savedRange = useRef<Range | null>(null);
  const carried = useRef<WikiEditSegment[]>(paragraphSegments(paragraph));
  const [plain, setPlain] = useState('');
  const [adding, setAdding] = useState<{ quote: string; plainAt: number | null } | null>(null);
  const [added, setAdded] = useState<WikiCitationSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(wikiRequestId());

  const citationOf = (id: string) =>
    page.allCitations.find((citation) => citation.id === id) ?? added.find((citation) => citation.id === id) ?? null;
  const markerFor = (citation: WikiCitationSummary) => {
    const kind = m(message(`wiki.kind.${citation.kind}`, {}));
    return markerElement(
      document,
      citation.id,
      m(message('wiki.cite.marker', { n: citation.number })),
      kind,
      m(message('wiki.edit.markerLabel', { n: citation.number, kind })),
    );
  };

  useLayoutEffect(() => {
    if (mode === 'rich' && box.current) {
      fillEditor(box.current, carried.current, (id) => {
        const citation = citationOf(id);
        return citation ? markerFor(citation) : null;
      });
      box.current.focus();
      const selection = window.getSelection();
      if (selection) {
        selection.selectAllChildren(box.current);
        selection.collapseToEnd();
      }
    } else if (mode === 'plain') {
      setPlain(plainText(carried.current, (id) => citationOf(id)?.number ?? null));
      area.current?.focus();
    }
  }, [mode]);

  const fallBack = () => {
    try {
      if (box.current) carried.current = serializeEditor(box.current);
    } catch {}
    setMode('plain');
  };
  const guard = (handler: () => void) => {
    try {
      handler();
    } catch {
      fallBack();
    }
  };

  const tidyMarkers = () => {
    if (!box.current) return;
    const moved = normalizeMarkers(box.current);
    if (moved?.parentNode) caretAfter(moved);
  };

  const insertText = (raw: string, at?: Range) => {
    const text = raw.replace(/[\r\n\t]+/g, ' ');
    if (!text || !box.current) return;
    const selection = window.getSelection();
    const range = at ?? (selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null);
    if (!range || !box.current.contains(range.startContainer)) return;
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    caretAfter(node);
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) =>
    guard(() => {
      event.preventDefault();
      insertText(event.clipboardData.getData('text/plain'));
      tidyMarkers();
    });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) =>
    guard(() => {
      if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        return;
      }
      if (event.key !== 'Backspace' && event.key !== 'Delete') return;
      const selection = window.getSelection();
      if (!box.current || !selection || selection.rangeCount === 0 || !selection.isCollapsed) return;
      const node = nodeBesideCaret(
        box.current,
        selection.getRangeAt(0),
        event.key === 'Backspace' ? 'before' : 'after',
      );
      if (!isMarker(node)) return;
      event.preventDefault();
      const range = document.createRange();
      range.setStartBefore(node);
      range.collapse(true);
      node.remove();
      selection.removeAllRanges();
      selection.addRange(range);
    });

  const onDragStart = (event: DragEvent<HTMLDivElement>) =>
    guard(() => {
      const target = event.target as Node;
      const marker = isMarker(target)
        ? target
        : (target.parentElement?.closest<HTMLElement>(`[${MARKER_ATTR}]`) ?? null);
      if (marker) {
        dragged.current = marker;
        event.dataTransfer.setData(CITE_DRAG, marker.getAttribute(MARKER_ATTR)!);
        event.dataTransfer.effectAllowed = 'move';
        return;
      }
      const selection = window.getSelection();
      if (selection && selection.rangeCount > 0 && box.current?.contains(selection.getRangeAt(0).startContainer)) {
        draggedText.current = selection.getRangeAt(0).cloneRange();
      }
    });

  const endDrag = () => {
    dragged.current = null;
    draggedText.current = null;
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) =>
    guard(() => {
      event.preventDefault();
      const range = rangeAtPoint(event.clientX, event.clientY);
      const inside =
        range &&
        box.current?.contains(range.startContainer) &&
        !(range.startContainer.parentElement?.closest(`[${MARKER_ATTR}]`) ?? null);
      if (range && inside) {
        if (dragged.current) {
          range.insertNode(dragged.current);
          caretAfter(dragged.current);
        } else {
          const text = event.dataTransfer.getData('text/plain');
          const source = draggedText.current;
          insertText(text, range);
          source?.deleteContents();
        }
        tidyMarkers();
      }
      endDrag();
    });

  const onInput = () =>
    guard(() => {
      if (composing.current) return;
      tidyMarkers();
    });

  const segmentsNow = (): WikiEditSegment[] =>
    mode === 'rich' && box.current
      ? serializeEditor(box.current)
      : segmentsFromPlain(plain, { paragraph: paragraphCitations(paragraph), added, page: page.allCitations });

  const save = async () => {
    let segments: WikiEditSegment[];
    try {
      segments = segmentsNow();
    } catch {
      fallBack();
      return;
    }
    if (!segments.some((segment) => 't' in segment && segment.t.trim())) {
      setError(m(message('wiki.edit.empty', {})));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await writeWiki('PUT', `blocks/${encodeURIComponent(paragraph.id)}`, {
        requestId: requestId.current,
        version: paragraph.version,
        segments,
      });
      onSaved();
    } catch (err) {
      setError(
        err instanceof WikiWriteError && err.status === 409
          ? m(message('wiki.edit.stale', {}))
          : m(message('wiki.edit.failed', {})),
      );
      requestId.current = wikiRequestId();
    } finally {
      setBusy(false);
    }
  };

  const openAdd = () => {
    setError(null);
    if (mode === 'plain') {
      const start = area.current?.selectionStart ?? 0;
      const end = area.current?.selectionEnd ?? 0;
      const quote = plain.slice(start, end).trim();
      if (!quote) {
        setError(m(message('wiki.add.noSelection', {})));
        return;
      }
      setAdding({ quote, plainAt: end });
      return;
    }
    guard(() => {
      const selection = window.getSelection();
      const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
      const quote = range && box.current?.contains(range.startContainer) ? selectedWords(range) : '';
      if (!range || !quote) {
        setError(m(message('wiki.add.noSelection', {})));
        return;
      }
      savedRange.current = range.cloneRange();
      setAdding({ quote, plainAt: null });
    });
  };

  const placeCitation = (citation: WikiCitationSummary) => {
    setAdded((list) => [...list, citation]);
    const at = adding?.plainAt ?? null;
    setAdding(null);
    if (mode === 'plain' && at !== null) {
      setPlain((text) => `${text.slice(0, at)}[${citation.number}]${text.slice(at)}`);
      return;
    }
    guard(() => {
      const range = savedRange.current;
      if (!range || !box.current) return;
      range.collapse(false);
      const marker = markerFor(citation);
      range.insertNode(marker);
      box.current.focus();
      caretAfter(marker);
      tidyMarkers();
    });
  };

  return (
    <div className="flex flex-col gap-[8px]" data-wiki-editor={mode}>
      {mode === 'rich' ? (
        <div
          ref={box}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="false"
          aria-label={m(message('wiki.edit.label', {}))}
          spellCheck
          onPaste={onPaste}
          onKeyDown={onKeyDown}
          onDragStart={onDragStart}
          onDragEnd={endDrag}
          onDragOver={(event) => event.preventDefault()}
          onDrop={onDrop}
          onInput={onInput}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
            guard(tidyMarkers);
          }}
          className="whitespace-pre-wrap break-words rounded-sm bg-surface px-[14px] py-[10px] text-[15px] leading-[28px] text-text shadow-[inset_0_0_0_2px_var(--accent)] outline-none"
        />
      ) : (
        <TextArea
          ref={area}
          value={plain}
          rows={4}
          aria-label={m(message('wiki.edit.label', {}))}
          onChange={(event) => setPlain(event.target.value.replace(/[\r\n]+/g, ' '))}
          className="text-[15px] leading-[28px]"
          wrapperClassName="shadow-[inset_0_0_0_2px_var(--accent)]"
        />
      )}
      {error ? (
        <p role="alert" className="text-[12px] leading-[18px] text-danger-text">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-[12px]">
        <Button variant="secondary" disabled={busy} onMouseDown={(event) => event.preventDefault()} onClick={openAdd}>
          {m(message('wiki.edit.addCitation', {}))}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          {m(message('wiki.edit.cancel', {}))}
        </Button>
        <Button variant="primary" busy={busy} onClick={() => void save()}>
          {m(message('wiki.edit.save', {}))}
        </Button>
      </div>
      {adding ? (
        <AddCitation page={page} quote={adding.quote} onCancel={() => setAdding(null)} onAdd={placeCitation} />
      ) : null}
    </div>
  );
}
