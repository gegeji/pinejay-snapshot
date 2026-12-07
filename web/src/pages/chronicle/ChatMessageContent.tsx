import { message } from '../../../../src/shared/i18n/messages';
import { useMessage } from '../../i18n';
const WIDGET_MARKER = /\[\[widget:([\w-]+)\]\]/g;

type Part = { type: 'text'; value: string } | { type: 'widget'; id: string };

function splitParts(content: string): Part[] {
  const parts: Part[] = [];
  let lastIndex = 0;
  WIDGET_MARKER.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WIDGET_MARKER.exec(content)) !== null) {
    if (m.index > lastIndex) parts.push({ type: 'text', value: content.slice(lastIndex, m.index) });
    parts.push({ type: 'widget', id: m[1] });
    lastIndex = m.index + m[0].length;
  }
  if (lastIndex < content.length) parts.push({ type: 'text', value: content.slice(lastIndex) });
  if (parts.length === 0) parts.push({ type: 'text', value: content });
  return parts;
}

export function ChatMessageContent({ content }: { content: string }) {
  const m = useMessage();
  const parts = splitParts(content);
  return (
    <>
      {parts.map((p, i) =>
        p.type === 'text' ? (
          p.value ? (
            <span key={i} className="whitespace-pre-wrap">
              {p.value}
            </span>
          ) : null
        ) : (
          <iframe
            key={i}
            title={m(message('chronicleChat.widgetTitle', { id: p.id }))}
            src={`/widget/${encodeURIComponent(p.id)}`}
            className="my-2 block w-full rounded-md border border-border"
            style={{ height: 420 }}
          />
        ),
      )}
    </>
  );
}
