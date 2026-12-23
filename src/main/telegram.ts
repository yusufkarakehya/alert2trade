/**
 * The user's own Telegram bot. Process messages only from a private chat or channel paired
 * by one-time code. Reject groups because any member could open trades.
 */
import { randomInt } from 'node:crypto';
import type { LinkState } from '../shared/api.js';
import type { TelegramChat } from './store.js';

const API = 'https://api.telegram.org';
const POLL_SECONDS = 25;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_WRONG_CODES = 10;

export const newCode = (): string => Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

export interface TelegramSignal {
  /** Telegram bot identity. */
  source: string;
  chatId: string;
  messageId: number;
  text: string;
  time: Date;
}

export interface TelegramDeps {
  fetch: typeof fetch;
  chats(): Promise<TelegramChat[]>;
  addChat(chat: TelegramChat): Promise<void>;
  /** Send the returned text as a reply in the private chat. */
  onSignal(signal: TelegramSignal): Promise<string>;
  onChange(): void;
  /** Translate the message into the user's language. */
  say?: (message: string) => string;
  sleep?: (ms: number) => Promise<void>;
}

export interface TelegramStatus {
  status: LinkState;
  botName?: string;
  error?: string;
  pairingCode?: string;
}

class TelegramError extends Error {
  constructor(readonly code: number) {
    super(`Telegram ${code}`);
  }
}

export function createTelegram(deps: TelegramDeps) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let state: TelegramStatus = { status: 'off' };
  let run: { token: string; abort: AbortController } | null = null;
  let loop: Promise<void> = Promise.resolve();
  let wrong = 0;

  const set = (patch: Partial<TelegramStatus>) => {
    state = { ...state, ...patch };
    deps.onChange();
  };

  /** Never include the URL in error messages. It contains the token. */
  async function api(token: string, method: string, body: object, signal?: AbortSignal): Promise<any> {
    let res: Response;
    try {
      res = await deps.fetch(`${API}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout((POLL_SECONDS + 15) * 1000)]) : AbortSignal.timeout(15_000),
      });
    } catch {
      throw new TelegramError(0);
    }
    const json: any = await res.json().catch(() => null);
    if (!json?.ok) throw new TelegramError(json?.error_code ?? res.status);
    return json.result;
  }

  const explain = (err: unknown): string => {
    const code = err instanceof TelegramError ? err.code : 0;
    if (code === 401 || code === 404) return 'Telegram did not accept this token. Copy it again from BotFather.';
    if (code === 409) return 'Another program is already using this Telegram bot. Create a separate bot for this app.';
    return 'Could not reach Telegram. Check your internet connection.';
  };

  const send = async (token: string, chatId: string, text: string): Promise<void> => {
    await api(token, 'sendMessage', { chat_id: chatId, text }).catch(() => {});
  };

  async function handle(token: string, update: any): Promise<void> {
    const msg = update.message ?? update.channel_post;
    const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
    const type = msg?.chat?.type;
    if (!text || (type !== 'private' && type !== 'channel')) return;
    const chatId = String(msg.chat.id);
    if ((await deps.chats()).some((c) => c.id === chatId)) {
      const answer = await deps.onSignal({ source: token.split(':')[0], chatId, messageId: Number(msg.message_id), text, time: new Date(Number(msg.date) * 1000) });
      if (type === 'private') await send(token, chatId, answer);
      return;
    }
    if (!state.pairingCode) return;
    if (text.toUpperCase() !== state.pairingCode) {
      if (type === 'private' && ++wrong >= MAX_WRONG_CODES) set({ pairingCode: undefined });
      return;
    }
    const title = msg.chat.title ?? ([msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(' ') || 'Chat');
    await deps.addChat({ id: chatId, title: String(title).slice(0, 60), kind: type });
    set({ pairingCode: undefined });
    await send(token, chatId, (deps.say ?? String)('Connected to Alert2Trade. Send a signal like: BUY ETH'));
  }

  async function poll(token: string, signal: AbortSignal): Promise<void> {
    let offset = 0;
    let failures = 0;
    while (!signal.aborted) {
      try {
        const updates = await api(
          token,
          'getUpdates',
          { offset, timeout: POLL_SECONDS, allowed_updates: ['message', 'channel_post'] },
          signal,
        );
        failures = 0;
        if (state.status !== 'ok') set({ status: 'ok', error: undefined });
        for (const u of updates) {
          if (signal.aborted) return;
          // The signal pipeline uses the message ID to prevent a second order on redelivery.
          await handle(token, u).catch(() => {});
          offset = u.update_id + 1;
        }
      } catch (err) {
        if (signal.aborted) return;
        set({ status: 'error', error: explain(err) });
        await Promise.race([
          sleep(Math.min(60_000, 3_000 * 2 ** failures++)),
          new Promise((r) => signal.addEventListener('abort', r, { once: true })),
        ]);
      }
    }
  }

  async function stop(): Promise<void> {
    run?.abort.abort();
    run = null;
    await loop;
    set({ status: 'off', botName: undefined, error: undefined, pairingCode: undefined });
  }

  return {
    status: () => state,
    /** Validate the token (throw if invalid), persist it via `save`, then start listening. */
    async connect(token: string, save: () => Promise<void> = async () => {}): Promise<void> {
      let me: any;
      try {
        me = await api(token, 'getMe', {});
      } catch (err) {
        throw new Error(explain(err));
      }
      await stop();
      await save();
      this.listen(token, me.username);
    },
    /** At startup, start the listener even when offline and retry until connected. */
    listen(token: string, botName?: string): void {
      const abort = new AbortController();
      run = { token, abort };
      set({ status: 'connecting', botName, error: undefined });
      if (!botName) void api(token, 'getMe', {}).then((me) => run?.token === token && set({ botName: me.username }), () => {});
      loop = poll(token, abort.signal);
    },
    newPairingCode(): void {
      wrong = 0;
      set({ pairingCode: newCode() });
    },
    async notify(text: string): Promise<void> {
      const token = run?.token;
      if (!token) return;
      for (const c of await deps.chats()) if (c.kind === 'private') await send(token, c.id, text);
    },
    stop,
  };
}

export type Telegram = ReturnType<typeof createTelegram>;
