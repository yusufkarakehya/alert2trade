import { afterEach, expect, it, vi } from 'vitest';
import { startSignalServer, type SignalServer } from '../../src/main/signalServer.js';
import type { TelegramChat } from '../../src/main/store.js';
import { createTelegram } from '../../src/main/telegram.js';
import { createTunnel, type TunnelListener } from '../../src/main/tunnel.js';

let server: SignalServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
  vi.useRealTimers();
});
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

it('accepts only POST /signal with body size and rate limits', async () => {
  const got = vi.fn();
  server = await startSignalServer(got, Date.now, (body) => body === 'known');
  const url = `http://127.0.0.1:${server.port}`;
  const post = (path: string, body: string) => fetch(url + path, { method: 'POST', body }).then((r) => r.status, () => 413);
  expect(await fetch(`${url}/signal`).then((r) => r.status)).toBe(404);
  expect(await post('/', 'x')).toBe(404);
  expect(await post('/signal', '{"a":1}')).toBe(202);
  expect(got).toHaveBeenCalledExactlyOnceWith('{"a":1}');
  expect(await post('/signal', 'x'.repeat(200_000))).toBe(413);
  expect(got).toHaveBeenCalledTimes(1);
  const codes: number[] = [];
  for (let i = 0; i < 70; i++) codes.push(await post('/signal', 'y'));
  expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(10);
  expect(await post('/signal', 'known')).toBe(202);
});

it('excludes probes from signals and fails if a probe reaches another destination', async () => {
  const got = vi.fn();
  server = await startSignalServer(got);
  expect(await server.ping(`http://127.0.0.1:${server.port}/signal`, fetch)).toBeGreaterThanOrEqual(0);
  expect(got).not.toHaveBeenCalled();
  await expect(server.ping('https://x/signal', (async () => new Response('', { status: 200 })) as any)).rejects.toThrow('did not reach');
});

it('tunnel: closes old connection and reconnects after disconnect, stops retrying when stopped', async () => {
  vi.useFakeTimers();
  let drop!: () => void;
  const close = vi.fn(async () => {});
  const open = vi.fn(async (): Promise<TunnelListener> => ({ url: () => 'https://a.ngrok.app', join: () => new Promise((r) => (drop = r)), close }));
  const t = createTunnel(open, () => {});
  expect(await t.start('tok', 1)).toEqual({ status: 'ok', url: 'https://a.ngrok.app/signal' });
  drop();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(open).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  expect(t.status().status).toBe('connecting');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(open).toHaveBeenCalledTimes(2);
  expect(t.status().status).toBe('ok');
  await t.stop();
  drop();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(open).toHaveBeenCalledTimes(2);
  expect(t.status()).toEqual({ status: 'off' });
  expect(close).toHaveBeenCalledTimes(2);
});

it('tunnel: immediate disconnects do not accumulate addresses', async () => {
  vi.useFakeTimers();
  let alive = 0;
  let most = 0;
  const open = vi.fn(async (): Promise<TunnelListener> => {
    most = Math.max(most, ++alive);
    return { url: () => 'https://a.ngrok.app', join: async () => {}, close: async () => void alive-- };
  });
  const t = createTunnel(open, () => {});
  await t.start('tok', 1);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(open).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(80_000);
  expect(open).toHaveBeenCalledTimes(4);
  expect(most).toBe(1);
  await t.stop();
  expect(alive).toBe(0);
});

it('tunnel: explains invalid code and retries in background', async () => {
  vi.useFakeTimers();
  const open = vi.fn(async () => {
    throw new Error('authentication failed: ERR_NGROK_105 secret-token');
  });
  const t = createTunnel(open as any, () => {});
  const s = await t.start('secret-token', 1);
  expect(s.status).toBe('error');
  expect(s.error).toContain('did not accept');
  expect(s.error).not.toContain('secret-token');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(open).toHaveBeenCalledTimes(2);
  await t.stop();
});

