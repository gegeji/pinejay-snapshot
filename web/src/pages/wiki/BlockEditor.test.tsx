import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

import { __resetQueryCacheForTest } from '../../lib/queryCache';
import type { WikiPageBoardView, WikiParagraphView } from '../../hooks/useWiki';
import { BlockEditor } from './BlockEditor';
import { ChangeLog } from './ChangeLog';
import {
  paragraphSegments,
  plainText,
  segmentsFromPlain,
  serializeEditor,
  fillEditor,
  markerElement,
} from './editorModel';

const cite = (id: string, number: number, kind = 'library', title = 'Invented article') => ({
  id,
  number,
  kind: kind as 'library',
  title,
  status: 'valid' as const,
  at: null,
});

const PARAGRAPH: WikiParagraphView = {
  id: 'blk_1',
  version: 3,
  handEdited: false,
  segments: [
    { text: '玻璃蛙睡觉时把红细胞藏进肝脏。' },
    { citation: cite('cit_1', 1) },
    { citation: cite('cit_1b', 1) },
    { text: '这种做法少见。' },
    { citation: cite('cit_2', 2, 'unsourced', '一般知识') },
  ],
};

const PAGE = {
  id: 'pg_frog',
  title: '玻璃蛙',
  subtitle: null,
  version: 4,
  backfilled: false,
  createdAt: '2026-11-14T08:00:00.000Z',
  updatedAt: '2026-11-14T08:00:00.000Z',
  changeCount: 1,
  sections: [{ id: 'sec_lead', heading: null, version: 2, paragraphs: [PARAGRAPH] }],
  questions: [],
  citations: [cite('cit_1', 1), cite('cit_2', 2, 'unsourced', '一般知识')],
  allCitations: [cite('cit_1', 1), cite('cit_1b', 1), cite('cit_2', 2, 'unsourced', '一般知识')],
  related: [],
  sidebar: { talked: 0, mentions: [], neighborhood: [] },
} as unknown as WikiPageBoardView;

let requests: { method: string; url: string; body: Record<string, unknown> }[] = [];
let answer: (url: string, method: string) => { status: number; body: unknown } = () => ({ status: 200, body: {} });

beforeEach(() => {
  requests = [];
  answer = () => ({ status: 200, body: { blockId: 'blk_1', version: 4 } });
  globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'GET')
      requests.push({ method, url, body: JSON.parse(String(init!.body)) as Record<string, unknown> });
    const { status, body } = answer(url, method);
    return Promise.resolve({ ok: status < 400, status, json: async () => body } as Response);
  }) as typeof fetch;
  // jsdom has no contenteditable support of its own; the rich box only needs the flag.
  Object.defineProperty(HTMLElement.prototype, 'isContentEditable', { configurable: true, get: () => true });
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetQueryCacheForTest();
  delete (HTMLElement.prototype as { isContentEditable?: boolean }).isContentEditable;
  delete (document as { caretRangeFromPoint?: unknown }).caretRangeFromPoint;
});

function editor(props: Partial<Parameters<typeof BlockEditor>[0]> = {}) {
  const onSaved = vi.fn();
  const onCancel = vi.fn();
  render(
    <MemoryRouter>
      <BlockEditor page={PAGE} paragraph={PARAGRAPH} onSaved={onSaved} onCancel={onCancel} {...props} />
    </MemoryRouter>,
  );
  return { onSaved, onCancel };
}

const box = () => screen.getByRole('textbox') as HTMLElement;
const markers = () => [...box().querySelectorAll<HTMLElement>('[data-cite-id]')];

function caret(node: Node, offset: number) {
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return range;
}

async function save() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
  });
}

describe('editor model', () => {
  it('reads the plain box text back to the segments of the rich box', () => {
    const segments = paragraphSegments(PARAGRAPH);
    const root = document.createElement('div');
    fillEditor(root, segments, (id) => markerElement(document, id, '[1]', '书库原文', 'x'));
    const fromRich = serializeEditor(root);
    const shown = plainText(segments, (id) => PAGE.allCitations.find((c) => c.id === id)?.number ?? null);
    expect(shown).toBe('玻璃蛙睡觉时把红细胞藏进肝脏。[1][1]这种做法少见。[2]');
    const fromPlain = segmentsFromPlain(shown, {
      paragraph: [cite('cit_1', 1), cite('cit_1b', 1), cite('cit_2', 2)],
      added: [],
      page: PAGE.allCitations,
    });
    expect(fromPlain).toEqual(fromRich);
    expect(fromRich).toEqual(segments);
  });

  it('keeps brackets that name no citation of the paragraph or page as text', () => {
    expect(segmentsFromPlain('见 [9] 和 [a]。', { paragraph: [], added: [], page: PAGE.allCitations })).toEqual([
      { t: '见 [9] 和 [a]。' },
    ]);
  });
});

