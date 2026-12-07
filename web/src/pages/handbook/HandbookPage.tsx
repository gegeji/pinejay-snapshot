import { ApiError } from '../../lib/apiError';
import { textLinkClass } from '../../components/ui/TextLink';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useTheme } from 'next-themes';
import type { Components } from 'react-markdown';
import { ChevronRight, UnfoldVertical } from 'lucide-react';

import { InlineNotice } from '../../components/ui/PageScaffold';
import { CodeBlock } from '../../components/ui/CodeBlock';
import { MarkdownText } from '../../components/ui/MarkdownText';
import { Notice } from '../../components/ui/Notice';
import { SearchField } from '../../components/ui/TextField';
import { tabClass } from '../../components/ui/TabCount';
import { Dialog, DialogCloseButton, DialogTitle } from '../../components/ui/Dialog';
import { Drawer } from '../../components/ui/Drawer';
import { useFetchJson } from '../../hooks/useFetchJson';
import { formatWhen } from '../../lib/format';
import { cn } from '../../lib/cn';
import { useLocale, useMessage } from '../../i18n';
import { message } from '../../../../src/shared/i18n/messages';
import {
  extractMermaidCaption,
  handbookMermaidThemeVariables,
  mermaidColours,
  mermaidFigureKind,
} from './mermaidTheme';
import {
  ColourLegend,
  FigureFrame,
  FigureRecords,
  FigureTables,
  FigureTimeline,
  parseFigureSpec,
} from './HandbookFigures';
import { chapterOutline, countFigures, outlineAnchorIds, type OutlineEntry } from './handbookOutline';
import { chapterNumberFromPath, FIGURE_LANGS, remarkHandbookBlocks } from './remarkHandbookBlocks';
import { remarkNormalizeCjkSoftBreaks } from './normalizeCjkSoftBreaks';
import { headingAnchorId, splitChapterTabs, type ChapterTab } from './sections';
import { buildDiffHunks, diffStats, hasChanges } from './wordDiff';
import {
  clampPan,
  fitTransform,
  inlineHeight,
  INLINE_MIN_HEIGHT,
  parseSvgSize,
  readableTransform,
  wheelZoomFactor,
  zoomAt,
  zoomTo,
  ZOOM_STEP,
  type Size,
  type Transform,
} from './diagramViewport';

type HandbookCollection = 'system' | 'learning' | 'operations';

interface HandbookChapterSummary {
  id: string;
  collection: HandbookCollection;
  slug: string;
  sectionId: string;
  order: number;
  publishedOn: string | null;
  title: string;
  summary: string | null;
  sourcePath: string;
  legacySlug: string | null;
  route: string;
}

interface HandbookChapter extends HandbookChapterSummary {
  markdown: string;
  updatedAtMs: number;
}

interface HandbookSection {
  id: string;
  title: string;
  titleMessage?: import('../../../../src/shared/i18n/messages').MessageRef;
  order: number;
  collection: HandbookCollection;
  chapters: HandbookChapterSummary[];
}

interface HandbookCatalog {
  sections: HandbookSection[];
  chapters: HandbookChapterSummary[];
}

function headingText(children: unknown): string {
  if (typeof children === 'string') return children;
  if (Array.isArray(children)) return children.map((child) => headingText(child)).join('');
  if (children && typeof children === 'object' && 'props' in children) {
    return headingText((children as { props: { children?: unknown } }).props.children);
  }
  return '';
}

let mermaidRenderSeq = 0;

function useElementSize(): [React.RefObject<HTMLDivElement | null>, Size] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const read = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

function CanvasButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="inline-flex h-6 min-w-6 items-center justify-center rounded-sm px-1.5 text-caption text-text-muted transition-colors duration-100 hover:bg-hover hover:text-text"
    >
      {children}
    </button>
  );
}

