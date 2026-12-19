import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, ArrowDown } from 'lucide-react';
import { filterLogLines, serializeLogLines } from '../lib/log-buffer';
import type { BuildLogLine, LogStream } from '../lib/types';

export function LogViewer({
  lines,
  droppedCount = 0,
  statusLabel,
  statusTone = 'neutral',
  compact = false,
  emptyText = 'No log lines recorded yet.',
}: {
  lines: readonly BuildLogLine[];
  droppedCount?: number;
  statusLabel?: string;
  statusTone?: 'ok' | 'warn' | 'danger' | 'neutral';
  compact?: boolean;
  emptyText?: string;
}) {
  const [streamFilter, setStreamFilter] = useState<'all' | LogStream>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [copied, setCopied] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const filtered = useMemo(
    () => filterLogLines(lines, streamFilter, searchQuery),
    [lines, streamFilter, searchQuery],
  );

  useEffect(() => {
    if (!autoScroll) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [filtered.length, autoScroll]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (!nearBottom && autoScroll) {
      setAutoScroll(false);
    } else if (nearBottom && !autoScroll) {
      setAutoScroll(true);
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(serializeLogLines(filtered));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable on non-secure origins; fail quietly without faking copy.
    }
  };

  const jumpToBottom = () => {
    setAutoScroll(true);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  return (
    <div className="log-viewer">
      <div className="log-toolbar">
        <div className="log-toolbar-group" role="group" aria-label="Log stream filter">
          {(['all', 'stdout', 'stderr', 'system'] as const).map((stream) => (
            <button
              key={stream}
              type="button"
              className={`log-filter-btn${streamFilter === stream ? ' active' : ''}`}
              aria-pressed={streamFilter === stream}
              onClick={() => setStreamFilter(stream)}
            >
              {stream === 'all' ? 'All' : stream}
            </button>
          ))}
        </div>

        <div className="log-toolbar-group">
          {statusLabel && (
            <span
              className="tabular"
              style={{
                fontSize: 12,
                color:
                  statusTone === 'ok'
                    ? '#52d699'
                    : statusTone === 'warn'
                      ? '#f0bd63'
                      : statusTone === 'danger'
                        ? '#f59494'
                        : 'var(--log-muted)',
              }}
            >
              {statusLabel}
            </span>
          )}
          <input
            type="search"
            className="log-search"
            aria-label="Filter log lines"
            placeholder="Filter logs…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          <button
            type="button"
            className={`log-filter-btn${autoScroll ? ' active' : ''}`}
            onClick={jumpToBottom}
            aria-pressed={autoScroll}
            title="Jump to latest log line"
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <ArrowDown size={12} aria-hidden="true" />
              Follow
            </span>
          </button>
          <button
            type="button"
            className="log-filter-btn"
            onClick={() => void handleCopy()}
            disabled={filtered.length === 0}
            aria-label="Copy visible logs"
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
              {copied ? 'Copied' : 'Copy'}
            </span>
          </button>
        </div>
      </div>

      {droppedCount > 0 && (
        <div className="log-truncation tabular">
          Showing the latest {lines.length} lines. {droppedCount} earlier line
          {droppedCount === 1 ? '' : 's'} were trimmed from browser memory.
        </div>
      )}

      <div
        ref={scrollRef}
        className={`log-scroll${compact ? ' log-scroll-compact' : ''}`}
        onScroll={handleScroll}
        role="log"
        aria-live="off"
        aria-label="Deployment logs"
      >
        {filtered.length === 0 ? (
          <div className="log-empty">
            {lines.length > 0 ? 'No log lines match the current filter.' : emptyText}
          </div>
        ) : (
          filtered.map((entry, idx) => (
            <div
              key={`${entry.id ?? entry.sequence}-${idx}`}
              className={`log-line ${entry.stream}`}
            >
              <span className="log-seq tabular">{entry.sequence || idx + 1}</span>
              <span className="log-stream">{entry.stream}</span>
              <span className="log-text">{entry.line}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
