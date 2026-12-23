/** Only notify on new releases. Install after user approval and completion of ongoing orders. */
import type { AppState } from '../shared/api.js';

const FIRST_CHECK_MS = 30_000;
const CHECK_EVERY_MS = 6 * 60 * 60_000;

export interface Updater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: { version: string } } | null>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
}

export interface Updates {
  status(): AppState['update'];
  install(): Promise<void>;
  stop(): void;
}

export function createUpdates(deps: {
  updater: Updater;
  /** false: installation cannot self-update (e.g. unsigned macOS). Open download page. */
  canInstall: boolean;
  openDownloadPage(): Promise<void>;
  /** Finish ongoing orders and prepare for shutdown. */
  shutdown(): Promise<void>;
  onChange(): void;
  onError(err: unknown): void;
}): Updates {
  const { updater } = deps;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  let state: AppState['update'] = null;
  const set = (next: AppState['update']) => {
    state = next;
    deps.onChange();
  };

  // On exit during download, skip waiting for download and prevent installation.
  let abort = (_err: Error) => {};
  const stopped = new Promise<never>((_r, reject) => (abort = reject));
  stopped.catch(() => {});

  async function check(): Promise<void> {
    if (state?.downloading) return;
    try {
      const r = await updater.checkForUpdates();
      if (r?.isUpdateAvailable) set({ version: r.updateInfo.version, downloading: false });
    } catch (err) {
      deps.onError(err);
    }
  }
  const first = setTimeout(() => void check(), FIRST_CHECK_MS);
  const timer = setInterval(() => void check(), CHECK_EVERY_MS);

  return {
    status: () => state,
    async install() {
      if (!state || state.downloading) return;
      if (!deps.canInstall) return deps.openDownloadPage();
      const { version } = state;
      set({ version, downloading: true });
      try {
        await Promise.race([updater.downloadUpdate(), stopped]);
      } catch (err) {
        set({ version, downloading: false });
        throw err;
      }
      // Skip awaiting because shutdown waits for running commands, including this one.
      void deps
        .shutdown()
        .catch(deps.onError)
        .finally(() => updater.quitAndInstall(true, true));
    },
    stop() {
      clearTimeout(first);
      clearInterval(timer);
      abort(new Error('Alert2Trade is closing.'));
    },
  };
}