function DiagramCanvas({
  svg,
  content,
  fullscreen,
  className,
  toolbarExtra,
}: {
  svg: string;
  content: Size;
  fullscreen?: boolean;
  className?: string;
  toolbarExtra?: React.ReactNode;
}) {
  const m = useMessage();
  const [viewportRef, viewport] = useElementSize();
  const [transform, setTransform] = useState<Transform | null>(null);
  const dragRef = useRef<{ pointerId: number; offsetX: number; offsetY: number } | null>(null);
  const measured = viewport.width > 0 && viewport.height > 0;

  useEffect(() => {
    if (!measured) return;
    setTransform(fullscreen ? fitTransform(content, viewport) : readableTransform(content, viewport));
  }, [content, viewport, measured, fullscreen]);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey && !fullscreen) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const focus = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      setTransform((prev) => (prev ? zoomAt(prev, wheelZoomFactor(event.deltaY), focus, content, viewport) : prev));
    };
    // Non-passive so preventDefault actually suppresses the browser's own
    // pinch-zoom; React's synthetic wheel handler is registered passive.
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [content, viewport, fullscreen, viewportRef]);

  const zoomBy = useCallback(
    (factor: number) => setTransform((prev) => (prev ? zoomTo(prev, prev.scale * factor, content, viewport) : prev)),
    [content, viewport],
  );
  const reset = useCallback(
    () => setTransform(fullscreen ? fitTransform(content, viewport) : readableTransform(content, viewport)),
    [content, viewport, fullscreen],
  );

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !transform) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      offsetX: event.clientX - transform.x,
      offsetY: event.clientY - transform.y,
    };
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setTransform((prev) =>
      prev
        ? clampPan(
            { scale: prev.scale, x: event.clientX - drag.offsetX, y: event.clientY - drag.offsetY },
            content,
            viewport,
          )
        : prev,
    );
  };
  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
  };

  const onDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const element = viewportRef.current;
    if (!element || !transform) return;
    const rect = element.getBoundingClientRect();
    const focus = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const fitted = fitTransform(content, viewport).scale;
    const target = Math.abs(transform.scale - fitted) < 0.01 ? 1 : fitted;
    setTransform(zoomAt(transform, target / transform.scale, focus, content, viewport));
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const pan = (dx: number, dy: number) =>
      setTransform((prev) => (prev ? clampPan({ ...prev, x: prev.x + dx, y: prev.y + dy }, content, viewport) : prev));
    const step = 48;
    switch (event.key) {
      case '+':
      case '=':
        zoomBy(ZOOM_STEP);
        break;
      case '-':
      case '_':
        zoomBy(1 / ZOOM_STEP);
        break;
      case '0':
        reset();
        break;
      case 'ArrowLeft':
        pan(step, 0);
        break;
      case 'ArrowRight':
        pan(-step, 0);
        break;
      case 'ArrowUp':
        pan(0, step);
        break;
      case 'ArrowDown':
        pan(0, -step);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const percent = transform ? `${Math.round(transform.scale * 100)}%` : '-';

  return (
    <div className={cn('flex flex-col', className)}>
      <div className="mb-1.5 flex items-center justify-end gap-3">
        <div className="flex shrink-0 items-center gap-0.5">
          <CanvasButton label={m(message('handbook.diagram.zoomOut', {}))} onClick={() => zoomBy(1 / ZOOM_STEP)}>
            −
          </CanvasButton>
          <span className="min-w-10 text-center text-caption tabular-nums text-text-muted" data-diagram-zoom>
            {percent}
          </span>
          <CanvasButton label={m(message('handbook.diagram.zoomIn', {}))} onClick={() => zoomBy(ZOOM_STEP)}>
            +
          </CanvasButton>
          <CanvasButton label={m(message('handbook.diagram.fit', {}))} onClick={reset}>
            {m(message('handbook.diagram.fit', {}))}
          </CanvasButton>
          {toolbarExtra}
        </div>
      </div>
      <div
        ref={viewportRef}
        role="img"
        aria-label={m(message('handbook.diagram.canvasAria', {}))}
        tabIndex={0}
        data-diagram-canvas
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={onDoubleClick}
        onKeyDown={onKeyDown}
        className={cn(
          'relative touch-none select-none overflow-hidden rounded-md',
          'cursor-grab active:cursor-grabbing focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent',
          fullscreen ? 'min-h-0 flex-1 border border-border bg-canvas' : '',
        )}
        style={
          fullscreen
            ? undefined
            : { height: viewport.width > 0 ? inlineHeight(content, viewport.width) : INLINE_MIN_HEIGHT }
        }
      >
        <div
          className="absolute left-0 top-0 origin-top-left [&_svg]:!max-w-none [&_svg]:block [&_svg]:h-full [&_svg]:w-full"
          style={{
            width: content.width,
            height: content.height,
            transform: `translate(${transform?.x ?? 0}px, ${transform?.y ?? 0}px) scale(${transform?.scale ?? 1})`,
            opacity: transform ? 1 : 0,
          }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>
  );
}

function MermaidBlock({ source, number }: { source: string; number: string | null }) {
  const m = useMessage();
  const { resolvedTheme } = useTheme();
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const idRef = useRef(`handbook-mmd-${(mermaidRenderSeq += 1)}`);
  const { code, caption, source: codePath } = extractMermaidCaption(source);
  const content = useMemo(() => (svg ? parseSvgSize(svg) : null), [svg]);
  const figureTitle = caption ?? m(message('handbook.diagram.figure', {}));

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const mermaid = (await import('mermaid')).default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: 'base',
          themeVariables: handbookMermaidThemeVariables(),
        });
        const rendered = await mermaid.render(`${idRef.current}-${resolvedTheme}`, code);
        if (!cancelled) {
          setSvg(rendered.svg);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, resolvedTheme]);

  if (error) {
    return (
      <div className="rounded-md bg-warning-soft px-4 py-3 text-caption text-text">
        {m(message('handbook.diagram.renderFailed', {}))}
        <details>
          <summary>{m(message('handbook.diagram.mermaidDiagnostics', {}))}</summary>
          <pre>{error}</pre>
        </details>
        <pre className="mt-2 overflow-x-auto text-[13px] text-text-muted">{code}</pre>
      </div>
    );
  }

  return (
    <FigureFrame
      number={number}
      kind={mermaidFigureKind(code)}
      caption={caption}
      source={codePath}
      legend={<ColourLegend colours={mermaidColours(code)} />}
    >
      {svg && content ? (
        <>
          <DiagramCanvas
            svg={svg}
            content={content}
            toolbarExtra={
              <CanvasButton label={m(message('handbook.diagram.fullscreen', {}))} onClick={() => setFullscreen(true)}>
                {m(message('handbook.diagram.fullscreen', {}))}
              </CanvasButton>
            }
          />
          <Dialog open={fullscreen} onClose={() => setFullscreen(false)} placement="fullscreen" ariaLabel={figureTitle}>
            <header className="mb-2 flex items-center justify-between gap-4">
              <DialogTitle className="truncate text-body font-semibold">{figureTitle}</DialogTitle>
              <DialogCloseButton label={m(message('handbook.diagram.close', {}))} />
            </header>
            <DiagramCanvas svg={svg} content={content} fullscreen className="min-h-0 flex-1" />
          </Dialog>
        </>
      ) : svg ? (
        <div className="overflow-x-auto [&_svg]:mx-auto [&_svg]:max-w-full" dangerouslySetInnerHTML={{ __html: svg }} />
      ) : (
        <div className="text-caption text-text-muted">{m(message('handbook.diagram.loading', {}))}</div>
      )}
    </FigureFrame>
  );
}

function YamlFigure({ lang, source, number }: { lang: string; source: string; number: string | null }) {
  const m = useMessage();
  const parsed = useMemo(() => {
    try {
      return { spec: parseFigureSpec(source), error: null };
    } catch (err) {
      return {
        spec: null,
        error: err instanceof Error ? err.message : String(err),
        failure:
          typeof err === 'object' && err !== null && 'failure' in err
            ? productFailure('handbook_figure_mapping_invalid', {})
            : null,
      };
    }
  }, [source]);
  if (!parsed.spec) {
    return (
      <div className="rounded-md bg-warning-soft px-4 py-3 text-caption text-text">
        {parsed.failure ? m(parsed.failure.message) : m(message('handbook.diagram.renderFailed', {}))}
        {!parsed.failure ? (
          <details>
            <summary>{m(message('handbook.diagram.yamlDiagnostics', {}))}</summary>
            <pre>{parsed.error}</pre>
          </details>
        ) : null}
        <pre className="mt-2 overflow-x-auto text-[13px] text-text-muted">{source}</pre>
      </div>
    );
  }
  if (lang === 'figure-tables') return <FigureTables spec={parsed.spec} number={number} />;
  if (lang === 'figure-records') return <FigureRecords spec={parsed.spec} number={number} />;
  return <FigureTimeline spec={parsed.spec} number={number} />;
}

