/** Only public endpoint: `POST /signal`. Listen only on 127.0.0.1 and expose it through an internet tunnel. */
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { MAX_BODY_BYTES } from '../core/signals/parse.js';

const MAX_PER_MINUTE = 60;

export interface SignalServer {
  port: number;
  /** Send a test request to the address and return elapsed time (ms) if it reaches us. */
  ping(url: string, fetchFn: typeof fetch): Promise<number>;
  close(): Promise<void>;
}

export async function startSignalServer(onSignal: (text: string) => void, now = Date.now, authenticated = (_text: string) => false): Promise<SignalServer> {
  const pings = new Map<string, () => void>();
  let windowStart = 0;
  let count = 0;
  let valid = 0;
  let invalid = 0;

  const server: Server = createServer((req, res) => {
    const reply = (status: number) => {
      res.writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
      res.end();
    };
    if (req.method !== 'POST' || req.url !== '/signal') return reply(404);
    if (now() - windowStart >= 60_000) {
      windowStart = now();
      count = valid = invalid = 0;
    }
    if (++count > 10 * MAX_PER_MINUTE) return reply(429);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY_BYTES) chunks.push(c);
      else if (!res.headersSent) {
        reply(413);
        req.destroy();
      }
    });
    req.on('error', () => {});
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) return;
      const text = Buffer.concat(chunks).toString('utf8');
      const arrived = pings.get(text);
      // TradingView waits only a few seconds. Respond before the order completes.
      if (!arrived && (authenticated(text) ? ++valid : ++invalid) > MAX_PER_MINUTE) return reply(429);
      reply(202);
      if (arrived) arrived();
      else onSignal(text);
    });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 50;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    port: (server.address() as AddressInfo).port,
    async ping(url, fetchFn) {
      const body = `ping:${randomBytes(16).toString('hex')}`;
      const started = now();
      let ms = -1;
      pings.set(body, () => (ms = now() - started));
      try {
        const res = await fetchFn(url, { method: 'POST', body, signal: AbortSignal.timeout(15_000) });
        if (ms < 0) throw new Error(`The address answered (${res.status}), but the test did not reach this app.`);
        return ms;
      } finally {
        pings.delete(body);
      }
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
