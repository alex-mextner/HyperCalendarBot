// src/utils/logger.ts
import { hostname } from 'node:os';
import pino from 'pino';
import { z } from 'zod';
import { jsonCodec } from './json-codec.ts';
import { createLogSanitizer } from './log-sanitizer.ts';

const service = 'hyper-calendar-bot';
const environment = process.env.NODE_ENV ?? 'production';
const logRecord = jsonCodec(z.record(z.string(), z.json()));
export const logSanitizer = createLogSanitizer((line) => logRecord.parse(line), service);

export const logger = pino({
  level: process.env.LOG_LEVEL || (environment === 'test' ? 'silent' : environment === 'production' ? 'info' : 'debug'),
  base: {
    service,
    environment,
    pid: process.pid,
    hostname: hostname(),
    ...(process.env.BUILD_SHA && { version: process.env.BUILD_SHA }),
  },
  serializers: { err: pino.stdSerializers.errWithCause, error: pino.stdSerializers.errWithCause },
  hooks: { streamWrite: logSanitizer.line },
  transport:
    environment === 'development' && process.stdout.isTTY
      ? { target: 'pino-pretty', options: { colorize: true } }
      : undefined,
});

export const botLogger = logger.child({ module: 'bot' });
export const dbLogger = logger.child({ module: 'db' });
export const cmdLogger = logger.child({ module: 'cmd' });
export const notifyLogger = logger.child({ module: 'notify' });
export const syncLogger = logger.child({ module: 'sync' });
export const webLogger = logger.child({ module: 'web' });
export const imageLogger = logger.child({ module: 'image' });

const alreadySaid = new Set<string>();

/**
 * Says something once per process, keyed by `key`. For conditions that are read
 * on a hot path but only change on restart — a misconfigured provider order is
 * re-read on every AI request, and repeating its warning on every round buries
 * the incident the warning exists to announce.
 */
export function logOnce(key: string, say: () => void): void {
  if (alreadySaid.has(key)) return;
  alreadySaid.add(key);
  say();
}

/**
 * Forgets what has been said. For tests: the set is process-global, so without
 * this the first test to trigger a message silences it for every later one, and
 * which test that is depends on execution order.
 */
export function resetLogOnce(): void {
  alreadySaid.clear();
}
