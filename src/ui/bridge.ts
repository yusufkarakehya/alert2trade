import type { z } from 'zod';
import type { Bridge, Command, inputs, Outputs, Result } from '../shared/api.js';
import { text } from './text.js';

declare global {
  interface Window {
    alert2trade?: Bridge;
  }
}

function createUnavailableBridge(): Bridge {
  return {
    async call() {
      return { ok: false, error: text.common.bridgeUnavailable };
    },
    onState() {
      return () => {};
    },
  };
}

/** Resolves the active Bridge. Mock is dynamically imported only in DEV when preload is absent. */
export async function resolveBridge(): Promise<Bridge> {
  if (typeof window !== 'undefined' && window.alert2trade) {
    return window.alert2trade;
  }
  if (import.meta.env.DEV) {
    const { createMockBridgeFromLocation } = await import('./mock.js');
    return createMockBridgeFromLocation();
  }
  return createUnavailableBridge();
}

/** Calls a bridge command and converts any unexpected rejection into a Result error. */
export async function callBridge<C extends Command>(
  bridge: Bridge,
  command: C,
  input?: z.infer<(typeof inputs)[C]>,
): Promise<Result<Outputs[C]>> {
  try {
    return await bridge.call(command, input);
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : text.common.unknownError;
    return { ok: false, error: message };
  }
}
