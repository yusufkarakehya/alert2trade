/** Electron entry point for window, tray icon, security boundaries and wiring. */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { autoUpdater } from 'electron-updater';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, powerMonitor, powerSaveBlocker, safeStorage, session, shell, Tray } from 'electron';
import type { AppState } from '../shared/api.js';
import { parseSignal } from '../core/signals/parse.js';
import { createCore, type Core } from '../core/app.js';
import { logger } from '../core/log.js';
import { noopNotifier, type Notifier } from '../core/notify/notifier.js';
import { createService, DOWNLOAD_PAGE, type Service } from './service.js';
import { startSignalServer } from './signalServer.js';
import { createStore, type TelegramChat } from './store.js';
import { createTelegram } from './telegram.js';
import { createTunnel } from './tunnel.js';
import { createUpdates, type Updates } from './updates.js';

const STATE_PUSH_MS = 3_000;
const HIDDEN_FLAG = '--hidden';
const here = __dirname;
const PAGE = path.join(here, 'ui', 'index.html');

// Keep development and tests away from real user data.
if (process.env.ALERT2TRADE_DATA && !app.isPackaged) app.setPath('userData', path.resolve(process.env.ALERT2TRADE_DATA));

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let core: Core | null = null;
let service: Service | null = null;
let updates: Updates | null = null;
let quitting = false;
let shownLanguage: AppState['language'] | null = null;
let awake: number | null = null;
let phase: 'running' | 'closing' | 'done' = 'running';

const box = {
  seal: (s: string) => safeStorage.encryptString(s),
  open: (b: Buffer) => safeStorage.decryptString(Buffer.from(b)),
};
const secureStorage = (): boolean =>
  safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');

/** Windows writes the encryption key to `Local State` late. Exiting before the write leaves records unreadable. */
async function confirmStorage(): Promise<void> {
  if (process.platform !== 'win32') return;
  const file = path.join(app.getPath('userData'), 'Local State');
  for (let i = 0; i < 60; i++) {
    try {
      if (statSync(file).size > 0 && JSON.parse(readFileSync(file, 'utf8')).os_crypt?.encrypted_key) return;
    } catch {
      /* still pending write */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Windows did not confirm that the key was saved. Please try again.');
}

const icon = () => {
  const file = path.join(here, 'icon.png');
  return existsSync(file) ? nativeImage.createFromPath(file) : nativeImage.createEmpty();
};

function showWindow(): void {
  if (!window) createWindow();
  window!.show();
  if (window!.isMinimized()) window!.restore();
  window!.focus();
}

function createWindow(hidden = false): void {
  window = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 760,
    minHeight: 560,
    show: false,
    title: 'Alert2Trade',
    icon: icon(),
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false },
  });
  window.once('ready-to-show', () => {
    if (!hidden) window?.show();
  });
  window.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    window?.hide();
  });
  window.on('closed', () => (window = null));
  void window.loadFile(PAGE);
}

const say = (message: string): string => service?.say(message) ?? message;

/** Prevent automatic sleep while allowing display dimming. Inactive before setup or when disabled. */
function keepAwake(on: boolean): void {
  if (on === (awake !== null)) return;
  if (on) awake = powerSaveBlocker.start('prevent-app-suspension');
  else {
    powerSaveBlocker.stop(awake!);
    awake = null;
  }
}

function onState(state: AppState): void {
  window?.webContents.send('state', state);
  keepAwake(state.keepAwake && state.binance !== null);
  if (state.language !== shownLanguage) {
    shownLanguage = state.language;
    updateTrayMenu();
  }
}

let askingQuit = false;
async function askQuit(): Promise<void> {
  if (askingQuit || quitting) return;
  askingQuit = true;
  const open = (await service?.prepareQuit().catch(() => [])) ?? [];
  if (open.length > 0) {
    // Continue processing signals arriving while the window is open (especially closes). Wait again on exit.
    service?.cancelQuit();
    showWindow();
    const { response } = await dialog.showMessageBox(window!, {
      type: 'warning',
      buttons: [say('Keep running'), say('Quit anyway')],
      defaultId: 0,
      cancelId: 0,
      message: say(open.length === 1 ? '1 position is still open.' : `${open.length} positions are still open.`),
      detail: say(
        'Take profit and stop loss orders already on Binance keep working. New signals, closing signals and time limits do not work until you open Alert2Trade again.',
      ),
    });
    if (response !== 1) {
      askingQuit = false;
      return;
    }
  }
  app.quit();
}

function createTray(): void {
  // Mac menu bar does no scaling. A monochrome 18px icon adapts to light and dark themes.
  const mac = process.platform === 'darwin';
  tray = new Tray(mac ? path.join(here, 'trayTemplate.png') : icon());
  tray.setToolTip('Alert2Trade');
  updateTrayMenu();
  if (!mac) tray.on('click', showWindow); // Click opens the menu on Mac.
}

function updateTrayMenu(): void {
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      { label: say('Open Alert2Trade'), click: showWindow },
      { type: 'separator' },
      { label: say('Quit'), click: () => void askQuit() },
    ]),
  );
}

