import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

export type LogLevel = 'info' | 'warn' | 'error';

/** What `logFileInfo()` reports: where the log goes and why it last failed. */
export interface LogFileInfo {
  enabled: boolean;
  directory: string;
  file: string;
  error: string | null;
}

export interface LogFileOptions {
  /** Folder the files live in; created when missing. */
  directory: string;
  /** Size of one file in bytes; a full file is rotated before the next line. */
  maxFileBytes: number;
  /** Rotated files kept beside the current one. */
  maxFiles: number;
}

/** Name of the file being written; rotated files are `nest.1.log`, `nest.2.log`, … */
export const LOG_FILE_NAME = 'nest.log';

function rotatedName(index: number): string {
  return `nest.${index}.log`;
}

/**
 * One append-only text file with size rotation.
 *
 * Every line is queued on a promise chain, so lines reach the disk in the order
 * they were written and the caller never waits for I/O. Nothing here throws: a
 * folder that cannot be created or a disk that is full leaves `error` set and
 * the line dropped, because a diagnostic log must never take the app down.
 */
export class LogFile {
  /** Path of the file being written. */
  readonly file: string;
  private readonly directory: string;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private tail: Promise<void> = Promise.resolve();
  private bytes: number | null = null;
  private lastError: string | null = null;
  private closed = false;

  constructor(options: LogFileOptions) {
    this.directory = options.directory;
    this.maxFileBytes = Math.max(1, Math.floor(options.maxFileBytes));
    this.maxFiles = Math.max(1, Math.floor(options.maxFiles));
    this.file = path.join(options.directory, LOG_FILE_NAME);
  }

  /** Why the last write failed, or null while everything is fine. */
  get error(): string | null {
    return this.lastError;
  }

  /** Queues one line. Does nothing after `close()`. */
  write(level: LogLevel, scope: string, message: string): void {
    if (this.closed) return;
    const line = `${new Date().toISOString()} ${level} ${scope} ${message.replace(/[\r\n]+/g, ' ')}`;
    this.tail = this.tail.then(() => this.append(line));
  }

  /** Resolves once every queued line is on disk (or dropped). */
  flush(): Promise<void> {
    return this.tail;
  }

  /** Size of the current file in bytes; 0 while it does not exist. */
  async size(): Promise<number> {
    await this.tail;
    return (await stat(this.file).catch(() => null))?.size ?? 0;
  }

  /** Stops accepting lines and resolves once the queue is drained. */
  async close(): Promise<void> {
    this.closed = true;
    await this.tail;
  }

  private async append(line: string): Promise<void> {
    try {
      const size = Buffer.byteLength(line) + 1;
      if (this.bytes === null) {
        await mkdir(this.directory, { recursive: true });
        this.bytes = (await stat(this.file).catch(() => null))?.size ?? 0;
      }
      // A full file is rotated first; a line larger than the limit still goes
      // into an empty file, so one huge line cannot rotate forever.
      if (this.bytes > 0 && this.bytes + size > this.maxFileBytes) {
        await this.rotate();
        this.bytes = 0;
      }
      await appendFile(this.file, `${line}\n`, 'utf8');
      this.bytes += size;
      this.lastError = null;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
    }
  }

  /** `nest.log` becomes `nest.1.log`, every older file moves up, the oldest is dropped. */
  private async rotate(): Promise<void> {
    await unlink(path.join(this.directory, rotatedName(this.maxFiles))).catch(() => undefined);
    for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
      await rename(
        path.join(this.directory, rotatedName(index)),
        path.join(this.directory, rotatedName(index + 1)),
      ).catch(() => undefined);
    }
    await rename(this.file, path.join(this.directory, rotatedName(1)));
  }
}

export interface LoggingConfig extends LogFileOptions {
  /** Off by default: while false nothing is written and `log()` does nothing. */
  enabled: boolean;
  /** One line per git command with its duration and queue wait. */
  verbose: boolean;
}

let config: LoggingConfig | null = null;
let file: LogFile | null = null;

/**
 * Replaces the logging configuration. The switch itself is synchronous: after
 * the call `log()` already writes to the new file (or to nothing). The returned
 * promise resolves once the previous file is closed and the first line of the
 * new one is queued.
 */
export function configureLogging(next: LoggingConfig): Promise<void> {
  const previous = file;
  config = next;
  file = next.enabled ? new LogFile(next) : null;
  if (file) {
    file.write(
      'info',
      'logging',
      `enabled directory=${next.directory} maxFileBytes=${next.maxFileBytes} maxFiles=${next.maxFiles} verbose=${next.verbose}`,
    );
  }
  return previous ? previous.close() : Promise.resolve();
}

/** True while logging is on. */
export function loggingEnabled(): boolean {
  return file !== null;
}

/** True while every git command is logged. */
export function loggingVerbose(): boolean {
  return file !== null && config?.verbose === true;
}

/** Writes one line; a no-op while logging is off. */
export function log(level: LogLevel, scope: string, message: string): void {
  file?.write(level, scope, message);
}

/** Where the log goes and why it last failed; the folder is the configured one even while off. */
export function logFileInfo(): LogFileInfo {
  const directory = config?.directory ?? '';
  return {
    enabled: file !== null,
    directory,
    file: file?.file ?? (directory ? path.join(directory, LOG_FILE_NAME) : ''),
    error: file?.error ?? null,
  };
}

/** Size of the current log file in bytes; 0 while logging is off or the file does not exist. */
export async function logFileSize(): Promise<number> {
  return file ? file.size() : 0;
}

/** Resolves once every queued line is on disk. */
export function flushLogging(): Promise<void> {
  return file ? file.flush() : Promise.resolve();
}

/** Stops logging and closes the file. */
export async function closeLogging(): Promise<void> {
  const previous = file;
  file = null;
  config = null;
  await previous?.close();
}
