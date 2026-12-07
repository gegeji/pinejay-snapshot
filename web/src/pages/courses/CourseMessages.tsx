import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { DisclosureToggle } from '../../components/ui/DisclosureToggle';
import { MarkdownText } from '../../components/ui/MarkdownText';
import { Panel, PanelHeader, PANEL_ROW } from '../../components/ui/Panel';
import { cn } from '../../lib/cn';
import { textLinkClass } from '../../components/ui/TextLink';
import { useMessage } from '../../i18n';
import { message as productMessage } from '../../../../src/shared/i18n/messages';
import type { CourseSentFile } from '../../hooks/useCourses';
import type { Translate } from './courseLabels';
import { remarkCjkStrong } from './cjkStrong';
import { remarkRichBlocks, richBlockComponents } from './richBlocks';
import { useNearViewport, useServedFile } from '../sessions/MessageAttachments';

const LONG_TEXT = 1800;

interface EmbeddedImage {
  alt: string;
  url: string;
}

function extractImages(m: Translate, text: string): { text: string; images: EmbeddedImage[] } {
  const images: EmbeddedImage[] = [];
  const cleaned = text.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, (_whole, alt: string, url: string) => {
    images.push({ alt: alt || m(productMessage('courses.ui.courseImage', {})), url });
    return '';
  });
  return { text: cleaned.trim(), images };
}

export function Figure({ widgetId, title }: { widgetId: string; title: string }) {
  const m = useMessage();
  const [failed, setFailed] = useState(false);
  const alt = title || m(productMessage('courses.ui.courseImage', {}));
  const link = (
    <Link to={`/widgets/${encodeURIComponent(widgetId)}`} className={textLinkClass('plain', 'shrink-0')}>
      {m(productMessage('courses.ui.openWidget', {}))}
    </Link>
  );
  if (failed) {
    return (
      <figure
        data-course-figure
        data-figure-failed
        className="my-[4px] flex items-center gap-[12px] rounded-md border border-border bg-inset px-[14px] py-[12px] text-row text-text-muted max-md:px-[12px] max-md:text-meta"
      >
        {title ? <span className="min-w-0 grow">{title}</span> : <span className="grow" />}
        {link}
      </figure>
    );
  }
  return (
    <figure data-course-figure className="my-[4px] overflow-hidden rounded-md border border-border bg-surface">
      <div className="flex h-[260px] items-center justify-center max-md:h-[150px]">
        <img
          src={`/api/widgets/${encodeURIComponent(widgetId)}.png`}
          alt={alt}
          loading="lazy"
          onError={() => setFailed(true)}
          className="max-h-full max-w-full object-contain"
        />
      </div>
      <figcaption className="flex items-center gap-[12px] border-t border-border px-[14px] py-[10px] text-row text-text-secondary max-md:px-[12px] max-md:py-[8px] max-md:text-meta">
        {title ? <span className="min-w-0 grow">{title}</span> : <span className="grow" />}
        {link}
      </figcaption>
    </figure>
  );
}

function EmbeddedFigure({ image }: { image: EmbeddedImage }) {
  const m = useMessage();
  const [failed, setFailed] = useState(false);
  return (
    <figure data-course-embedded-image className="my-[4px] overflow-hidden rounded-md border border-border bg-surface">
      {failed ? null : (
        <div className="flex h-[260px] items-center justify-center max-md:h-[150px]">
          <img
            src={image.url}
            alt={image.alt}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setFailed(true)}
            className="max-h-full max-w-full object-contain"
          />
        </div>
      )}
      <figcaption
        className={cn(
          'flex items-center gap-[12px] px-[14px] py-[10px] text-row text-text-secondary',
          failed ? 'bg-inset text-text-muted' : 'border-t border-border',
        )}
      >
        <span className="min-w-0 grow">{image.alt}</span>
        <a href={image.url} target="_blank" rel="noopener noreferrer" className={textLinkClass('plain')}>
          {m(productMessage('courses.ui.originalSize', {}))}
        </a>
      </figcaption>
    </figure>
  );
}

const QUIET_ROW =
  'my-[4px] flex items-center gap-[12px] rounded-md border border-border bg-inset px-[14px] py-[12px] text-row max-md:px-[12px] max-md:text-meta';

