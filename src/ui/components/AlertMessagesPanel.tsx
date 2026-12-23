import { useEffect, useState } from 'react';
import type { Bridge, Outputs } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { text } from '../text.js';
import { CopyField } from './CopyField.js';
import { Dialog } from './Dialog.js';

interface AlertMessagesPanelProps {
  bridge: Bridge;
  botId: number;
  webhookUrl?: string;
  allowRotate?: boolean;
}

export function AlertMessagesPanel({ bridge, botId, webhookUrl, allowRotate = true }: AlertMessagesPanelProps) {
  const [alerts, setAlerts] = useState<Outputs['getAlertTexts'] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [confirmRotateOpen, setConfirmRotateOpen] = useState(false);
  const [rotateBusy, setRotateBusy] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);

  const [linkBusy, setLinkBusy] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  const t = text.bots.alertsDialog;

  async function loadAlerts() {
    setLoading(true);
    setLoadError(null);
    const res = await callBridge(bridge, 'getAlertTexts', { id: botId });
    setLoading(false);
    if (res.ok) {
      setAlerts(res.data);
    } else {
      setLoadError(res.error);
    }
  }

  useEffect(() => {
    void loadAlerts();
  }, [botId]);

  async function handleRotateSecret() {
    setRotateBusy(true);
    setRotateError(null);
    const res = await callBridge(bridge, 'rotateBotSecret', { id: botId });
    setRotateBusy(false);
    if (!res.ok) {
      setRotateError(res.error);
      return;
    }
    setConfirmRotateOpen(false);
    await loadAlerts();
  }

  async function handleOpenGuide() {
    setLinkBusy(true);
    setLinkError(null);
    const res = await callBridge(bridge, 'openLink', { link: 'tradingViewAlerts' });
    setLinkBusy(false);
    if (!res.ok) {
      setLinkError(res.error);
    }
  }

  if (loading) {
    return <p className="text-muted">{text.common.loading}</p>;
  }

  if (loadError) {
    return (
      <div>
        <div className="notice notice-error" role="alert">
          {loadError}
        </div>
        <button type="button" className="btn btn-sm" onClick={() => void loadAlerts()}>
          {text.common.retry}
        </button>
      </div>
    );
  }

  if (!alerts) return null;

  return (
    <div>
      {webhookUrl ? (
        <CopyField id={`alert-url-${botId}`} label={t.webhookUrlLabel} value={webhookUrl} />
      ) : (
        <p className="field-hint" style={{ marginBottom: 12 }}>
          {t.webhookNotConnected}
        </p>
      )}

      <CopyField id={`alert-buy-${botId}`} label={t.buyLabel} value={alerts.buy} multiline />
      {alerts.sell && <CopyField id={`alert-sell-${botId}`} label={t.sellLabel} value={alerts.sell} multiline />}
      <CopyField id={`alert-close-${botId}`} label={t.closeLabel} value={alerts.close} multiline />

      {(alerts.usdtdUp || alerts.usdtdDown) && (
        <>
          <h3 className="card-title">{text.bots.form.guardTitle}</h3>
          <p className="field-hint">{text.bots.form.chartHint}</p>
          {alerts.usdtdUp && (
            <CopyField id={`alert-up-${botId}`} label={text.bots.form.rising} value={alerts.usdtdUp} multiline />
          )}
          {alerts.usdtdDown && (
            <CopyField id={`alert-down-${botId}`} label={text.bots.form.falling} value={alerts.usdtdDown} multiline />
          )}
        </>
      )}

      <div className="card card-muted" style={{ marginTop: 12 }}>
        <h3 className="card-title">{t.howToTitle}</h3>
        <ol className="plain-list" style={{ marginBottom: 10 }}>
          {t.howToSteps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <div className="btn-row">
          <button type="button" className="btn btn-sm" disabled={linkBusy} onClick={() => void handleOpenGuide()}>
            {linkBusy ? text.common.working : t.openTradingViewGuide}
          </button>
          {linkError && (
            <span className="inline-error" role="alert">
              {linkError}
            </span>
          )}
        </div>
      </div>

      {allowRotate && (
        <div className="btn-row" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="btn btn-danger-outline btn-sm"
            disabled={rotateBusy}
            onClick={() => {
              setRotateError(null);
              setConfirmRotateOpen(true);
            }}
          >
            {t.newSecretButton}
          </button>
          {rotateError && !confirmRotateOpen && (
            <span className="inline-error" role="alert">
              {rotateError}
            </span>
          )}
        </div>
      )}

      <Dialog
        open={confirmRotateOpen}
        title={t.rotateConfirmTitle}
        onClose={() => !rotateBusy && setConfirmRotateOpen(false)}
      >
        <p>{t.rotateConfirmBody}</p>
        {rotateError && (
          <div className="inline-error" role="alert">
            {rotateError}
          </div>
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="btn"
            disabled={rotateBusy}
            onClick={() => setConfirmRotateOpen(false)}
          >
            {text.common.cancel}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={rotateBusy}
            onClick={() => void handleRotateSecret()}
          >
            {rotateBusy ? text.common.working : t.rotateConfirmButton}
          </button>
        </div>
      </Dialog>
    </div>
  );
}
