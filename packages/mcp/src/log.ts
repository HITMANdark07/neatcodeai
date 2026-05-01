import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface LoggerOptions {
  filePath?: string;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const filePath = options.filePath;
  if (filePath) {
    const dir = dirname(filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  const write = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    const ts = new Date().toISOString();
    const payload =
      fields && Object.keys(fields).length
        ? `${msg} ${JSON.stringify(fields)}`
        : msg;
    const line = `[${ts}] [${level}] ${payload}\n`;
    process.stderr.write(line);
    if (filePath) {
      try {
        appendFileSync(filePath, line);
      } catch {
        // swallow file write errors — stderr already has the line
      }
    }
  };

  return {
    info: (m, f) => write('INFO', m, f),
    warn: (m, f) => write('WARN', m, f),
    error: (m, f) => write('ERROR', m, f),
  };
}
