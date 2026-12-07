import { useMessage } from '../../i18n';
import { sessionLogsUrl, useFetchJson, type SessionLogsData } from '../../hooks/useSessionDetail';

const WINDOW_MS = 30_000;
const SHORT_ID_LENGTH = 8;
const ANSI = /\u001b\[[0-9;]*m/g;
const LINE = /^\[([^\]]+)]\s+(ERROR|WARN|INFO|DEBUG|TRACE|FATAL)\s+(.*)$/i;

interface LogLine {
  time: string;
  level: string;
  message: string;
  tone: 'muted' | 'warn' | 'error';
}

function parseLine(raw: string): LogLine {
  const clean = raw.replace(ANSI, '').trim();
  const match = LINE.exec(clean);
  if (!match) return { time: '', level: '', message: clean, tone: 'muted' };
  const level = match[2].toUpperCase();
  return {
    time: match[1],
    level: level === 'FATAL' ? 'ERROR' : level,
    message: match[3],
    tone: level === 'ERROR' || level === 'FATAL' ? 'error' : level === 'WARN' ? 'warn' : 'muted',
  };
}

const LEVEL_TONE = { muted: 'text-text-muted', warn: 'text-warning', error: 'text-danger-text' } as const;

export function ProblemHostLogs({ sessionId, occurredAt }: { sessionId: string | null; occurredAt: string | null }) {
  const m = useMessage();
  const url =
    sessionId && occurredAt
      ? `${sessionLogsUrl(sessionId)}?around=${encodeURIComponent(occurredAt)}&windowMs=${WINDOW_MS}`
      : null;
  const logs = useFetchJson<SessionLogsData>(url);
  const lines = (logs.data?.lines ?? []).map(parseLine);
  if (!sessionId || lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-[6px]" data-problem-host-logs>
      <div className="flex flex-wrap items-baseline gap-x-[12px] gap-y-[2px] text-[12px] leading-[16px] text-text-muted">
        <h3>{m({ key: 'sessionReading.hostLogs', params: {} })}</h3>
        <span>
          {m({
            key: 'sessionReading.hostLogsSpan',
            params: { seconds: WINDOW_MS / 1000, session: sessionId.slice(0, SHORT_ID_LENGTH), n: lines.length },
          })}
        </span>
      </div>
      <ol className="overflow-x-auto rounded-sm bg-tag px-[14px] py-[12px] font-mono text-[12px] leading-[20px]">
        {lines.map((line, index) => (
          <li
            key={index}
            className="flex flex-wrap gap-x-[16px] max-sm:gap-x-[10px] sm:flex-nowrap"
            data-log-level={line.level || undefined}
          >
            <span className="w-[92px] shrink-0 whitespace-nowrap text-text-muted">{line.time}</span>
            <span className={`w-[48px] shrink-0 ${LEVEL_TONE[line.tone]}`}>{line.level}</span>
            <span
              className={`min-w-0 break-words max-sm:basis-full sm:flex-1 ${line.tone === 'error' ? 'text-danger-text' : 'text-text'}`}
            >
              {line.message}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
