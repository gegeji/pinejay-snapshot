import { Trans } from 'react-i18next';
import { useMessage } from '../../i18n';
import {
  semanticFieldLabel,
  type SemanticDiffEntry,
  type SemanticValue,
  type SemanticMessageRenderer,
} from '../../lib/semantic-projection';

function scalarClass(kind: SemanticValue['kind']): string {
  if (kind === 'identifier') return 'font-mono text-[13px] text-text';
  if (kind === 'binary') return 'font-mono text-[13px] text-text-muted';
  if (kind === 'redacted' || kind === 'truncated' || kind === 'empty') return 'text-text-muted';
  return 'text-text';
}

export function SemanticValueView({ value, compact = false }: { value: SemanticValue; compact?: boolean }) {
  const m = useMessage();
  if (value.kind === 'record') {
    return (
      <dl className={compact ? 'space-y-1' : 'space-y-2 border-l border-border pl-3'}>
        {value.fields.map((field) => (
          <div key={field.key} className={compact ? 'grid grid-cols-[120px_minmax(0,1fr)] gap-2' : ''}>
            <dt className="text-caption text-text-muted">{field.label}</dt>
            <dd className="min-w-0 break-words text-body">
              <SemanticValueView value={field.value} compact={compact} />
            </dd>
          </div>
        ))}
        {!value.fields.length ? (
          <span className="text-text-muted">{m({ key: 'semanticCopy.emptyObject', params: {} })}</span>
        ) : null}
      </dl>
    );
  }
  if (value.kind === 'list') {
    return value.items.length ? (
      <ol className={compact ? 'space-y-1' : 'space-y-2 border-l border-border pl-3'}>
        {value.items.map((item, index) => (
          <li key={index} className="min-w-0 break-words">
            {!compact ? <span className="mr-2 text-caption text-text-muted">{index + 1}.</span> : null}
            <SemanticValueView value={item} compact={compact} />
          </li>
        ))}
      </ol>
    ) : (
      <span className="text-text-muted">{m({ key: 'semanticCopy.emptyList', params: {} })}</span>
    );
  }
  if (value.kind === 'code') {
    return (
      <pre
        aria-label={m({ key: 'semanticCopy.codeContent', params: {} })}
        className={`box-border w-full min-w-0 max-w-full overflow-auto whitespace-pre border border-border bg-inset px-3 py-2 font-mono text-[13px] leading-relaxed text-text ${compact ? 'max-h-48' : 'max-h-80'}`}
        tabIndex={0}
      >
        {value.text}
      </pre>
    );
  }
  return (
    <span className={scalarClass(value.kind)} title={value.kind === 'timestamp' ? String(value.raw) : undefined}>
      {value.text}
    </span>
  );
}

function pathLabel(
  path: Array<string | number>,
  m: SemanticMessageRenderer,
  labelForPath?: (path: Array<string | number>) => string,
): string {
  const supplied = labelForPath?.(path);
  if (supplied) return supplied;
  return path
    .filter((part) => typeof part === 'string')
    .map((part) => semanticFieldLabel(String(part), m))
    .join(' / ');
}

export function SemanticDiffView({
  changes,
  labelForPath,
  rawFieldNames = false,
}: {
  changes: SemanticDiffEntry[];
  rawFieldNames?: boolean;
  labelForPath?: (path: Array<string | number>) => string;
}) {
  const m = useMessage();
  if (!changes.length)
    return <p className="text-caption text-text-muted">{m({ key: 'semanticCopy.noChanges', params: {} })}</p>;
  return (
    <ul className="space-y-2" aria-label={m({ key: 'semanticCopy.fieldChanges', params: {} })}>
      {changes.map((change, index) => {
        const label =
          pathLabel(
            change.path,
            m,
            labelForPath ?? (rawFieldNames ? (path) => path.map(String).join(' / ') : undefined),
          ) || m({ key: 'semanticCopy.listItem', params: {} });
        const identity = change.identity ? `${change.identity.field} ${change.identity.value}` : null;
        return (
          <li key={`${change.op}-${change.path.join('.')}-${index}`} className="border-l border-border pl-3">
            <span className="flex flex-wrap items-baseline gap-x-[8px] text-caption font-semibold text-text-muted">
              {/* Identity and field label are separate elements, spaced apart. */}
              {identity ? <span data-change-identity>{identity}</span> : null}
              <span>{label}</span>
            </span>
            <div className="mt-0.5 text-body text-text">
              {change.op === 'add' ? (
                <>
                  {m({ key: 'semanticCopy.added', params: {} })}
                  {change.after ? (
                    <SemanticValueView value={change.after} compact />
                  ) : (
                    m({ key: 'semanticCopy.notProvided', params: {} })
                  )}
                </>
              ) : change.op === 'remove' ? (
                <>
                  {m({ key: 'semanticCopy.removed', params: {} })}
                  {change.before ? (
                    <SemanticValueView value={change.before} compact />
                  ) : (
                    m({ key: 'semanticCopy.notProvided', params: {} })
                  )}
                </>
              ) : change.op === 'move' ? (
                <>
                  {m({
                    key: 'semanticCopy.move',
                    params: { from: (change.fromIndex ?? 0) + 1, to: (change.toIndex ?? 0) + 1 },
                  })}
                </>
              ) : (
                <Trans
                  i18nKey="semanticCopy.replace"
                  defaults={m({ key: 'semanticCopy.replace', params: {} })}
                  components={{
                    before: change.before ? (
                      <SemanticValueView value={change.before} compact />
                    ) : (
                      <span>{m({ key: 'semanticCopy.notProvided', params: {} })}</span>
                    ),
                    after: change.after ? (
                      <SemanticValueView value={change.after} compact />
                    ) : (
                      <span>{m({ key: 'semanticCopy.notProvided', params: {} })}</span>
                    ),
                  }}
                />
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