it.each([
  ["Cannot find module '@ngrok/ngrok-darwin-arm64'", 'could not start on this computer'],
  ['failed to connect session: tls handshake error', 'Could not reach ngrok'],
  ['authentication failed: verify your email ERR_NGROK_9999', 'ngrok refused'],
])('tunnel: shows unknown error cause without leaking code: %s', async (message, expected) => {
  vi.useFakeTimers();
  const t = createTunnel((async () => { throw new Error(`${message} secret-token`); }) as any, () => {});
  const s = await t.start('secret-token', 1);
  expect(s.error).toContain(expected);
  expect(s.error).toContain(message);
  expect(s.error).not.toContain('secret-token');
  await t.stop();
});

function telegramWorld() {
  const chats: TelegramChat[] = [];
  const sent: { chat_id: string; text: string }[] = [];
  const queue: any[] = [];
  let id = 0;
  const onSignal = vi.fn(async () => 'Done');
  const fetchFn = (async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }));
    if (url.includes('/botBAD/')) return new Response(JSON.stringify({ ok: false, error_code: 401 }), { status: 401 });
    if (url.endsWith('/getMe')) return ok({ username: 'my_bot' });
    if (url.endsWith('/sendMessage')) return sent.push(body), ok({});
    await tick(2);
    if (init.signal.aborted) throw new Error('aborted');
    return ok(queue.filter((u) => u.update_id >= body.offset));
  }) as unknown as typeof fetch;
  const tg = createTelegram({ fetch: fetchFn, chats: async () => chats, addChat: async (c) => void chats.push(c), onSignal, onChange: () => {}, sleep: () => tick(1) });
  const message = (chat: object, text: string, kind = 'message') =>
    queue.push({ update_id: ++id, [kind]: { message_id: id, date: 1_800_000_000, chat, text } });
  return { tg, chats, sent, onSignal, message };
}

it('telegram: unpaired chats, invalid codes and groups cannot open trades', async () => {
  const w = telegramWorld();
  await w.tg.connect('T');
  w.tg.newPairingCode();
  const code = w.tg.status().pairingCode!;
  w.message({ id: 5, type: 'private', first_name: 'X' }, 'BUY BTCUSDT');
  w.message({ id: 6, type: 'private' }, 'AAAAAAAA');
  w.message({ id: 7, type: 'supergroup', title: 'g' }, code);
  await tick(40);
  expect(w.chats).toEqual([]);
  expect(w.onSignal).not.toHaveBeenCalled();
  w.message({ id: 8, type: 'private', first_name: 'Me' }, code);
  await tick(40);
  expect(w.chats).toEqual([{ id: '8', title: 'Me', kind: 'private' }]);
  expect(w.tg.status().pairingCode).toBeUndefined();
  // Code is single-use.
  w.message({ id: 9, type: 'private' }, code);
  w.message({ id: 8, type: 'private' }, 'BUY BTCUSDT');
  await tick(40);
  expect(w.chats).toHaveLength(1);
  expect(w.onSignal).toHaveBeenCalledExactlyOnceWith({ source: 'T', chatId: '8', messageId: 6, text: 'BUY BTCUSDT', time: new Date(1_800_000_000_000) });
  expect(w.sent.at(-1)).toEqual({ chat_id: '8', text: 'Done' });
  await w.tg.stop();
});

it('telegram: revokes code after consecutive wrong attempts and errors on invalid token', async () => {
  const w = telegramWorld();
  await expect(w.tg.connect('BAD')).rejects.toThrow('did not accept');
  await w.tg.connect('T');
  w.tg.newPairingCode();
  const code = w.tg.status().pairingCode!;
  for (let i = 0; i < 10; i++) w.message({ id: 5, type: 'private' }, `WRONG${i}`);
  w.message({ id: 5, type: 'private' }, code);
  await tick(60);
  expect(w.chats).toEqual([]);
  expect(w.tg.status().pairingCode).toBeUndefined();
  await w.tg.stop();
});
