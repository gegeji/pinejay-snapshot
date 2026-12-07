import { Component, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Components } from 'react-markdown';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { useMessage } from '../../i18n';
import { MarkdownText, bubbleComponents } from '../../components/ui/MarkdownText';
import { prepareCjkStrong, remarkCjkStrong, remarkStripZeroWidth } from '../courses/cjkStrong';
import { AttachmentImage } from './MessageAttachments';
import { baseName, type FileAttachment } from './bubbleAttachments';

export const BUBBLE_LINE_PX = 22;
export const BUBBLE_FOLD_LINES = 30;

function renderedLines(element: HTMLElement): number {
  const range = typeof document.createRange === 'function' ? document.createRange() : null;
  if (range && typeof range.getClientRects === 'function') {
    range.selectNodeContents(element);
    const tops = new Set<number>();
    for (const rect of Array.from(range.getClientRects())) if (rect.height > 0) tops.add(Math.round(rect.top));
    if (tops.size > 0) return tops.size;
  }
  return Math.round(element.scrollHeight / BUBBLE_LINE_PX);
}

const MAX_NESTING = 40;

export function isRenderableMarkdown(text: string): boolean {
  if (/(?:>\s*){100}/.test(text)) return false;
  try {
    let depth = 0;
    let level = [fromMarkdown(text) as { children?: unknown[] }];
    while (level.length > 0) {
      depth += 1;
      if (depth > MAX_NESTING) return false;
      level = level.flatMap((node) => (node.children ?? []) as Array<{ children?: unknown[] }>);
    }
    return true;
  } catch {
    return false;
  }
}

class PlainFallback extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidUpdate(previous: { text: string }) {
    if (previous.text !== this.props.text && this.state.failed) this.setState({ failed: false });
  }
  render() {
    return this.state.failed ? <div className="whitespace-pre-wrap">{this.props.text}</div> : this.props.children;
  }
}

export function BubbleText({
  text,
  files = [],
  sessionId,
}: {
  text: string;
  files?: FileAttachment[];
  sessionId: string;
}) {
  const m = useMessage();
  const body = useRef<HTMLDivElement>(null);
  const [lines, setLines] = useState(0);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const measure = () => {
      const lineCount = renderedLines(element);
      setLines(element.scrollHeight > BUBBLE_FOLD_LINES * BUBBLE_LINE_PX ? lineCount : 0);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, files, expanded]);

  const components = useMemo<Components>(
    () => ({
      ...bubbleComponents,
      img: ({ src, alt }) => {
        const name = baseName(typeof src === 'string' ? src : '');
        const match = files.find((file) => file.kind === 'image' && file.name === name);
        return match ? (
          <span className="my-[2px] block">
            <AttachmentImage attachment={match} sessionId={sessionId} inline />
          </span>
        ) : (
          <span className="font-mono text-[13px] text-text-secondary">{name || alt}</span>
        );
      },
    }),
    [files, sessionId],
  );

  const renderable = useMemo(() => isRenderableMarkdown(text), [text]);
  const folded = lines > BUBBLE_FOLD_LINES;
  return (
    <>
      <div
        ref={body}
        className={folded && !expanded ? 'overflow-hidden' : undefined}
        style={folded && !expanded ? { maxHeight: BUBBLE_FOLD_LINES * BUBBLE_LINE_PX } : undefined}
        data-bubble-text
        data-folded={folded && !expanded ? '' : undefined}
      >
        {renderable ? (
          <PlainFallback text={text}>
            <MarkdownText
              density="bubble"
              components={components}
              remarkPlugins={[remarkCjkStrong, remarkStripZeroWidth]}
            >
              {prepareCjkStrong(text)}
            </MarkdownText>
          </PlainFallback>
        ) : (
          <div className="whitespace-pre-wrap">{text}</div>
        )}
      </div>
      {folded ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="w-fit text-meta text-accent-text hover:underline"
        >
          {expanded
            ? m({ key: 'sessions.reader.bubble.collapse', params: {} })
            : m({ key: 'sessions.reader.bubble.showAll', params: { n: lines } })}
        </button>
      ) : null}
    </>
  );
}
