export type GlyphLevel = 'info' | 'warn' | 'error' | 'success' | 'critical';

const COLOR: Record<GlyphLevel, string> = {
  info: 'var(--info)',
  warn: 'var(--warning)',
  error: 'var(--danger)',
  success: 'var(--positive)',
  critical: 'var(--danger)',
};

export function glyphColor(level: GlyphLevel): string {
  return COLOR[level];
}

export function StatusGlyph({ level, size = 16 }: { level: GlyphLevel; size?: number }) {
  const color = COLOR[level];
  const stroke = {
    fill: 'none',
    stroke: color,
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  } as const;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden className="shrink-0" data-glyph={level}>
      {level === 'info' ? (
        <>
          <circle cx="12" cy="12" r="9" {...stroke} />
          <line x1="12" y1="11" x2="12" y2="16.5" {...stroke} />
          <circle cx="12" cy="7.6" r="1.3" fill={color} />
        </>
      ) : level === 'warn' ? (
        <>
          <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" {...stroke} />
          <line x1="12" y1="9" x2="12" y2="13.5" {...stroke} />
          <circle cx="12" cy="17" r="1.3" fill={color} />
        </>
      ) : level === 'error' ? (
        <>
          <circle cx="12" cy="12" r="9" {...stroke} />
          <line x1="15" y1="9" x2="9" y2="15" {...stroke} />
          <line x1="9" y1="9" x2="15" y2="15" {...stroke} />
        </>
      ) : level === 'success' ? (
        <>
          <circle cx="12" cy="12" r="9" {...stroke} />
          <path d="m8 12.5 3 3 5-6" {...stroke} />
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="10" fill={color} />
          <line
            x1="12"
            y1="7"
            x2="12"
            y2="13"
            stroke="var(--on-danger-solid)"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <circle cx="12" cy="16.8" r="1.4" fill="var(--on-danger-solid)" />
        </>
      )}
    </svg>
  );
}
