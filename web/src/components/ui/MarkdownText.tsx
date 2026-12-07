import { useId, useMemo, type ReactNode } from 'react';
import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { cn } from '../../lib/cn';
import { textLinkClass } from './TextLink';

export const markdownComponents: Components = {
  h1: ({ children }) => <h1 className="text-[23px] font-semibold leading-8 text-text">{children}</h1>,
  h2: ({ children }) => <h2 className="text-[19px] font-semibold leading-7 text-text">{children}</h2>,
  h3: ({ children }) => <h3 className="text-[17px] font-semibold leading-[26px] text-text">{children}</h3>,
  h4: ({ children }) => <h4 className="text-[15px] font-semibold leading-[26px] text-text">{children}</h4>,
  p: ({ children }) => <p className="whitespace-pre-line">{children}</p>,
  ul: ({ children }) => <ul className="handbook-ul">{children}</ul>,
  ol: ({ children, start }) => (
    <ol className="handbook-ol" start={start}>
      {children}
    </ol>
  ),
  blockquote: ({ children }) => <blockquote className="handbook-quote">{children}</blockquote>,
  code: ({ children }) => <code className="font-mono text-[13px] text-text-secondary">{children}</code>,
  pre: ({ children }) => (
    <pre className="handbook-code overflow-x-auto rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[12px] py-[10px] text-[13px] leading-[20px] [&_code]:text-text">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="overflow-x-auto rounded-md shadow-[inset_0_0_0_1px_var(--border)]">
      <table className="handbook-table w-full border-collapse text-[14px] leading-[20px]" data-handbook-table>
        {children}
      </table>
    </div>
  ),
  th: ({ children }) => (
    <th className="px-[12px] py-[8px] text-left align-bottom text-[13px] font-normal leading-[18px] text-text-secondary">
      {children}
    </th>
  ),
  td: ({ children }) => <td className="px-[12px] py-[8px] align-top">{children}</td>,
  a: ({ href, children }) => (
    <a href={href || undefined} className={textLinkClass('inline')} rel="noreferrer">
      {children}
    </a>
  ),
  img: ({ src, alt }) => (
    <a href={src} className={textLinkClass('inline')} rel="noreferrer">
      {alt || src}
    </a>
  ),
};

const bubbleHeading = ({ children }: { children?: ReactNode }) => (
  <h4 className="text-[15px] font-semibold leading-[22px] text-text">{children}</h4>
);

export const bubbleComponents: Components = {
  ...markdownComponents,
  h1: bubbleHeading,
  h2: bubbleHeading,
  h3: bubbleHeading,
  h4: bubbleHeading,
  ul: ({ children }) => <ul className="bubble-ul">{children}</ul>,
  ol: ({ children, start }) => (
    <ol className="bubble-ol" start={start}>
      {children}
    </ol>
  ),
  blockquote: ({ children }) => <blockquote className="bubble-quote">{children}</blockquote>,
  hr: () => <hr className="border-0 border-t border-border" />,
  a: ({ href, children }) => {
    const external = typeof href === 'string' && /^https?:\/\//i.test(href);
    return (
      <a
        href={href || undefined}
        className={textLinkClass('inline')}
        {...(external ? { target: '_blank' } : {})}
        rel="noopener noreferrer"
      >
        {children}
      </a>
    );
  },
  pre: ({ children }) => (
    <pre className="handbook-code overflow-x-auto rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[12px] py-[10px] text-[13px] leading-[20px] [&_code]:text-text">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="overflow-x-auto rounded-sm shadow-[inset_0_0_0_1px_var(--border)]">
      <table className="handbook-table w-full border-collapse text-[14px] leading-[20px]" data-handbook-table>
        {children}
      </table>
    </div>
  ),
  th: ({ children }) => (
    <th className="px-[12px] py-[6px] text-left align-bottom text-[13px] font-normal leading-[18px] text-text-secondary">
      {children}
    </th>
  ),
  td: ({ children }) => <td className="px-[12px] py-[6px] align-top">{children}</td>,
};

export function MarkdownText({
  children,
  className,
  outline = false,
  density = 'reading',
  remarkPlugins,
  components,
}: {
  children: string;
  className?: string;
  outline?: boolean;
  density?: 'reading' | 'bubble';
  remarkPlugins?: Options['remarkPlugins'];
  components?: Components;
}) {
  const prefix = useId();
  const headings = useMemo(() => {
    if (!outline) return [];
    const text = (node: { value?: string; children?: unknown[] }): string =>
      node.value ?? (node.children ?? []).map((child) => text(child as typeof node)).join('');
    return fromMarkdown(children)
      .children.filter(
        (node): node is Extract<typeof node, { type: 'heading' }> => node.type === 'heading' && node.depth === 2,
      )
      .map((node) => ({ title: text(node), line: node.position!.start.line }));
  }, [children, outline]);
  const id = (line: number) => `${prefix}-section-${line}`;
  const merged = useMemo<Components>(
    () => ({
      ...(density === 'bubble' ? bubbleComponents : markdownComponents),
      ...(density === 'bubble'
        ? {}
        : {
            h2: ({
              node,
              children: content,
            }: {
              node?: { position?: { start: { line: number } } };
              children?: ReactNode;
            }) => (
              <h2 id={id(node!.position!.start.line)} className="text-[19px] font-semibold leading-7 text-text">
                {content}
              </h2>
            ),
          }),
      ...components,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [components, prefix, density],
  );
  if (density === 'bubble') {
    return (
      <div className={cn('bubble-prose min-w-0 break-words text-[14px] leading-[22px] text-text', className)}>
        <ReactMarkdown remarkPlugins={[remarkGfm, ...(remarkPlugins ?? [])]} skipHtml components={merged}>
          {children}
        </ReactMarkdown>
      </div>
    );
  }
  return (
    <div className={cn('flex min-w-0 flex-col gap-6 xl:flex-row', className)}>
      <div className="handbook-prose min-w-0 flex-1 break-words text-[15px] leading-7 text-text">
        <ReactMarkdown remarkPlugins={[remarkGfm, ...(remarkPlugins ?? [])]} skipHtml components={merged}>
          {children}
        </ReactMarkdown>
      </div>
      {outline && headings.length >= 2 && (
        <aside className="order-first shrink-0 border-l border-border pl-4 xl:order-last xl:w-40">
          <ol className="sticky top-6 space-y-2 text-[13px] leading-5">
            {headings.map((heading) => (
              <li key={heading.line}>
                <a className="text-link" href={`#${id(heading.line)}`}>
                  {heading.title}
                </a>
              </li>
            ))}
          </ol>
        </aside>
      )}
    </div>
  );
}