interface HastText {
  type: string;
  value?: string;
}

interface HastCodeNode {
  tagName?: string;
  properties?: { className?: string[] } & Record<string, unknown>;
  children?: HastText[];
}

function extractFence(node: unknown): { lang: string | null; text: string; figureNumber: string | null } {
  const codeEl = ((node as { children?: HastCodeNode[] })?.children ?? []).find((child) => child.tagName === 'code');
  const classNames = codeEl?.properties?.className ?? [];
  const lang = classNames.find((name) => name.startsWith('language-'))?.slice('language-'.length) ?? null;
  const text = (codeEl?.children ?? [])
    .filter((child) => child.type === 'text')
    .map((child) => child.value ?? '')
    .join('');
  const figure = codeEl?.properties?.['data-figure-number'] ?? codeEl?.properties?.dataFigureNumber;
  return { lang, text: text.replace(/\n$/, ''), figureNumber: typeof figure === 'string' ? figure : null };
}

function Callout({ kind, children }: { kind: string; children: React.ReactNode }) {
  const m = useMessage();
  const warning = kind === 'warning';
  const label = warning ? m(message('handbook.callout.warning', {})) : m(message('handbook.callout.tip', {}));
  return (
    <Notice
      tone={warning ? 'warn' : 'info'}
      data-callout={warning ? 'warning' : 'tip'}
      className="handbook-callout !px-[12px] !py-[10px]"
    >
      <div className="text-[15px] leading-[26px] [&>p:first-of-type]:inline [&>p]:m-0 [&>p+p]:mt-[8px] [&>p+p]:block">
        <span className="mr-[6px] font-semibold">{label}</span>
        {children}
      </div>
    </Notice>
  );
}

interface ChapterHeading {
  number: number | null;
  lead: string | null;
}

function readingComponents(heading: ChapterHeading): Components {
  return {
    h1: ({ children }) => {
      const text = headingText(children);
      return (
        <header className="flex flex-col gap-[4px]">
          {heading.number !== null ? <HandbookChapterLabel number={heading.number} /> : null}
          <h1 id={headingAnchorId(text)} className="m-0 text-[23px] font-semibold leading-[32px] text-text">
            {children}
          </h1>
          {heading.lead ? (
            <p className="m-0 pt-[12px] text-[15px] leading-[28px] text-text-secondary">{heading.lead}</p>
          ) : null}
        </header>
      );
    },
    h2: ({ node, children }) => {
      const text = headingText(children);
      const number = (node?.properties as Record<string, unknown> | undefined)?.['data-section-number'];
      return (
        <h2 id={headingAnchorId(text)} className="m-0 text-[19px] font-semibold leading-[28px] text-text">
          {typeof number === 'string' ? (
            <span aria-hidden className="handbook-section-number text-[15px]">
              {number}
            </span>
          ) : null}
          {children}
        </h2>
      );
    },
    h3: ({ children }) => {
      const text = headingText(children);
      return (
        <h3 id={headingAnchorId(text)} className="m-0 text-[17px] font-semibold leading-[26px] text-text">
          {children}
        </h3>
      );
    },
    p: ({ children }) => <p className="m-0">{children}</p>,
    div: ({ node: _node, ...props }) => <div {...props} />,
    ul: ({ node: _node, children, ...props }) => (
      <ul {...props} className="handbook-ul m-0">
        {children}
      </ul>
    ),
    ol: ({ node: _node, children, ...props }) => (
      <ol {...props} className="handbook-ol m-0">
        {children}
      </ol>
    ),
    blockquote: ({ node, children }) => {
      const kind = (node?.properties as Record<string, unknown> | undefined)?.['data-callout'];
      if (typeof kind === 'string') return <Callout kind={kind}>{children}</Callout>;
      return <blockquote className="handbook-quote m-0">{children}</blockquote>;
    },
    hr: () => <span aria-hidden className="block h-2" />,
    pre: ({ node }) => {
      const { lang, text, figureNumber } = extractFence(node);
      if (lang === 'mermaid') return <MermaidBlock source={text} number={figureNumber} />;
      if (lang && FIGURE_LANGS.has(lang)) return <YamlFigure lang={lang} source={text} number={figureNumber} />;
      return <CodeBlock label={lang ?? undefined}>{text}</CodeBlock>;
    },
    img: ({ src, alt }) => <img src={src} alt={alt ?? ''} className="max-w-full" />,
  };
}

function HandbookChapterLabel({ number }: { number: number }) {
  const m = useMessage();
  return (
    <span className="text-[13px] leading-[18px] text-text-muted">
      {m(message('handbook.chapterNumber', { n: String(number).padStart(2, '0') }))}
    </span>
  );
}

