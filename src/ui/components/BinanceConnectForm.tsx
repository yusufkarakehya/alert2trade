import { useEffect, useState, type FormEvent } from 'react';
import type { Bridge } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { text } from '../text.js';
import { CopyField } from './CopyField.js';

interface BinanceConnectFormProps {
  bridge: Bridge;
  secureStorage: boolean;
  onConnected?: () => void;
  idPrefix?: string;
}

export function BinanceConnectForm({
  bridge,
  secureStorage,
  onConnected,
  idPrefix = 'binance',
}: BinanceConnectFormProps) {
  const [mode, setMode] = useState<'demo' | 'live'>('demo');
  const [confirmLive, setConfirmLive] = useState(false);
  const [useClassic, setUseClassic] = useState(false);
  const [publicKey, setPublicKey] = useState<string>('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [secret, setSecret] = useState('');
  const [openBusy, setOpenBusy] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const t = text.setup.binance;

  async function loadPublicKey() {
    setKeyBusy(true);
    setKeyError(null);
    const res = await callBridge(bridge, 'createKeyPair');
    setKeyBusy(false);
    if (res.ok) {
      setPublicKey(res.data.publicKey);
    } else {
      setKeyError(res.error);
    }
  }

  useEffect(() => {
    if (secureStorage && !useClassic && !publicKey) {
      void loadPublicKey();
    }
  }, [secureStorage, useClassic]);

  async function handleOpenBinance() {
    setOpenBusy(true);
    setOpenError(null);
    const link = mode === 'demo' ? 'binanceDemoKeys' : 'binanceKeys';
    const res = await callBridge(bridge, 'openLink', { link });
    setOpenBusy(false);
    if (!res.ok) {
      setOpenError(res.error);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitError(null);
    if (!secureStorage) return;

    const trimmedKey = apiKey.trim();
    const trimmedSecret = secret.trim();

    if (mode === 'live' && !confirmLive) {
      setSubmitError(t.liveConfirmRequired);
      return;
    }
    if (trimmedKey.length < 16) {
      setSubmitError(t.apiKeyRequired);
      return;
    }
    if (useClassic && trimmedSecret.length < 16) {
      setSubmitError(t.secretRequired);
      return;
    }

    setSubmitBusy(true);
    const res = await callBridge(bridge, 'connectBinance', {
      mode,
      apiKey: trimmedKey,
      ...(useClassic ? { secret: trimmedSecret } : {}),
      confirmLive: mode === 'live' ? confirmLive : false,
    });
    setSubmitBusy(false);

    if (!res.ok) {
      setSubmitError(res.error);
      return;
    }
    onConnected?.();
  }

  return (
    <form onSubmit={handleSubmit} noValidate>
      {!secureStorage && (
        <div className="notice notice-error" role="alert">
          <strong>{t.secureStorageBlockedTitle}</strong>
          <p style={{ marginBottom: 0, marginTop: 4 }}>{t.secureStorageBlockedBody}</p>
        </div>
      )}

      <fieldset style={{ border: 'none', padding: 0, margin: '0 0 16px' }}>
        <legend style={{ fontWeight: 600, marginBottom: 8 }}>{t.accountModeLabel}</legend>
        <div className="radio-group">
          <label className={`radio-card ${mode === 'demo' ? 'selected' : ''}`}>
            <input
              type="radio"
              name={`${idPrefix}-mode`}
              checked={mode === 'demo'}
              onChange={() => {
                setMode('demo');
                setConfirmLive(false);
                setSubmitError(null);
              }}
            />
            <span>
              <strong>{t.demoOption}</strong>
              <span className="field-hint" style={{ display: 'block' }}>
                {t.demoHint}
              </span>
            </span>
          </label>

          <label className={`radio-card ${mode === 'live' ? 'selected-live' : ''}`}>
            <input
              type="radio"
              name={`${idPrefix}-mode`}
              checked={mode === 'live'}
              onChange={() => {
                setMode('live');
                setSubmitError(null);
              }}
            />
            <span>
              <strong>{t.liveOption}</strong>
              <span className="field-hint" style={{ display: 'block' }}>
                {t.liveWarning}
              </span>
            </span>
          </label>
        </div>

        {mode === 'live' && (
          <div className="notice notice-error">
            <label className="checkbox-row" style={{ marginBottom: 0 }}>
              <input
                type="checkbox"
                checked={confirmLive}
                onChange={(e) => {
                  setConfirmLive(e.target.checked);
                  setSubmitError(null);
                }}
              />
              <span>{t.liveConfirmLabel}</span>
            </label>
          </div>
        )}
      </fieldset>

      {!useClassic && (
        <div className="card card-muted">
          <h3 className="card-title">{t.step1Title}</h3>
          <p className="field-hint" style={{ marginTop: 0, marginBottom: 10 }}>
            {t.step1Hint}
          </p>
          {publicKey ? (
            <CopyField id={`${idPrefix}-pubkey`} label={t.publicKeyLabel} value={publicKey} multiline />
          ) : (
            <div className="btn-row">
              <button
                type="button"
                className="btn"
                disabled={keyBusy || !secureStorage}
                onClick={() => void loadPublicKey()}
              >
                {keyBusy ? text.common.working : t.generateKey}
              </button>
              {keyError && (
                <span className="inline-error" role="alert">
                  {keyError}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      <div className="card card-muted">
        <h3 className="card-title">{t.step2Title}</h3>
        <div className="btn-row" style={{ marginBottom: 10 }}>
          <button type="button" className="btn" disabled={openBusy} onClick={() => void handleOpenBinance()}>
            {openBusy ? text.common.working : mode === 'demo' ? t.openBinanceDemo : t.openBinanceLive}
          </button>
          {openError && (
            <span className="inline-error" role="alert">
              {openError}
            </span>
          )}
        </div>
        <ol className="plain-list" style={{ marginBottom: 0 }}>
          {t.step2Steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </div>

      <div className="card card-muted">
        <h3 className="card-title">{t.step3Title}</h3>

        <div className="field">
          <label htmlFor={`${idPrefix}-apikey`}>{t.apiKeyLabel}</label>
          <input
            id={`${idPrefix}-apikey`}
            type="text"
            className="input input-mono"
            placeholder={t.apiKeyPlaceholder}
            value={apiKey}
            onChange={(e) => {
              setApiKey(e.target.value);
              setSubmitError(null);
            }}
            disabled={!secureStorage || submitBusy}
            autoComplete="off"
          />
        </div>

        <div style={{ marginBottom: 12 }}>
          <button
            type="button"
            className="btn-link"
            onClick={() => {
              setUseClassic((prev) => !prev);
              setSubmitError(null);
            }}
          >
            {useClassic ? t.classicToggleHide : t.classicToggleShow}
          </button>
        </div>

        {useClassic && (
          <div className="field">
            <label htmlFor={`${idPrefix}-secret`}>{t.secretLabel}</label>
            <input
              id={`${idPrefix}-secret`}
              type="password"
              className="input input-mono"
              placeholder={t.secretPlaceholder}
              value={secret}
              onChange={(e) => {
                setSecret(e.target.value);
                setSubmitError(null);
              }}
              disabled={!secureStorage || submitBusy}
              autoComplete="off"
            />
            <div className="field-hint">{t.classicHint}</div>
          </div>
        )}

        <div className="btn-row">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!secureStorage || submitBusy || (mode === 'live' && !confirmLive)}
          >
            {submitBusy ? text.common.connecting : t.connectButton}
          </button>
          {submitError && (
            <span className="inline-error" role="alert">
              {submitError}
            </span>
          )}
        </div>
      </div>
    </form>
  );
}
