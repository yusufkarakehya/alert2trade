import pino, { type Logger } from 'pino';

/**
 * Last defense against logging secrets. Values at these paths are logged as "[hidden]".
 * (No known leaks. This guards against accidental object logging in future.)
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-internal-token"]',
  'req.headers["x-mbx-apikey"]',
  'headers.authorization',
  'headers["x-mbx-apikey"]',
  '*.api_key',
  '*.api_secret',
  '*.api_passphrase',
  '*.apiKey',
  '*.apiSecret',
  '*.secret',
  '*.signature',
  '*.listenKey',
  '*.webhook_token',
  '*.token',
  'api_key',
  'api_secret',
  'apiKey',
  'apiSecret',
  'secret',
  'signature',
  'listenKey',
  'webhook_token',
];

/** error/fatal log entry sent to admin notifications (notify/adminAlerts.ts). */
export interface ErrorLogEvent {
  level: number;
  msg: string;
  err?: string;
}

let errorSink: ((e: ErrorLogEvent) => void) | null = null;

/** Registers a callback for every log at error level or higher (null disables it). */
export function setErrorSink(fn: ((e: ErrorLogEvent) => void) | null): void {
  errorSink = fn;
}

const ERROR_LEVEL = 50;

/** Extracts message and error text from pino logMethod arguments. */
export function toErrorLogEvent(args: unknown[], level: number): ErrorLogEvent {
  const [first, second] = args;
  if (typeof first === 'string') return { level, msg: first };
  if (first instanceof Error) {
    return { level, msg: typeof second === 'string' ? second : first.message, err: first.message };
  }
  const obj = first && typeof first === 'object' ? (first as { err?: unknown }) : undefined;
  const e = obj?.err;
  const err = e instanceof Error ? e.message : typeof e === 'string' ? e : undefined;
  return { level, msg: typeof second === 'string' ? second : '', ...(err ? { err } : {}) };
}

export const logger: Logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: { paths: REDACT_PATHS, censor: '[hidden]' },
  hooks: {
    logMethod(args, method, level) {
      if (level >= ERROR_LEVEL && errorSink) {
        // Never let notifications break logging
        try {
          errorSink(toErrorLogEvent(args, level));
        } catch {
          /* ignore */
        }
      }
      return method.apply(this, args);
    },
  },
});

export type { Logger };
