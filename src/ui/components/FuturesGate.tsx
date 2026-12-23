import { useState } from 'react';
import type { Bridge } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { text } from '../text.js';

interface FuturesGateProps {
  bridge: Bridge;
  idPrefix?: string;
  onEnabled?: () => void;
}

export function FuturesGate({ bridge, idPrefix = 'futures', onEnabled }: FuturesGateProps) {
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const t = text.bots.form;

  async function handleEnable() {
    if (!checked) return;
    setBusy(true);
    setError(null);
    const res = await callBridge(bridge, 'setFuturesEnabled', { enabled: true, riskAccepted: true });
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    onEnabled?.();
  }

  return (
    <div className="notice notice-warning" role="region" aria-label={t.futuresGateTitle}>
      <strong>{t.futuresGateTitle}</strong>
      <p style={{ marginTop: 6, marginBottom: 10 }}>{t.futuresGateWarning}</p>
      <label className="checkbox-row">
        <input
          id={`${idPrefix}-risk-check`}
          type="checkbox"
          checked={checked}
          onChange={(e) => {
            setChecked(e.target.checked);
            setError(null);
          }}
          disabled={busy}
        />
        <span>{t.futuresGateCheckbox}</span>
      </label>
      <div className="btn-row">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!checked || busy}
          onClick={() => void handleEnable()}
        >
          {busy ? text.common.working : t.futuresGateEnableButton}
        </button>
        {error && (
          <span className="inline-error" role="alert">
            {error}
          </span>
        )}
      </div>
    </div>
  );
}
