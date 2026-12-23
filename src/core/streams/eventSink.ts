import { AppError } from '../errors.js';
import type { Logger } from '../log.js';
import type { StreamEvent } from '../trading/types.js';

const RETRY_DELAYS_MS = [500, 1000, 2000] as const;

export interface StreamEventSink {
  sendStreamEvent(ev: StreamEvent): Promise<void>;
}

/** Pass live stream event to handler, retry transient errors and log losses. */
export function createEventSink(
  handle: (ev: StreamEvent) => Promise<unknown>,
  log: Logger,
  sleep: (ms: number) => Promise<void>,
): StreamEventSink {
  return {
    async sendStreamEvent(ev) {
      for (let attempt = 0; ; attempt++) {
        try {
          await handle(ev);
          return;
        } catch (err) {
          const at = { action: ev.action, symbol: ev.symbol, err };
          if (err instanceof AppError && err.status < 500) {
            log.warn(at, '[EventSink] Event rejected');
            return;
          }
          if (attempt >= RETRY_DELAYS_MS.length) {
            log.error(at, '[EventSink] Event processing failed');
            return;
          }
          await sleep(RETRY_DELAYS_MS[attempt]);
        }
      }
    },
  };
}