function normalizeRepositoryPath(sourcePath: string, target: string): string | null {
  const pathOnly = target.split(/[?#]/, 1)[0];
  if (!pathOnly) return null;
  const segments = pathOnly.startsWith('/') ? [] : sourcePath.split('/').slice(0, -1);
  for (const segment of pathOnly.replace(/^\/+/, '').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return segments.join('/');
}

function targetHash(target: string): string {
  const hashIndex = target.indexOf('#');
  return hashIndex === -1 ? '' : target.slice(hashIndex);
}

function markdownComponentsFor(
  sourcePath: string,
  catalog: readonly HandbookChapterSummary[],
  heading: ChapterHeading,
): Components {
  return {
    ...readingComponents(heading),
    a: ({ href, children }) => {
      const target = href ?? '';
      if (target.startsWith('#')) {
        return (
          <a href={target} className={textLinkClass('inline')}>
            {children}
          </a>
        );
      }
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) {
        return (
          <a href={target} target="_blank" rel="noreferrer" className={textLinkClass('inline')}>
            {children}
          </a>
        );
      }

      const resolvedPath = normalizeRepositoryPath(sourcePath, target);
      const chapter = resolvedPath ? catalog.find((entry) => entry.sourcePath === resolvedPath) : null;
      if (chapter) {
        return (
          <Link to={`${chapter.route}${targetHash(target)}`} className={textLinkClass('inline')}>
            {children}
          </Link>
        );
      }

      const displayPath = resolvedPath ? `${resolvedPath}${targetHash(target)}` : target;
      return (
        <span
          className="inline-flex max-w-full flex-wrap items-baseline gap-x-1 text-text-muted"
          data-repo-path={displayPath}
        >
          <span>{children}</span>
          <code className="select-all rounded-sm bg-surface px-1 py-0.5 font-mono text-[0.8em] text-text-muted">
            {displayPath}
          </code>
        </span>
      );
    },
  };
}

function ChapterBody({
  markdown,
  components,
  chapterNumber,
  figureStart = 0,
}: {
  markdown: string;
  components: Components;
  chapterNumber: number | null;
  figureStart?: number;
}) {
  const remarkPlugins = useMemo(
    () => [[remarkHandbookBlocks, { chapterNumber, figureStart }] as const, remarkNormalizeCjkSoftBreaks],
    [chapterNumber, figureStart],
  );
  return (
    <MarkdownText remarkPlugins={remarkPlugins as never} components={components}>
      {markdown}
    </MarkdownText>
  );
}

interface HandbookVersion {
  commit: string;
  date: string;
  subject: string;
  isSync: boolean;
}

interface HandbookDiffSource {
  slug: string;
  base: { commit: string; date: string; subject: string; markdown: string };
  current: { markdown: string };
}

function ContextBlock({ text }: { text: string }) {
  const m = useMessage();
  const [expanded, setExpanded] = useState(false);
  const lines = text.replace(/\n$/, '').split('\n');
  if (expanded || lines.length <= 5) {
    return <div className="whitespace-pre-wrap text-text-muted">{text.replace(/\n$/, '')}</div>;
  }
  return (
    <div className="whitespace-pre-wrap text-text-muted">
      {lines.slice(0, 2).join('\n')}
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="my-1 flex w-full items-center justify-center gap-[6px] rounded-full bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] py-1 text-center text-caption text-text-muted transition-colors duration-100 hover:text-text"
      >
        <UnfoldVertical size={14} aria-hidden />
        {m(message('handbook.diff.expandContext', { n: lines.length - 4 }))}
      </button>
      {lines.slice(-2).join('\n')}
    </div>
  );
}

function ChapterDiff({ collection, slug }: { collection: HandbookCollection; slug: string }) {
  const locale = useLocale();
  const m = useMessage();
  const documentEndpoint = `/api/runtime-board/handbook/documents/${encodeURIComponent(collection)}/${encodeURIComponent(slug)}`;
  const versions = useFetchJson<{ versions: HandbookVersion[] }>(`${documentEndpoint}/versions`, { reset: true });
  const [base, setBase] = useState('');
  const diff = useFetchJson<HandbookDiffSource>(
    `${documentEndpoint}/diff${base ? `?base=${encodeURIComponent(base)}` : ''}`,
    { reset: true },
  );
  const hunks = useMemo(
    () => (diff.data ? buildDiffHunks(diff.data.base.markdown, diff.data.current.markdown) : null),
    [diff.data],
  );
  const stats = useMemo(() => (hunks ? diffStats(hunks) : null), [hunks]);
  const versionRows = versions.data?.versions ?? [];

  return (
    <div data-handbook-diff>
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-3 py-2.5">
        <label className="text-caption text-text-muted" htmlFor="handbook-diff-base">
          {m(message('handbook.diffBaseline', {}))}
        </label>
        <select
          id="handbook-diff-base"
          value={base || diff.data?.base.commit || ''}
          onChange={(event) => setBase(event.target.value)}
          className="min-w-0 max-w-[420px] rounded-sm border border-border bg-surface px-2 py-1 text-caption text-text"
        >
          {versionRows.map((version) => (
            <option key={version.commit} value={version.commit}>
              {[
                version.commit.slice(0, 8),
                formatWhen(version.date, new Date(), locale),
                version.isSync ? m(message('handbook.diff.weeklySync', {})) : null,
                version.subject.slice(0, 48),
              ]
                .filter(Boolean)
                .join('  ')}
            </option>
          ))}
        </select>
        {stats ? (
          <span className="text-caption">
            <span className="hb-diff-ins rounded-sm px-1">
              {m(message('handbook.diff.addedWords', { n: stats.addedWords }))}
            </span>{' '}
            <span className="hb-diff-del rounded-sm px-1">
              {m(message('handbook.diff.deletedWords', { n: stats.deletedWords }))}
            </span>
          </span>
        ) : null}
      </div>
      {versions.error ? (
        <InlineNotice tone="error">
          {m(
            message('handbook.diffVersionsFailed', {
              error: m(
                (versions.error instanceof ApiError
                  ? versions.error.failure
                  : productFailure('handbook_read_failed', {})
                ).message,
              ),
            }),
          )}
        </InlineNotice>
      ) : null}
      {!versions.loading && !versions.error && versionRows.length === 0 ? (
        <InlineNotice>{m(message('handbook.diffEmptyHistory', {}))}</InlineNotice>
      ) : null}
      {diff.loading ? (
        <div className="py-8 text-caption text-text-muted">{m(message('handbook.diffLoading', {}))}</div>
      ) : null}
      {diff.error ? (
        <InlineNotice tone="error">
          {m(
            message('handbook.diffFailed', {
              error: m(
                (diff.error instanceof ApiError ? diff.error.failure : productFailure('handbook_read_failed', {}))
                  .message,
              ),
            }),
          )}
        </InlineNotice>
      ) : null}
      {hunks ? (
        hasChanges(hunks) ? (
          <div className="whitespace-pre-wrap break-words text-body leading-relaxed text-text">
            {hunks.map((hunk, index) =>
              hunk.kind === 'context' ? (
                <ContextBlock key={index} text={hunk.text} />
              ) : (
                <div key={index} className="my-0.5">
                  {hunk.segments.map((segment, segmentIndex) =>
                    segment.kind === 'same' ? (
                      <span key={segmentIndex}>{segment.text}</span>
                    ) : segment.kind === 'add' ? (
                      <ins key={segmentIndex} className="hb-diff-ins">
                        {segment.text}
                      </ins>
                    ) : (
                      <del key={segmentIndex} className="hb-diff-del">
                        {segment.text}
                      </del>
                    ),
                  )}
                </div>
              ),
            )}
          </div>
        ) : (
          <InlineNotice>{m(message('handbook.diffNoChanges', {}))}</InlineNotice>
        )
      ) : null}
    </div>
  );
}

function sectionTitle(section: HandbookSection, m: ReturnType<typeof useMessage>): string {
  return section.titleMessage ? m(section.titleMessage) : section.title;
}

function CollectionNavigation({
  sections,
  active,
  idPrefix,
  onNavigate,
  expandAll = false,
}: {
  sections: readonly HandbookSection[];
  active: HandbookChapterSummary | null;
  idPrefix: string;
  onNavigate?: () => void;
  expandAll?: boolean;
}) {
  const m = useMessage();
  const [openSectionId, setOpenSectionId] = useState<string | null>(active?.sectionId ?? null);
  useEffect(() => {
    if (active) setOpenSectionId(active.sectionId);
  }, [active?.id, active?.sectionId]);
  return (
    <div className="flex flex-col gap-[2px]">
      {sections.map((section) => {
        const contentId = `${idPrefix}-${section.id.replace(/[^a-z0-9_-]/gi, '-')}`;
        const open = expandAll || section.id === openSectionId;
        const currentSection = section.id === active?.sectionId;
        return (
          <section key={section.id}>
            <button
              type="button"
              aria-expanded={open}
              aria-controls={contentId}
              onClick={() => {
                if (!expandAll) setOpenSectionId(open ? null : section.id);
              }}
              className={cn(
                'flex w-full items-baseline justify-between px-[8px] py-[8px] text-left text-[13px] leading-[18px]',
                currentSection ? 'font-semibold text-text' : 'font-normal text-text-secondary',
              )}
            >
              <span className="min-w-0 flex-1">{sectionTitle(section, m)}</span>
              <span className="text-[12px] font-normal leading-[16px] tabular-nums text-text-muted">
                {section.chapters.length}
              </span>
            </button>
            {open ? (
              <div id={contentId} className="flex flex-col gap-[2px] pl-[12px]">
                {section.chapters.map((entry) => {
                  const current = entry.id === active?.id;
                  const number = entry.collection === 'system' ? chapterNumberFromPath(entry.sourcePath) : null;
                  return (
                    <Link
                      key={entry.id}
                      to={entry.route}
                      onClick={onNavigate}
                      aria-current={current ? 'page' : undefined}
                      className={cn(
                        'flex items-start gap-[8px] rounded-sm px-[8px] py-[6px] text-[13px] leading-[18px] transition-colors',
                        current
                          ? 'bg-item-current font-semibold text-text'
                          : 'text-text-secondary hover:bg-hover hover:text-text',
                      )}
                    >
                      {number !== null ? (
                        <span
                          aria-hidden
                          className="w-[20px] shrink-0 text-[12px] font-normal tabular-nums text-text-muted"
                        >
                          {String(number).padStart(2, '0')}
                        </span>
                      ) : null}
                      {entry.collection === 'learning' && entry.publishedOn ? (
                        <time
                          dateTime={entry.publishedOn}
                          className={cn(
                            'mt-px shrink-0 font-mono text-[11px] tabular-nums',
                            current ? 'text-text' : 'text-text-muted',
                          )}
                        >
                          {entry.publishedOn}
                        </time>
                      ) : null}
                      <span className="min-w-0">{entry.title}</span>
                    </Link>
                  );
                })}
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

function HandbookSearchResults({
  sections,
  query,
  active,
  onNavigate,
  onClear,
  className,
}: {
  sections: readonly HandbookSection[];
  query: string;
  active: HandbookChapterSummary | null;
  onNavigate?: () => void;
  onClear: () => void;
  className?: string;
}) {
  const m = useMessage();
  const count = sections.reduce((total, section) => total + section.chapters.length, 0);
  return (
    <div
      data-handbook-search-results
      data-result-count={count}
      className={cn('rounded-md border border-border bg-surface p-3', className)}
      aria-live="polite"
    >
      <div className="mb-2 flex items-baseline gap-2">
        <h2 className="text-[12px] font-semibold uppercase tracking-[0.08em] text-text-secondary">
          {m(message('handbook.searchResults', {}))}
        </h2>
        <span className="ml-auto text-caption tabular-nums text-text-muted">
          {m(message('handbook.searchCount', { n: count }))}
        </span>
      </div>
      {count === 0 ? (
        <div className="rounded-md bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-3 py-4 text-body text-text-muted">
          <p>{m(message('handbook.searchEmpty', { query }))}</p>
          <button type="button" onClick={onClear} className="mt-2 min-h-10 text-accent-text active:scale-[0.96]">
            {m(message('handbook.clearSearch', {}))}
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {sections.map((section) => (
            <section key={section.id}>
              <h3 className="px-2 text-caption text-text-muted">{sectionTitle(section, m)}</h3>
              <div className="mt-1 space-y-1">
                {section.chapters.map((entry) => (
                  <Link
                    key={entry.id}
                    to={entry.route}
                    onClick={onNavigate}
                    aria-current={entry.id === active?.id ? 'page' : undefined}
                    className={cn(
                      'block px-3 py-2 text-body outline-none focus-visible:ring-2 focus-visible:ring-accent active:scale-[0.99]',
                      entry.id === active?.id
                        ? 'bg-accent-soft font-medium text-text'
                        : 'bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] text-text-muted hover:bg-hover hover:text-text',
                    )}
                  >
                    <span className="block">{entry.title}</span>
                    {entry.summary ? (
                      <span className="mt-0.5 block text-caption text-text-muted">{entry.summary}</span>
                    ) : null}
                  </Link>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function MobileDirectoryBar({
  active,
  section,
  onOpen,
}: {
  active: HandbookChapterSummary | null;
  section: HandbookSection | null;
  onOpen: () => void;
}) {
  const m = useMessage();
  if (!active) return null;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-haspopup="dialog"
      aria-label={m(message('handbook.openDirectory', { title: active.title }))}
      className="flex min-h-12 w-full items-center gap-[12px] rounded-md bg-surface px-[12px] py-[8px] text-left shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-hover lg:hidden"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[12px] text-text-muted">
          {section ? sectionTitle(section, m) : m(message('handbook.mobileDirectory', {}))}
        </span>
        <span className="block truncate text-row text-text">
          {active.collection === 'system' && chapterNumberFromPath(active.sourcePath) !== null ? (
            <span aria-hidden className="mr-[6px] tabular-nums text-text-muted">
              {String(chapterNumberFromPath(active.sourcePath)).padStart(2, '0')}
            </span>
          ) : null}
          {active.title}
        </span>
      </span>
      {active.collection === 'learning' && active.publishedOn ? (
        <time dateTime={active.publishedOn} className="font-mono text-[11px] tabular-nums text-text-muted">
          {active.publishedOn}
        </time>
      ) : null}
      <span className="shrink-0 text-caption text-text-muted">{m(message('handbook.directory', {}))}</span>
      <ChevronRight size={14} aria-hidden className="shrink-0 text-text-muted" />
    </button>
  );
}

const ANCHOR_TOP_GAP = 24;

function scrollContainerOf(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) return node;
  }
  return (document.scrollingElement as HTMLElement | null) ?? null;
}

function ChapterOutline({ entries }: { entries: OutlineEntry[] }) {
  const m = useMessage();
  const [current, setCurrent] = useState<{ section: string | null; sub: string | null }>({ section: null, sub: null });

  useEffect(() => {
    const ids = entries.flatMap((entry) => [entry.id, ...entry.children.map((child) => child.id)]);
    const parentOf = new Map<string, string>();
    for (const entry of entries) for (const child of entry.children) parentOf.set(child.id, entry.id);
    const elements = ids
      .map((id) => document.getElementById(id))
      .filter((element): element is HTMLElement => element !== null);
    if (elements.length === 0) return;
    const update = () => {
      let reading: HTMLElement | null = null;
      for (const element of elements) {
        if (element.getBoundingClientRect().top <= window.innerHeight / 3) reading = element;
      }
      const id = reading?.id ?? null;
      const section = id ? (parentOf.get(id) ?? id) : null;
      setCurrent({ section, sub: id && parentOf.has(id) ? id : null });
    };
    update();
    document.addEventListener('scroll', update, { passive: true, capture: true });
    return () => document.removeEventListener('scroll', update, { capture: true });
  }, [entries]);

  if (entries.length === 0) return null;
  return (
    <nav
      aria-label={m(message('handbook.outline.aria', {}))}
      className="sticky top-[32px] hidden max-h-[calc(100dvh-64px)] w-[200px] shrink-0 flex-col gap-[2px] overflow-y-auto pt-[38px] min-[1400px]:flex"
    >
      <span className="pb-[10px] text-[13px] leading-[18px] text-text-secondary">
        {m(message('handbook.outline.title', {}))}
      </span>
      {entries.map((entry) => {
        const open = current.section === entry.id;
        return (
          <div key={entry.id} className="flex flex-col gap-[2px]">
            <a
              href={`#${entry.id}`}
              aria-current={open && current.sub === null ? 'location' : undefined}
              className={cn(
                'py-[4px] text-[13px] leading-[20px] no-underline',
                open ? 'font-semibold text-text' : 'text-text-secondary hover:text-text',
              )}
            >
              {entry.number !== null ? `${entry.number} ` : ''}
              {entry.title}
            </a>
            {open
              ? entry.children.map((child) => (
                  <a
                    key={child.id}
                    href={`#${child.id}`}
                    aria-current={current.sub === child.id ? 'location' : undefined}
                    className={cn(
                      'py-[4px] pl-[14px] text-[13px] leading-[20px] no-underline',
                      current.sub === child.id ? 'font-semibold text-text' : 'text-text-muted hover:text-text',
                    )}
                  >
                    {child.title}
                  </a>
                ))
              : null}
          </div>
        );
      })}
    </nav>
  );
}

function LayerTabs({
  tabs,
  active,
  hrefFor,
  onSelect,
}: {
  tabs: readonly ChapterTab[];
  active: ChapterTab;
  hrefFor: (tab: ChapterTab) => string;
  onSelect: (tab: ChapterTab) => void;
}) {
  const m = useMessage();
  return (
    <div
      role="tablist"
      aria-label={m(message('handbook.layerTabs', {}))}
      className="flex gap-[20px] overflow-x-auto pt-[2px]"
      data-handbook-tabs
    >
      {tabs.map((tab) => {
        const selected = tab.key === active.key;
        return (
          <a
            key={tab.key}
            role="tab"
            id={`handbook-tab-${tab.key}`}
            aria-selected={selected}
            aria-controls="handbook-layer"
            href={hrefFor(tab)}
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              onSelect(tab);
            }}
            className={cn(tabClass(selected), 'no-underline')}
          >
            {tab.label}
          </a>
        );
      })}
    </div>
  );
}

function layerOfAnchor(tabs: readonly ChapterTab[], anchorIds: readonly Set<string>[], id: string): number {
  return tabs.findIndex(
    (tab, index) => anchorIds[index]?.has(id) || tab.key === id || headingAnchorId(tab.label) === id,
  );
}

export default function HandbookPage({ legacy = false }: { legacy?: boolean }) {
  const { collection, slug, legacySlug } = useParams<{
    collection: HandbookCollection;
    slug: string;
    legacySlug: string;
  }>();
  const location = useLocation();
  const navigate = useNavigate();
  const m = useMessage();
  const locale = useLocale();
  const [diffMode, setDiffMode] = useState(false);
  const [mobileDirectoryOpen, setMobileDirectoryOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  useEffect(() => {
    setDiffMode(false);
    setMobileDirectoryOpen(false);
  }, [collection, slug, legacySlug]);
  const list = useFetchJson<HandbookCatalog>('/api/runtime-board/handbook');
  const chapters = list.data?.chapters ?? [];
  const sections = list.data?.sections ?? [];
  const normalizedSearch = searchQuery.trim().toLocaleLowerCase();
  const visibleSections = useMemo(
    () =>
      normalizedSearch
        ? sections
            .map((section) => ({
              ...section,
              chapters: section.chapters.filter((chapter) =>
                [chapter.title, chapter.summary, chapter.sourcePath]
                  .filter(Boolean)
                  .some((value) => String(value).toLocaleLowerCase().includes(normalizedSearch)),
              ),
            }))
            .filter((section) => section.chapters.length > 0)
        : sections,
    [normalizedSearch, sections],
  );
  const legacyTarget = legacy
    ? (chapters.find((entry) => entry.legacySlug === legacySlug && entry.collection !== 'learning') ?? null)
    : null;
  const active = !legacy
    ? (chapters.find((entry) => entry.collection === collection && entry.slug === slug) ?? null)
    : null;
  const chapter = useFetchJson<HandbookChapter>(
    active
      ? `/api/runtime-board/handbook/documents/${encodeURIComponent(active.collection)}/${encodeURIComponent(active.slug)}`
      : null,
    { reset: true },
  );
  const activeSection = sections.find((section) => section.id === active?.sectionId) ?? null;
  const chapterSourcePath = active?.sourcePath ?? chapter.data?.sourcePath ?? '';
  const chapterNumber = active?.collection === 'system' ? chapterNumberFromPath(chapterSourcePath) : null;
  const chapterLead = chapter.data?.summary ?? active?.summary ?? null;
  const chapterMarkdownComponents = useMemo(
    () => markdownComponentsFor(chapterSourcePath, chapters, { number: chapterNumber, lead: chapterLead }),
    [chapterSourcePath, chapters, chapterNumber, chapterLead],
  );
  const articleRef = useRef<HTMLElement | null>(null);
  const tabRowRef = useRef<HTMLDivElement | null>(null);
  const loadedChapter = chapter.data ? `${chapter.data.collection}:${chapter.data.slug}` : null;
  const numbered = chapterNumber !== null;
  const layout = useMemo(() => {
    if (!chapter.data) return null;
    const { lead, tabs } = splitChapterTabs(chapter.data.markdown);
    const outlines = tabs.map((tab) => chapterOutline(tab.body, numbered));
    let figures = countFigures(lead);
    const figureStarts = tabs.map((tab) => {
      const start = figures;
      figures += countFigures(tab.body);
      return start;
    });
    return { lead, tabs, outlines, anchorIds: outlines.map(outlineAnchorIds), figureStarts };
  }, [chapter.data, numbered]);
  const tabs = layout?.tabs ?? [];
  const requestedTab = new URLSearchParams(location.search).get('tab');
  const activeTabIndex = Math.max(
    0,
    tabs.findIndex((tab) => tab.key === requestedTab),
  );
  const activeTab: ChapterTab | null = tabs[activeTabIndex] ?? null;
  const tabSearch = useCallback(
    (tab: ChapterTab) => {
      const params = new URLSearchParams(location.search);
      if (tab.key === tabs[0]?.key) params.delete('tab');
      else params.set('tab', tab.key);
      const search = params.toString();
      return search ? `?${search}` : '';
    },
    [location.search, tabs],
  );
  const selectTab = useCallback(
    (tab: ChapterTab) => navigate({ search: tabSearch(tab), hash: '' }),
    [navigate, tabSearch],
  );
  const placedRef = useRef<{ chapter: string; tab: string | null } | null>(null);
  useEffect(() => {
    const article = articleRef.current;
    if (!loadedChapter || !article || !layout) return;
    const id = location.hash ? decodeURIComponent(location.hash.slice(1)) : '';
    const owner = id && activeTab ? layerOfAnchor(layout.tabs, layout.anchorIds, id) : -1;
    if (owner !== -1 && owner !== activeTabIndex) {
      navigate({ search: tabSearch(layout.tabs[owner]), hash: location.hash }, { replace: true });
      return;
    }
    const container = scrollContainerOf(article);
    if (!container) return;
    const previous = placedRef.current;
    placedRef.current = { chapter: loadedChapter, tab: activeTab?.key ?? null };
    const scrollTo = (element: HTMLElement) => {
      container.scrollTop =
        container.scrollTop +
        element.getBoundingClientRect().top -
        container.getBoundingClientRect().top -
        ANCHOR_TOP_GAP;
    };
    const target = id ? document.getElementById(id) : null;
    if (target) {
      scrollTo(target);
      return;
    }
    const tabRow = tabRowRef.current;
    const switchedLayer = previous?.chapter === loadedChapter && previous.tab !== (activeTab?.key ?? null);
    if (tabRow && (owner !== -1 || switchedLayer)) {
      if (owner !== -1 || tabRow.getBoundingClientRect().top < container.getBoundingClientRect().top) scrollTo(tabRow);
      return;
    }
    container.scrollTop = 0;
  }, [loadedChapter, layout, location.hash, activeTab, activeTabIndex, navigate, tabSearch]);
  const outlineEntries = useMemo(() => {
    if (!chapter.data || !layout) return [];
    return layout.tabs.length > 0
      ? (layout.outlines[activeTabIndex] ?? [])
      : chapterOutline(chapter.data.markdown, numbered);
  }, [chapter.data, layout, activeTabIndex, numbered]);

  if (!legacy && !collection && !slug && chapters.length > 0) {
    return <Navigate to={`${chapters[0].route}${location.search}${location.hash}`} replace />;
  }
  if (legacyTarget) {
    return <Navigate to={`${legacyTarget.route}${location.search}${location.hash}`} replace />;
  }

  return (
    <div data-page="handbook" className="min-h-dvh bg-canvas lg:flex">
      <aside className="hidden h-dvh w-[320px] shrink-0 flex-col gap-[16px] overflow-y-auto border-r border-border pb-[32px] pl-[24px] pr-[20px] pt-[26px] lg:sticky lg:top-0 lg:flex">
        <div className="flex flex-col gap-[2px] pl-[8px]">
          <div className="text-[12px] leading-[16px] text-text-muted">{m(message('shell.nav.other', {}))}</div>
          <h1 className="text-h1 text-text">{m(message('handbook.title', {}))}</h1>
        </div>
        <SearchField
          data-filter-input
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder={m(message('handbook.searchPlaceholder', {}))}
          aria-label={m(message('handbook.searchAria', {}))}
        />
        <nav aria-label={m(message('handbook.desktopNavigation', {}))} id="handbook-toc">
          {normalizedSearch && visibleSections.length === 0 ? (
            <p className="text-[13px] leading-[18px] text-text-muted">
              {m(message('handbook.searchEmpty', { query: searchQuery.trim() }))}
            </p>
          ) : null}
          <CollectionNavigation
            sections={visibleSections}
            active={active}
            idPrefix="handbook-desktop-section"
            expandAll={Boolean(normalizedSearch)}
          />
        </nav>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col gap-[16px] px-[16px] pb-[32px] pt-[20px] lg:px-[48px] lg:pb-[48px] lg:pt-[32px]">
        <div className="flex flex-col gap-[2px] lg:hidden">
          <div className="text-[12px] leading-[16px] text-text-muted">{m(message('shell.nav.other', {}))}</div>
          <h1 className="text-h1 text-text">{m(message('handbook.title', {}))}</h1>
        </div>
        {list.error ? (
          <InlineNotice tone="error">
            {m(
              message('handbook.catalogReadFailed', {
                error: m(
                  (list.error instanceof ApiError ? list.error.failure : productFailure('handbook_read_failed', {}))
                    .message,
                ),
              }),
            )}
          </InlineNotice>
        ) : null}
        {!list.loading && !list.error && chapters.length === 0 ? (
          <InlineNotice>{m(message('handbook.empty', {}))}</InlineNotice>
        ) : null}
        {legacy && !list.loading && !list.error && !legacyTarget ? (
          <InlineNotice tone="error">{m(message('handbook.legacyMissing', {}))}</InlineNotice>
        ) : null}
        {!legacy && collection && slug && !list.loading && !list.error && !active ? (
          <InlineNotice tone="error">{m(message('handbook.chapterMissing', {}))}</InlineNotice>
        ) : null}

        <MobileDirectoryBar active={active} section={activeSection} onOpen={() => setMobileDirectoryOpen(true)} />
        <Drawer
          open={mobileDirectoryOpen}
          onClose={() => setMobileDirectoryOpen(false)}
          title={m(message('handbook.mobileDirectory', {}))}
          ariaLabel={m(message('handbook.mobileDirectory', {}))}
          width={380}
        >
          <nav aria-label={m(message('handbook.mobileNavigation', {}))}>
            {normalizedSearch ? (
              <HandbookSearchResults
                sections={visibleSections}
                query={searchQuery.trim()}
                active={active}
                onNavigate={() => setMobileDirectoryOpen(false)}
                onClear={() => setSearchQuery('')}
              />
            ) : (
              <CollectionNavigation
                sections={visibleSections}
                active={active}
                idPrefix="handbook-mobile-section"
                onNavigate={() => setMobileDirectoryOpen(false)}
              />
            )}
          </nav>
        </Drawer>

        <article ref={articleRef} className="flex min-w-0 flex-col gap-[16px]" data-handbook-article>
          {chapter.loading ? (
            <div className="py-8 text-caption text-text-muted">{m(message('handbook.loading', {}))}</div>
          ) : null}
          {chapter.error ? (
            <InlineNotice tone="error">
              {m(
                message('handbook.readFailed', {
                  error: m(
                    (chapter.error instanceof ApiError
                      ? chapter.error.failure
                      : productFailure('handbook_read_failed', {})
                    ).message,
                  ),
                }),
              )}
            </InlineNotice>
          ) : null}
          {chapter.data ? (
            <div className="flex items-start gap-[56px]">
              <div className="flex min-w-0 max-w-[680px] flex-1 flex-col gap-[16px]">
                <div className="flex flex-wrap items-center justify-between gap-[12px]">
                  <div className="flex flex-wrap items-center gap-[12px]">
                    {activeSection ? (
                      <span className="text-[13px] leading-[18px] text-text-secondary">
                        {sectionTitle(activeSection, m)}
                      </span>
                    ) : null}
                    {active?.collection === 'learning' && active.publishedOn ? (
                      <time
                        dateTime={active.publishedOn}
                        className="font-mono text-[13px] leading-[18px] tabular-nums text-text-muted"
                      >
                        {active.publishedOn}
                      </time>
                    ) : (
                      <span className="text-[13px] leading-[18px] text-text-muted">
                        {m(
                          message('handbook.updatedAt', {
                            date: formatWhen(new Date(chapter.data.updatedAtMs).toISOString(), new Date(), locale),
                          }),
                        )}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setDiffMode((value) => !value)}
                    aria-pressed={diffMode}
                    className="rounded-xs bg-transparent text-[13px] leading-[18px] text-link outline-none hover:underline hover:decoration-1 hover:underline-offset-[3px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                  >
                    {diffMode ? m(message('handbook.backToReading', {})) : m(message('handbook.history', {}))}
                  </button>
                </div>
                {diffMode && active ? (
                  <ChapterDiff key={`diff-${active.id}`} collection={active.collection} slug={active.slug} />
                ) : layout && activeTab ? (
                  <>
                    <ChapterBody
                      key={`${active?.id}-lead`}
                      markdown={layout.lead}
                      components={chapterMarkdownComponents}
                      chapterNumber={chapterNumber}
                    />
                    <div ref={tabRowRef}>
                      <LayerTabs
                        tabs={layout.tabs}
                        active={activeTab}
                        hrefFor={(tab) => `${location.pathname}${tabSearch(tab)}`}
                        onSelect={selectTab}
                      />
                    </div>
                    <div role="tabpanel" id="handbook-layer" aria-labelledby={`handbook-tab-${activeTab.key}`}>
                      <ChapterBody
                        key={`${active?.id}-${activeTab.key}`}
                        markdown={activeTab.body}
                        components={chapterMarkdownComponents}
                        chapterNumber={chapterNumber}
                        figureStart={layout.figureStarts[activeTabIndex]}
                      />
                    </div>
                  </>
                ) : (
                  <ChapterBody
                    key={active?.id}
                    markdown={chapter.data.markdown}
                    components={chapterMarkdownComponents}
                    chapterNumber={chapterNumber}
                  />
                )}
              </div>
              {diffMode ? null : <ChapterOutline entries={outlineEntries} />}
            </div>
          ) : null}
        </article>
      </main>
    </div>
  );
}