function SentImage({ sessionId, messageId, name }: { sessionId: string; messageId: string; name: string }) {
  const m = useMessage();
  const holder = useRef<HTMLElement>(null);
  const near = useNearViewport(holder);
  const fetched = useServedFile(
    `/api/runtime-board/sessions/${encodeURIComponent(sessionId)}/attachments/outbox/${encodeURIComponent(
      messageId,
    )}/${encodeURIComponent(name)}`,
    near,
  );
  const [broken, setBroken] = useState(false);
  if (fetched.state === 'gone' || broken) {
    return (
      <figure data-course-sent-image data-figure-failed className={QUIET_ROW}>
        <span className="min-w-0 grow truncate text-text-secondary">{name}</span>
        <span className="shrink-0 text-text-muted">{m(productMessage('courses.ui.sentImageGone', {}))}</span>
      </figure>
    );
  }
  return (
    <figure
      ref={holder}
      data-course-sent-image
      className="my-[4px] overflow-hidden rounded-md border border-border bg-surface"
    >
      <div className="flex h-[260px] items-center justify-center max-md:h-[150px]">
        {fetched.state === 'ready' ? (
          <img
            src={fetched.url}
            alt={name}
            onError={() => setBroken(true)}
            className="max-h-full max-w-full object-contain"
          />
        ) : null}
      </div>
      <figcaption className="flex items-center gap-[12px] border-t border-border px-[14px] py-[10px] text-row text-text-secondary max-md:px-[12px] max-md:py-[8px] max-md:text-meta">
        <span className="min-w-0 grow truncate">{name}</span>
        {fetched.state === 'ready' ? (
          <a
            href={fetched.url}
            target="_blank"
            rel="noopener noreferrer"
            className={textLinkClass('plain', 'shrink-0')}
          >
            {m(productMessage('courses.ui.sentImageOpen', {}))}
          </a>
        ) : null}
      </figcaption>
    </figure>
  );
}

export function TutorMessage({
  text,
  figures,
  files,
  sessionId,
  messageId,
  voiceScene,
}: {
  text: string;
  figures?: ReadonlyArray<{ widgetId: string; title: string }>;
  files?: ReadonlyArray<CourseSentFile>;
  sessionId?: string;
  messageId?: string;
  voiceScene?: ReadonlyArray<{ speaker: string; text: string }> | null;
}) {
  const m = useMessage();
  const [expanded, setExpanded] = useState(false);
  const content = useMemo(() => extractImages(m, text.replace(/<\|(?:prosody|sfx):[^|]*\|>/g, '')), [text, m]);
  const preview = content.text.length > LONG_TEXT && !expanded ? `${content.text.slice(0, 1200)}…` : content.text;
  return (
    <article data-course-message="tutor" className="flex flex-col gap-[4px]">
      <div className="text-meta text-text-muted">{m(productMessage('courses.ui.tutor', {}))}</div>
      {figures?.map((figure) => (
        <Figure key={figure.widgetId} widgetId={figure.widgetId} title={figure.title} />
      ))}
      {files?.map((file) =>
        file.kind === 'image' && sessionId && messageId ? (
          <SentImage key={file.name} sessionId={sessionId} messageId={messageId} name={file.name} />
        ) : (
          <div key={file.name} data-course-sent-file className={QUIET_ROW}>
            <span className="min-w-0 grow truncate text-text-secondary">{file.name}</span>
          </div>
        ),
      )}
      {content.images.map((image) => (
        <EmbeddedFigure key={image.url} image={image} />
      ))}
      {voiceScene?.length ? (
        <Panel data-course-voice-script>
          <PanelHeader>{m(productMessage('courses.ui.voiceScript', {}))}</PanelHeader>
          {voiceScene.map((turn, index) => (
            <div
              key={`${turn.speaker}:${index}`}
              className={cn(
                'grid grid-cols-[7rem_1fr] gap-3 px-3 py-2 text-row max-md:grid-cols-[5rem_1fr]',
                PANEL_ROW,
              )}
            >
              <span className="text-text-secondary">{turn.speaker}</span>
              <span className="whitespace-pre-line text-text">{turn.text}</span>
            </div>
          ))}
        </Panel>
      ) : null}
      {content.text ? (
        <MarkdownText remarkPlugins={[remarkCjkStrong, remarkRichBlocks]} components={richBlockComponents}>
          {preview}
        </MarkdownText>
      ) : null}
      {content.text.length > LONG_TEXT ? (
        <DisclosureToggle expanded={expanded} onToggle={() => setExpanded((value) => !value)}>
          {expanded ? m(productMessage('courses.ui.collapseText', {})) : m(productMessage('courses.ui.expandText', {}))}
        </DisclosureToggle>
      ) : null}
    </article>
  );
}

export function LearnerBubble({
  text,
  state,
  onRetry,
}: {
  text: string;
  state?: 'sending' | 'failed';
  onRetry?: () => void;
}) {
  const m = useMessage();
  return (
    <article
      data-course-message="learner"
      data-sending={state === 'sending' ? 'true' : undefined}
      className="flex flex-col gap-[2px] rounded-md bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[12px] py-[8px]"
    >
      <div className="text-meta text-text-muted">{m(productMessage('courses.ui.learner', {}))}</div>
      <div
        className={
          state === 'sending'
            ? 'whitespace-pre-line text-[15px] leading-[24px] text-text-secondary'
            : 'whitespace-pre-line text-[15px] leading-[24px] text-text'
        }
      >
        {text}
      </div>
      {state === 'failed' ? (
        <div className="flex items-center gap-[12px] text-meta text-danger-text">
          <span>{m(productMessage('courses.live.sendFailed', {}))}</span>
          {onRetry ? (
            <button type="button" onClick={onRetry} className={textLinkClass('action')}>
              {m(productMessage('courses.live.retry', {}))}
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