describe('the rich box', () => {
  it('saves the paragraph as segments with its version', async () => {
    const { onSaved } = editor();
    expect(markers().map((marker) => marker.getAttribute('data-cite-id'))).toEqual(['cit_1', 'cit_1b', 'cit_2']);
    box().firstChild!.textContent = '玻璃蛙睡觉时把大部分红细胞藏进肝脏。';
    await save();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe('PUT');
    expect(requests[0]!.url).toContain('/api/runtime-board/wiki/blocks/blk_1');
    expect(requests[0]!.body).toMatchObject({
      version: 3,
      segments: [
        { t: '玻璃蛙睡觉时把大部分红细胞藏进肝脏。' },
        { c: 'cit_1' },
        { c: 'cit_1b' },
        { t: '这种做法少见。' },
        { c: 'cit_2' },
      ],
    });
    expect(onSaved).toHaveBeenCalled();
  });

  it('pastes formatted text as plain text only', async () => {
    editor();
    const last = box().lastChild!;
    caret(last, 0);
    const text = box().childNodes[3]!;
    caret(text, 0);
    fireEvent.paste(box(), {
      clipboardData: {
        getData: (type: string) => (type === 'text/plain' ? '新句子\n第二行' : '<b data-cite-id="cit_x">新句子</b>'),
      },
    });
    expect(box().innerHTML).not.toContain('<b data-cite-id="cit_x"');
    await save();
    expect(requests[0]!.body.segments).toEqual([
      { t: '玻璃蛙睡觉时把红细胞藏进肝脏。' },
      { c: 'cit_1' },
      { c: 'cit_1b' },
      { t: '新句子 第二行这种做法少见。' },
      { c: 'cit_2' },
    ]);
  });

  it('deletes a marker as a whole and moves text typed into it out', async () => {
    editor();
    caret(box(), 3);
    fireEvent.keyDown(box(), { key: 'Backspace' });
    expect(markers().map((marker) => marker.getAttribute('data-cite-id'))).toEqual(['cit_1', 'cit_2']);
    markers()[0]!.lastChild!.textContent += '而且';
    fireEvent.input(box());
    expect(markers()[0]!.textContent).toBe('[1] 书库原文');
    expect(markers()[0]!.nextSibling!.textContent).toBe('而且');
    await save();
    expect(requests[0]!.body.segments).toEqual([
      { t: '玻璃蛙睡觉时把红细胞藏进肝脏。' },
      { c: 'cit_1' },
      { t: '而且这种做法少见。' },
      { c: 'cit_2' },
    ]);
  });

  it('moves a dragged marker after another sentence, still naming the same citation', async () => {
    editor();
    const target = box().childNodes[3]!;
    const dropAt = document.createRange();
    dropAt.setStart(target, target.textContent!.length);
    dropAt.collapse(true);
    (document as unknown as { caretRangeFromPoint?: () => Range }).caretRangeFromPoint = () => dropAt;
    const data = new Map<string, string>();
    const dataTransfer = {
      setData: (k: string, v: string) => data.set(k, v),
      getData: (k: string) => data.get(k) ?? '',
      effectAllowed: '',
    };
    fireEvent.dragStart(markers()[1]!, { dataTransfer });
    fireEvent.drop(box(), { dataTransfer, clientX: 1, clientY: 1 });
    await save();
    expect(requests[0]!.body.segments).toEqual([
      { t: '玻璃蛙睡觉时把红细胞藏进肝脏。' },
      { c: 'cit_1' },
      { t: '这种做法少见。' },
      { c: 'cit_1b' },
      { c: 'cit_2' },
    ]);
  });

  it('leaves the box alone while an input method composes, and tidies it when composition ends', async () => {
    editor();
    fireEvent.compositionStart(box());
    markers()[0]!.lastChild!.textContent += 'yi';
    fireEvent.input(box());
    caret(box(), 2);
    fireEvent.keyDown(box(), { key: 'Backspace', keyCode: 229 });
    expect(markers()).toHaveLength(3);
    expect(markers()[0]!.textContent).toBe('[1] 书库原文yi');
    markers()[0]!.lastChild!.textContent = ' 书库原文一';
    fireEvent.compositionEnd(box());
    expect(markers()[0]!.textContent).toBe('[1] 书库原文');
    const moved = markers()[0]!.nextSibling!;
    expect(moved.textContent).toBe('一');
    const range = window.getSelection()!.getRangeAt(0);
    expect(range.startContainer === box() ? box().childNodes[range.startOffset - 1] : range.startContainer).toBe(moved);
    await save();
    expect(requests[0]!.body.segments).toEqual([
      { t: '玻璃蛙睡觉时把红细胞藏进肝脏。' },
      { c: 'cit_1' },
      { t: '一' },
      { c: 'cit_1b' },
      { t: '这种做法少见。' },
      { c: 'cit_2' },
    ]);
  });

  it('shows a refused stale save and keeps the editor open', async () => {
    answer = () => ({ status: 409, body: { error: 'stale-version' } });
    const { onSaved } = editor();
    await save();
    expect(screen.getByRole('alert').textContent).toContain('这一段在这期间改过了');
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe('the plain box', () => {
  it('saves the same segments as the rich box, citations written [n]', async () => {
    editor({ plainOnly: true });
    const area = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(area.value).toBe('玻璃蛙睡觉时把红细胞藏进肝脏。[1][1]这种做法少见。[2]');
    await save();
    expect(requests[0]!.body.segments).toEqual(paragraphSegments(PARAGRAPH));
  });

  it('adds a source after the selected sentence, and cancel only closes the dialog', async () => {
    editor({ plainOnly: true });
    const area = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: '玻璃蛙睡觉时把红细胞藏进肝脏。[1][1]这种做法少见。[2]新句子。' } });
    area.setSelectionRange(area.value.length - 4, area.value.length);
    fireEvent.click(screen.getByRole('button', { name: '加出处' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-label')).toBe('给“新句子。”加出处');
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(requests).toHaveLength(0);
    await save();
    expect(requests[0]!.body.segments).toEqual([...paragraphSegments(PARAGRAPH), { t: '新句子。' }]);
  });

  it('adds a source already on the page', async () => {
    editor({ plainOnly: true });
    const area = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: `${area.value}新句子。` } });
    area.setSelectionRange(area.value.length - 4, area.value.length);
    fireEvent.click(screen.getByRole('button', { name: '加出处' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getAllByRole('radio')[0]!);
    fireEvent.click(within(dialog).getByRole('button', { name: '添加' }));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value.endsWith('新句子。[1]')).toBe(true);
    await save();
    expect(requests[0]!.body.segments).toEqual([...paragraphSegments(PARAGRAPH), { t: '新句子。' }, { c: 'cit_1' }]);
  });
});

describe('the change list', () => {
  const CHANGES = {
    changes: [
      {
        id: 'chg_2',
        at: '2026-11-15T08:00:00.000Z',
        sectionId: 'sec_2',
        section: '机制',
        lead: false,
        summary: '补充了时间',
        because: { kind: 'suggestion', comment: '写清楚要多久' },
        before: '血液回流后身体重新变红。[3]',
        after: '血液回流后身体重新变红。[3]醒来几分钟内就会变红。[3]',
        sectionVersion: 2,
        revertible: true,
      },
      {
        id: 'chg_1',
        at: '2026-11-14T08:00:00.000Z',
        sectionId: null,
        section: null,
        lead: false,
        summary: '玻璃蛙',
        because: { kind: 'agreed', topic: null },
        before: null,
        after: null,
        sectionVersion: null,
        revertible: false,
      },
    ],
  };

  it('lists changes by section, opens one side by side and reverts it', async () => {
    answer = (_url, method) =>
      method === 'GET' ? { status: 200, body: CHANGES } : { status: 200, body: { changeId: 'chg_3' } };
    const onReverted = vi.fn();
    render(
      <MemoryRouter>
        <ChangeLog pageId="pg_frog" onClose={() => undefined} onReverted={onReverted} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('机制')).toBeTruthy();
    expect(screen.getByText('整页')).toBeTruthy();
    expect(screen.getByText('建立页面。')).toBeTruthy();
    expect(screen.getByText('起因：你的意见“写清楚要多久”。')).toBeTruthy();
    fireEvent.click(screen.getByText('机制'));
    expect(screen.getByText('改前')).toBeTruthy();
    expect(screen.getByText('醒来几分钟内就会变红。[3]').className).toContain('text-positive');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '退回改前' }));
    });
    expect(requests).toEqual([
      {
        method: 'POST',
        url: '/api/runtime-board/wiki/changes/chg_2/revert',
        body: expect.objectContaining({ sectionVersion: 2 }),
      },
    ]);
    expect(onReverted).toHaveBeenCalled();
  });
});
