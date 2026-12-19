import fs from 'node:fs';
import path from 'node:path';
import { redactString, redactValue, type LogLevel } from '@meowdeploy/shared';

const LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  component: string;
  message: string;
  fields?: Record<string, unknown>;
}

export class BoundedLogBuffer {
  private readonly capacity: number;
  private readonly items: (LogEntry | undefined)[];
  private head = 0;
  private count = 0;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError('BoundedLogBuffer capacity must be a positive integer.');
    }
    this.capacity = capacity;
    this.items = new Array<LogEntry | undefined>(capacity);
  }

  public push(entry: LogEntry): void {
    const index = (this.head + this.count) % this.capacity;
    if (this.count < this.capacity) {
      this.items[index] = entry;
      this.count += 1;
    } else {
      this.items[this.head] = entry;
      this.head = (this.head + 1) % this.capacity;
    }
  }

  public getAll(filter?: { level?: LogLevel; component?: string; search?: string }): LogEntry[] {
    const result: LogEntry[] = [];
    const minPriority = filter?.level ? LEVEL_PRIORITY[filter.level] : 0;
    const searchLower = filter?.search?.toLowerCase();

    for (let i = 0; i < this.count; i += 1) {
      const entry = this.items[(this.head + i) % this.capacity];
      if (!entry) continue;
      if (LEVEL_PRIORITY[entry.level] < minPriority) continue;
      if (filter?.component && entry.component !== filter.component) continue;
      if (searchLower) {
        const hay = `${entry.component} ${entry.message} ${entry.fields ? JSON.stringify(entry.fields) : ''}`.toLowerCase();
        if (!hay.includes(searchLower)) continue;
      }
      result.push(entry);
    }

    return result;
  }

  public get size(): number {
    return this.count;
  }

  public get maxCapacity(): number {
    return this.capacity;
  }

  public clear(): void {
    this.items.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

export interface LogSink {
  write(entry: LogEntry, serialized: string): void;
  close?(): void;
}

export class FileLogSink implements LogSink {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private fd: number | null = null;
  private currentSize = 0;

  constructor(filePath: string, options?: { maxBytes?: number }) {
    this.filePath = path.resolve(filePath);
    this.maxBytes = options?.maxBytes ?? 10 * 1024 * 1024;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    this.openFile();
  }

  private openFile(): void {
    this.fd = fs.openSync(this.filePath, 'a', 0o600);
    fs.fchmodSync(this.fd, 0o600);
    const stat = fs.fstatSync(this.fd);
    this.currentSize = stat.size;
  }

  private rotateIfNeeded(incomingBytes: number): void {
    if (this.currentSize + incomingBytes <= this.maxBytes) return;
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }
    const backupPath = `${this.filePath}.1`;
    if (fs.existsSync(this.filePath)) {
      fs.renameSync(this.filePath, backupPath);
      fs.chmodSync(backupPath, 0o600);
    }
    this.openFile();
  }

  public write(_entry: LogEntry, serialized: string): void {
    const line = `${serialized}\n`;
    const buf = Buffer.from(line, 'utf8');
    this.rotateIfNeeded(buf.byteLength);
    if (this.fd === null) {
      this.openFile();
    }
    fs.writeSync(this.fd!, buf);
    this.currentSize += buf.byteLength;
  }

  public close(): void {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }
  }
}

export class StreamLogSink implements LogSink {
  private readonly writable: Pick<NodeJS.WritableStream, 'write'>;

  constructor(writable: Pick<NodeJS.WritableStream, 'write'>) {
    this.writable = writable;
  }

  public write(_entry: LogEntry, serialized: string): void {
    this.writable.write(`${serialized}\n`);
  }
}

export interface LoggerOptions {
  level?: LogLevel;
  component?: string;
  buffer?: BoundedLogBuffer;
  sinks?: readonly LogSink[];
  extraSecrets?: readonly string[];
  baseFields?: Record<string, unknown>;
}

export class Logger {
  private readonly level: LogLevel;
  private readonly minPriority: number;
  private readonly component: string;
  public readonly buffer: BoundedLogBuffer;
  private readonly sinks: readonly LogSink[];
  private readonly extraSecrets: readonly string[];
  private readonly baseFields: Record<string, unknown>;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? 'info';
    this.minPriority = LEVEL_PRIORITY[this.level];
    this.component = options.component ?? 'platform';
    this.buffer = options.buffer ?? new BoundedLogBuffer(1_000);
    this.sinks = options.sinks ?? [];
    this.extraSecrets = options.extraSecrets ?? [];
    this.baseFields = options.baseFields ?? {};
  }

  public child(component: string, fields?: Record<string, unknown>): Logger {
    return new Logger({
      level: this.level,
      component: `${this.component}.${component}`,
      buffer: this.buffer,
      sinks: this.sinks,
      extraSecrets: this.extraSecrets,
      baseFields: { ...this.baseFields, ...(fields ?? {}) },
    });
  }

  public log(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
    if (LEVEL_PRIORITY[level] < this.minPriority) return;

    const mergedFields =
      Object.keys(this.baseFields).length > 0 || (fields && Object.keys(fields).length > 0)
        ? (redactValue(
            { ...this.baseFields, ...(fields ?? {}) },
            { extraSecrets: this.extraSecrets },
          ) as Record<string, unknown>)
        : undefined;

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      component: this.component,
      message: redactString(message, this.extraSecrets),
      ...(mergedFields !== undefined ? { fields: mergedFields } : {}),
    };

    this.buffer.push(entry);

    if (this.sinks.length > 0) {
      const serialized = JSON.stringify(entry);
      for (const sink of this.sinks) {
        try {
          sink.write(entry, serialized);
        } catch {
          // Never crash the platform because a log sink failed.
        }
      }
    }
  }

  public debug(message: string, fields?: Record<string, unknown>): void {
    this.log('debug', message, fields);
  }

  public info(message: string, fields?: Record<string, unknown>): void {
    this.log('info', message, fields);
  }

  public warn(message: string, fields?: Record<string, unknown>): void {
    this.log('warn', message, fields);
  }

  public error(message: string, fields?: Record<string, unknown>): void {
    this.log('error', message, fields);
  }

  public close(): void {
    for (const sink of this.sinks) {
      sink.close?.();
    }
  }
}

export function createLogger(options: LoggerOptions = {}): Logger {
  return new Logger(options);
}
