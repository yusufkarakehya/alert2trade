import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createUpdates, type Updater } from '../../src/main/updates.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setup(canInstall = true, over: Partial<Updater> = {}) {
  const order: string[] = [];
  const updater: Updater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.2.0' } }),
    downloadUpdate: async () => void order.push('download'),
    quitAndInstall: () => void order.push('install'),
    ...over,
  };
  let finish = () => {};
  const deps = {
    updater,
    canInstall,
    openDownloadPage: async () => void order.push('page'),
    shutdown: () => new Promise<void>((r) => (finish = () => (order.push('shutdown'), r()))),
    onChange: vi.fn(),
    onError: vi.fn(),
  };
  return { updates: createUpdates(deps), updater, order, deps, finish: () => finish() };
}

it('only notifies; never downloads or installs without approval', async () => {
  const t = setup();
  expect([t.updater.autoDownload, t.updater.autoInstallOnAppQuit]).toEqual([false, false]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(t.updates.status()).toEqual({ version: '0.2.0', downloading: false });
  expect(t.order).toEqual([]);
});

it('install waits for running orders and does not block the command', async () => {
  const t = setup();
  await vi.advanceTimersByTimeAsync(30_000);
  await t.updates.install();
  expect(t.order).toEqual(['download']);
  t.finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.order).toEqual(['download', 'shutdown', 'install']);
});

it('if the download fails the app keeps running and it can be retried', async () => {
  const t = setup(true, { downloadUpdate: async () => Promise.reject(new Error('net')) });
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(t.updates.install()).rejects.toThrow('net');
  expect(t.order).toEqual([]);
  expect(t.updates.status()).toEqual({ version: '0.2.0', downloading: false });
});

it('opens the download page where self-update is unavailable; silent when there is no new version or on error', async () => {
  const mac = setup(false);
  await vi.advanceTimersByTimeAsync(30_000);
  await mac.updates.install();
  expect(mac.order).toEqual(['page']);

  const none = setup(true, { checkForUpdates: async () => ({ isUpdateAvailable: false, updateInfo: { version: '0.1.0' } }) });
  const broken = setup(true, { checkForUpdates: async () => Promise.reject(new Error('404')) });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(none.updates.status()).toBeNull();
  expect(broken.updates.status()).toBeNull();
  expect(broken.deps.onError).toHaveBeenCalledOnce();
});

it('quitting during a download does not wait and does not start the install', async () => {
  const t = setup(true, { downloadUpdate: () => new Promise(() => {}) });
  await vi.advanceTimersByTimeAsync(30_000);
  const job = expect(t.updates.install()).rejects.toThrow('closing');
  t.updates.stop();
  await job;
  expect(t.order).toEqual([]);
});
