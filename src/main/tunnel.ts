/** Fixed address via the user's ngrok account. Automatically retries failed or dropped connections. */
import type { LinkState } from '../shared/api.js';

export interface TunnelListener {
  url(): string | null;
  /** Returns when the tunnel closes. */
  join(): Promise<void>;
  close(): Promise<void>;
}

export type OpenTunnel = (token: string, port: number) => Promise<TunnelListener>;

export interface TunnelStatus {
  status: LinkState;
  url?: string;
  error?: string;
}

const RETRY_MS = [5_000, 15_000, 60_000, 120_000];
/** A connection lasting this long is healthy. Reset the backoff on disconnect. */
const STABLE_MS = 60_000;

function explain(err: unknown, token: string): string {
  const text = (err instanceof Error ? err.message : String(err)).replaceAll(token, '***');
  // Keep the cause visible by including ngrok's own message for unknown errors.
  const details = ` Details: ${text.replace(/\s+/g, ' ').trim().slice(0, 300)}`;
  if (/Cannot find|dlopen|native binding/i.test(text)) return `The ngrok part of the app could not start on this computer.${details}`;
  if (/ERR_NGROK_108/i.test(text)) return 'This ngrok account is already in use on another computer. Close it there first.';
  if (/ERR_NGROK_(334|725|727)/i.test(text)) return 'ngrok reports that this address or the monthly free quota is in use. Check your ngrok dashboard.';
  if (/ERR_NGROK_10[57]\b/i.test(text)) return 'ngrok did not accept this code. Copy it again from the ngrok page.';
  if (/ERR_NGROK_|authentication failed/i.test(text)) return `ngrok refused the connection.${details}`;
  return `Could not reach ngrok. Check your internet connection; some office networks block it.${details}`;
}

export function createTunnel(open: OpenTunnel, onChange: () => void) {
  let current: TunnelStatus = { status: 'off' };
  let generation = 0;
  let listener: TunnelListener | null = null;
  let timer: NodeJS.Timeout | undefined;

  const set = (s: TunnelStatus) => {
    current = s;
    onChange();
  };

  const retry = (token: string, port: number, gen: number, tries: number) => {
    timer = setTimeout(() => void attempt(token, port, gen, tries + 1), RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]);
  };

  async function attempt(token: string, port: number, gen: number, tries: number): Promise<void> {
    try {
      const l = await open(token, port);
      if (gen !== generation) return void (await l.close().catch(() => {}));
      const base = l.url();
      if (!base) {
        await l.close().catch(() => {});
        throw new Error('no url');
      }
      listener = l;
      const openedAt = Date.now();
      set({ status: 'ok', url: `${base.replace(/\/$/, '')}/signal` });
      // Wait for the previous connection to close before opening another. Delay retries after immediate disconnects.
      const again = async () => {
        if (gen !== generation) return;
        listener = null;
        set({ status: 'connecting', url: current.url });
        await l.close().catch(() => {});
        if (gen === generation) retry(token, port, gen, Date.now() - openedAt > STABLE_MS ? 0 : tries);
      };
      void l.join().then(again, again);
    } catch (err) {
      if (gen !== generation) return;
      set({ status: 'error', error: explain(err, token) });
      retry(token, port, gen, tries);
    }
  }

  async function stop(): Promise<void> {
    generation++;
    clearTimeout(timer);
    const l = listener;
    listener = null;
    if (l) await l.close().catch(() => {});
    set({ status: 'off' });
  }

  return {
    status: () => current,
    /** Waits for the first attempt and keeps retrying in the background on failure. */
    async start(token: string, port: number): Promise<TunnelStatus> {
      await stop();
      set({ status: 'connecting' });
      await attempt(token, port, generation, 0);
      return current;
    },
    stop,
  };
}

export type Tunnel = ReturnType<typeof createTunnel>;
