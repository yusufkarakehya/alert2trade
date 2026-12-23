import { useState } from 'react';
import type { AppState, Bridge, Platform } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { text } from '../text.js';

interface Props {
  bridge: Bridge;
  state: AppState;
}

/** What the app itself can do to keep running. */
export function KeepOnToggles({ bridge, state }: Props) {
  const t = text.keepOn;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle(command: 'setKeepAwake' | 'setLaunchAtLogin', enabled: boolean) {
    setBusy(true);
    setError(null);
    const res = await callBridge(bridge, command, { enabled });
    setBusy(false);
    if (!res.ok) setError(res.error);
  }

  const rows = [
    { command: 'setKeepAwake', checked: state.keepAwake, label: t.keepAwakeLabel, hint: t.keepAwakeHint },
    { command: 'setLaunchAtLogin', checked: state.launchAtLogin, label: t.launchAtLoginLabel, hint: t.launchAtLoginHint },
  ] as const;

  return (
    <div>
      {rows.map((row) => (
        <label key={row.command} className="checkbox-row" style={{ marginBottom: 8 }}>
          <input
            type="checkbox"
            checked={row.checked}
            disabled={busy}
            onChange={(e) => void toggle(row.command, e.target.checked)}
          />
          <span>
            <strong>{row.label}</strong>
            <span className="field-hint" style={{ display: 'block' }}>
              {row.hint}
            </span>
          </span>
        </label>
      ))}
      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

const PLATFORMS: Platform[] = ['windows', 'mac', 'linux'];

/** What only the user can set, for each operating system. Opens on the user's own system. */
export function KeepOnGuide({ bridge, state }: Props) {
  const t = text.keepOn;
  const [platform, setPlatform] = useState<Platform>(state.platform);
  const [error, setError] = useState<string | null>(null);

  async function openSleepSettings() {
    setError(null);
    const res = await callBridge(bridge, 'openLink', { link: 'sleepSettings' });
    if (!res.ok) setError(res.error);
  }

  return (
    <div>
      <strong>{t.guideTitle}</strong>
      <div className="tabs" role="tablist" aria-label={t.guideTitle} style={{ marginTop: 8 }}>
        {PLATFORMS.map((p) => (
          <button
            key={p}
            type="button"
            role="tab"
            className="tab-btn"
            aria-selected={platform === p}
            onClick={() => setPlatform(p)}
          >
            {t.platforms[p]}
          </button>
        ))}
      </div>
      <ol className="plain-list" style={{ marginBottom: 12 }}>
        {t.steps[platform].map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {platform === state.platform && platform !== 'linux' && (
        <button type="button" className="btn btn-sm" onClick={() => void openSleepSettings()}>
          {t.openSleepSettings}
        </button>
      )}
      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
