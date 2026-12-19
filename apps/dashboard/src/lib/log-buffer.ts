import type { BuildLogLine, LogStream } from './types.js';

export const DEFAULT_MAX_LOG_LINES = 2000;

export interface LogBufferState {
  lines: BuildLogLine[];
  droppedCount: number;
  lastSequence: number;
  seenSequences: Set<number>;
}

export function createLogBuffer(): LogBufferState {
  return {
    lines: [],
    droppedCount: 0,
    lastSequence: 0,
    seenSequences: new Set(),
  };
}

/**
 * Appends incoming log lines while preserving sequence order, deduplicating
 * overlapping backfill/WebSocket events, and enforcing a bounded memory cap.
 */
export function appendLogLines(
  state: LogBufferState,
  incoming: readonly BuildLogLine[],
  maxLines = DEFAULT_MAX_LOG_LINES,
): LogBufferState {
  if (incoming.length === 0) return state;

  let nextLines: BuildLogLine[] | null = null;
  let nextSeen: Set<number> | null = null;
  let lastSequence = state.lastSequence;
  let droppedCount = state.droppedCount;
  let needsSort = false;

  for (const entry of incoming) {
    if (entry.sequence > 0 && state.seenSequences.has(entry.sequence)) {
      continue;
    }
    if (entry.sequence > 0 && nextSeen?.has(entry.sequence)) {
      continue;
    }
    if (!nextLines) {
      nextLines = state.lines.slice();
      nextSeen = new Set(state.seenSequences);
    }
    if (entry.sequence > 0) {
      nextSeen!.add(entry.sequence);
    }
    if (entry.sequence > 0 && entry.sequence < lastSequence) {
      needsSort = true;
    }
    if (entry.sequence > lastSequence) {
      lastSequence = entry.sequence;
    }
    nextLines.push(entry);
  }

  if (!nextLines || !nextSeen) return state;

  if (needsSort) {
    nextLines.sort((a, b) => a.sequence - b.sequence);
  }

  if (nextLines.length > maxLines) {
    const excess = nextLines.length - maxLines;
    nextLines = nextLines.slice(excess);
    droppedCount += excess;
    // Keep seenSequences bounded to retained lines + high watermark via lastSequence check
    // while retaining exact membership only for lines currently in the window.
    const trimmedSeen = new Set<number>();
    for (const item of nextLines) {
      if (item.sequence > 0) trimmedSeen.add(item.sequence);
    }
    nextSeen = trimmedSeen;
  }

  return {
    lines: nextLines,
    droppedCount,
    lastSequence,
    seenSequences: nextSeen,
  };
}

export function filterLogLines(
  lines: readonly BuildLogLine[],
  streamFilter: 'all' | LogStream,
  searchQuery: string,
): BuildLogLine[] {
  const query = searchQuery.trim().toLowerCase();
  return lines.filter((line) => {
    if (streamFilter !== 'all' && line.stream !== streamFilter) {
      return false;
    }
    if (query !== '' && !line.line.toLowerCase().includes(query)) {
      return false;
    }
    return true;
  });
}

export function serializeLogLines(lines: readonly BuildLogLine[]): string {
  return lines.map((entry) => `[${entry.stream}] ${entry.line}`).join('\n');
}