/** Window displays only its own file. External links open in the browser. */
function lockDown(): void {
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-navigate', (e) => e.preventDefault());
    contents.on('will-attach-webview', (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
  session.defaultSession.setPermissionRequestHandler((_c, permission, done) => done(permission === 'clipboard-sanitized-write'));
  session.defaultSession.webRequest.onHeadersReceived((details, done) =>
    done({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': ["default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"],
      },
    }),
  );
}

/** Wait for ongoing orders (especially post-entry protection) before exit. Each Binance request has its own timeout. */
async function shutdown(): Promise<void> {
  quitting = true;
  phase = 'closing';
  window?.hide();
  updates?.stop();
  try {
    await service?.shutdown();
    await core?.stop();
  } catch (err) {
    logger.error({ err }, '[App] Shutdown failed');
  } finally {
    phase = 'done';
  }
}

async function start(): Promise<void> {
  lockDown();
  const fetchFn = ((u: any, i: any) => net.fetch(u, i)) as typeof fetch;
  // Service needs core and core needs notifications. Attach notifications to service later.
  const notifier: Notifier = {
    ...noopNotifier,
    enabled: true,
    signalFailed: (i) => service?.notifier.signalFailed(i),
    protectionFailed: (id, kind, reason) => service?.notifier.protectionFailed(id, kind, reason),
    positionClosed: (id) => service?.notifier.positionClosed(id),
  };
  core = createCore({ dbFile: path.join(app.getPath('userData'), 'alert2trade.db'), box, fetch: fetchFn, notifier });
  const store = createStore(core.db, box);
  const changed = () => void service?.push();

  const activeBot = core.raw.prepare('select 1 from signal_bot where webhook_token = ? and is_active = 1');
  const server = await startSignalServer((text) => void service?.onWebhook(text), Date.now, (text) => {
    try {
      return !!activeBot.get(parseSignal(text).secret);
    } catch {
      return false;
    }
  });
  const tunnel = createTunnel(async (authtoken, port) => {
    const { SessionBuilder } = await import('@ngrok/ngrok');
    // Keep control of the session so closing it closes the address. ngrok reconnects after network loss.
    // Avoid `ngrok.forward()`. Its `join()` returned immediately without reporting disconnects, accumulating addresses.
    const session = await new SessionBuilder().authtoken(authtoken).connect();
    try {
      const listener = await session.httpEndpoint().listen(false);
      const ended = listener.forward(`127.0.0.1:${port}`);
      ended.catch(() => {});
      return { url: () => listener.url(), join: () => ended, close: () => session.close() };
    } catch (err) {
      await session.close().catch(() => {});
      throw err;
    }
  }, changed);
  const telegram = createTelegram({
    fetch: fetchFn,
    chats: async () => (await store.get('telegramChats')) ?? [],
    addChat: async (chat: TelegramChat) => store.set('telegramChats', [...((await store.get('telegramChats')) ?? []), chat]),
    onSignal: (s) => service!.onTelegram(s),
    onChange: changed,
    say,
  });
  updates = app.isPackaged
    ? createUpdates({
        updater: autoUpdater,
        canInstall: process.platform === 'win32' || Boolean(process.env.APPIMAGE),
        openDownloadPage: () => shell.openExternal(DOWNLOAD_PAGE),
        shutdown,
        onChange: changed,
        onError: (err) => logger.warn({ err }, '[Update] Failed'),
      })
    : null;
  service = createService({
    core,
    box,
    store,
    version: app.getVersion(),
    platform: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux',
    fetch: fetchFn,
    tunnel,
    telegram,
    server,
    secureStorage,
    confirmStorage,
    openExternal: (url) => shell.openExternal(url),
    launchAtLogin: {
      get: () => app.getLoginItemSettings({ args: [HIDDEN_FLAG] }).openAtLogin,
      set: (openAtLogin) => app.setLoginItemSettings({ openAtLogin, args: [HIDDEN_FLAG] }),
    },
    updates: { status: () => updates?.status() ?? null, install: async () => updates?.install() },
    onState,
    notify: (title, body) => {
      if (Notification.isSupported()) new Notification({ title, body }).show();
    },
  });
  ipcMain.handle('command', (e, command, input) => {
    if (e.senderFrame !== window?.webContents.mainFrame) return { ok: false, error: 'Not allowed.' };
    return service!.call(command, input);
  });

  await service.push(); // Use selected language for menus and notifications from startup.
  createTray();
  createWindow(process.argv.includes(HIDDEN_FLAG));
  await core.start();
  // Start signal receivers last so processing waits for account and position sync.
  await service.resume();
  setInterval(changed, STATE_PUSH_MS);
  powerMonitor.on('resume', () => core?.wake());
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('io.github.alert2trade');
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  // Keep running in the tray after window closure.
  app.on('window-all-closed', () => {});
  app.on('before-quit', (e) => {
    quitting = true;
    if (phase === 'done') return;
    e.preventDefault();
    if (phase === 'closing') return;
    void shutdown().finally(() => app.quit());
  });
  app
    .whenReady()
    .then(start)
    .catch((err) => {
      logger.error({ err }, '[App] Start failed');
      dialog.showErrorBox('Alert2Trade could not start', err instanceof Error ? err.message : String(err));
      quitting = true;
      app.exit(1);
    });
}
