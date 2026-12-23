import { useState, type FormEvent } from 'react';
import type { AppState, Bridge } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { AlertMessagesPanel } from '../components/AlertMessagesPanel.js';
import { BinanceConnectForm } from '../components/BinanceConnectForm.js';
import { KeepOnGuide, KeepOnToggles } from '../components/KeepOn.js';
import { LanguageSelect } from '../components/LanguageSelect.js';
import { BotFormEditor } from '../components/BotFormEditor.js';
import { CopyField } from '../components/CopyField.js';
import { text } from '../text.js';

interface SetupWizardProps {
  bridge: Bridge;
  state: AppState;
  onFinish: () => void;
}

type WizardStep = 1 | 2 | 3 | 4;

export function SetupWizard({ bridge, state, onFinish }: SetupWizardProps) {
  const initialStep: WizardStep = !state.riskAccepted ? 1 : state.binance === null ? 2 : 3;
  const [step, setStep] = useState<WizardStep>(initialStep);

  // Step 1: Risk
  const [riskChecked, setRiskChecked] = useState(false);
  const [riskBusy, setRiskBusy] = useState(false);
  const [riskError, setRiskError] = useState<string | null>(null);

  // Step 3: TradingView
  const [ngrokToken, setNgrokToken] = useState('');
  const [tvLinkBusy, setTvLinkBusy] = useState(false);
  const [tvLinkError, setTvLinkError] = useState<string | null>(null);
  const [tvBusy, setTvBusy] = useState(false);
  const [tvError, setTvError] = useState<string | null>(null);
  const [tvTestBusy, setTvTestBusy] = useState(false);
  const [tvTestResult, setTvTestResult] = useState<string | null>(null);
  const [tvTestError, setTvTestError] = useState<string | null>(null);

  // Step 3: Telegram
  const [tgToken, setTgToken] = useState('');
  const [tgLinkBusy, setTgLinkBusy] = useState(false);
  const [tgLinkError, setTgLinkError] = useState<string | null>(null);
  const [tgBusy, setTgBusy] = useState(false);
  const [tgError, setTgError] = useState<string | null>(null);

  // Step 4: First bot
  const [createdBotId, setCreatedBotId] = useState<number | null>(null);

  const t = text.setup;

  const effectiveStep: WizardStep = !state.riskAccepted ? 1 : state.binance === null ? 2 : step < 3 ? 3 : step;

  async function handleAcceptRisk(e: FormEvent) {
    e.preventDefault();
    if (!riskChecked) return;
    setRiskBusy(true);
    setRiskError(null);
    const res = await callBridge(bridge, 'acceptRisk');
    setRiskBusy(false);
    if (!res.ok) {
      setRiskError(res.error);
      return;
    }
    setStep(2);
  }

  async function handleOpenNgrok() {
    setTvLinkBusy(true);
    setTvLinkError(null);
    const res = await callBridge(bridge, 'openLink', { link: 'ngrokToken' });
    setTvLinkBusy(false);
    if (!res.ok) setTvLinkError(res.error);
  }

  async function handleConnectTv(e: FormEvent) {
    e.preventDefault();
    setTvError(null);
    const trimmed = ngrokToken.trim();
    if (trimmed.length < 10) {
      setTvError(t.signals.ngrokTokenRequired);
      return;
    }
    setTvBusy(true);
    const res = await callBridge(bridge, 'connectTradingView', { token: trimmed });
    setTvBusy(false);
    if (!res.ok) {
      setTvError(res.error);
      return;
    }
    setNgrokToken('');
  }

  async function handleTestTv() {
    setTvTestBusy(true);
    setTvTestError(null);
    setTvTestResult(null);
    const res = await callBridge(bridge, 'testTradingView');
    setTvTestBusy(false);
    if (res.ok) {
      setTvTestResult(t.signals.testSuccess(res.data.ms));
    } else {
      setTvTestError(res.error);
    }
  }

  async function handleOpenBotFather() {
    setTgLinkBusy(true);
    setTgLinkError(null);
    const res = await callBridge(bridge, 'openLink', { link: 'botFather' });
    setTgLinkBusy(false);
    if (!res.ok) setTgLinkError(res.error);
  }

  async function handleConnectTg(e: FormEvent) {
    e.preventDefault();
    setTgError(null);
    const trimmed = tgToken.trim();
    if (trimmed.length < 10) {
      setTgError(t.signals.telegramTokenRequired);
      return;
    }
    setTgBusy(true);
    const res = await callBridge(bridge, 'connectTelegram', { token: trimmed });
    setTgBusy(false);
    if (!res.ok) {
      setTgError(res.error);
      return;
    }
    setTgToken('');
  }

  const stepsList: { num: WizardStep; label: string }[] = [
    { num: 1, label: t.steps.risk },
    { num: 2, label: t.steps.binance },
    { num: 3, label: t.steps.signals },
    { num: 4, label: t.steps.firstBot },
  ];

  const anySignalConnected =
    state.tradingView.status === 'ok' ||
    Boolean(state.tradingView.url) ||
    state.telegram.status === 'ok' ||
    state.telegram.chats.length > 0;

  return (
    <main className="wizard-wrap">
      <div style={{ marginBottom: 20, display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16 }}>
        <div>
          <h1 className="page-title">{t.heading}</h1>
          <p className="text-muted" style={{ marginTop: 4, marginBottom: 0 }}>
            {t.subtitle}
          </p>
        </div>
        <LanguageSelect bridge={bridge} id="setup-language" />
      </div>

      <ol className="stepper" aria-label={t.stepsLabel}>
        {stepsList.map((item) => {
          const isDone = item.num < effectiveStep;
          const isCurrent = item.num === effectiveStep;
          return (
            <li
              key={item.num}
              className={`step-item ${isCurrent ? 'step-current' : isDone ? 'step-done' : ''}`}
              aria-current={isCurrent ? 'step' : undefined}
            >
              <span className="step-num">{isDone ? '✓' : item.num}</span>
              <span>{item.label}</span>
            </li>
          );
        })}
      </ol>

      {effectiveStep === 1 && (
        <section className="card">
          <h2 className="card-title">{t.risk.title}</h2>
          <p>{t.risk.intro}</p>
          <ul className="plain-list">
            {t.risk.points.map((pt) => (
              <li key={pt}>{pt}</li>
            ))}
          </ul>
          {t.risk.originalNote && <p className="field-hint">{t.risk.originalNote}</p>}
          <form onSubmit={handleAcceptRisk}>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={riskChecked}
                onChange={(e) => {
                  setRiskChecked(e.target.checked);
                  setRiskError(null);
                }}
                disabled={riskBusy}
              />
              <span>{t.risk.checkboxLabel}</span>
            </label>
            <div className="btn-row">
              <button type="submit" className="btn btn-primary" disabled={!riskChecked || riskBusy}>
                {riskBusy ? text.common.working : t.risk.acceptButton}
              </button>
              {riskError && (
                <span className="inline-error" role="alert">
                  {riskError}
                </span>
              )}
            </div>
          </form>
        </section>
      )}

      {effectiveStep === 2 && (
        <section className="card">
          <h2 className="card-title">{t.binance.title}</h2>
          <p className="text-muted">{t.binance.intro}</p>
          <BinanceConnectForm
            bridge={bridge}
            secureStorage={state.secureStorage}
            idPrefix="setup-binance"
            onConnected={() => setStep(3)}
          />
        </section>
      )}

      {effectiveStep === 3 && (
        <section>
          <div className="card">
            <h2 className="card-title">{t.signals.title}</h2>
            <p className="text-muted" style={{ marginBottom: 0 }}>
              {t.signals.intro}
            </p>
          </div>

          <div className="grid-2">
            {/* TradingView card */}
            <div className="card">
              <h3 className="card-title">{t.signals.tradingViewTitle}</h3>
              <p className="field-hint" style={{ marginTop: 0, marginBottom: 12 }}>
                {t.signals.tradingViewIntro} {t.signals.tradingViewNote}
              </p>

              {state.tradingView.url ? (
                <div>
                  <CopyField id="setup-tv-url" label={t.signals.webhookUrlLabel} value={state.tradingView.url} />
                  <p className="field-hint">{t.signals.tradingViewNext}</p>
                  <div className="btn-row">
                    <button
                      type="button"
                      className="btn"
                      disabled={tvTestBusy}
                      onClick={() => void handleTestTv()}
                    >
                      {tvTestBusy ? text.common.working : t.signals.testConnection}
                    </button>
                    {tvTestResult && <span className="inline-success">{tvTestResult}</span>}
                    {tvTestError && (
                      <span className="inline-error" role="alert">
                        {tvTestError}
                      </span>
                    )}
                  </div>
                </div>
              ) : (
                <form onSubmit={handleConnectTv} noValidate>
                  <ol className="plain-list" style={{ marginBottom: 12 }}>
                    {t.signals.ngrokSteps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                  <div className="btn-row" style={{ marginBottom: 12 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={tvLinkBusy}
                      onClick={() => void handleOpenNgrok()}
                    >
                      {tvLinkBusy ? text.common.working : t.signals.openNgrokButton}
                    </button>
                    {tvLinkError && (
                      <span className="inline-error" role="alert">
                        {tvLinkError}
                      </span>
                    )}
                  </div>

                  <div className="field">
                    <label htmlFor="setup-ngrok-token">{t.signals.ngrokTokenLabel}</label>
                    <input
                      id="setup-ngrok-token"
                      type="password"
                      className="input input-mono"
                      placeholder={t.signals.ngrokTokenPlaceholder}
                      value={ngrokToken}
                      onChange={(e) => {
                        setNgrokToken(e.target.value);
                        setTvError(null);
                      }}
                      disabled={tvBusy}
                    />
                  </div>
                  <div className="btn-row">
                    <button type="submit" className="btn btn-primary" disabled={tvBusy}>
                      {tvBusy ? text.common.connecting : text.common.connect}
                    </button>
                    {tvError && (
                      <span className="inline-error" role="alert">
                        {tvError}
                      </span>
                    )}
                  </div>
                </form>
              )}
              {state.tradingView.error && (
                <div className="inline-error" role="alert">
                  {state.tradingView.error}
                </div>
              )}
            </div>

            {/* Telegram card */}
            <div className="card">
              <h3 className="card-title">{t.signals.telegramTitle}</h3>
              <p className="field-hint" style={{ marginTop: 0, marginBottom: 12 }}>
                {t.signals.telegramIntro}
              </p>

              {state.telegram.status === 'ok' || state.telegram.pairingCode ? (
                <div>
                  {state.telegram.pairingCode && (
                    <>
                      <strong>{t.signals.pairingTitle}</strong>
                      <ol className="plain-list" style={{ marginBottom: 12 }}>
                        {t.signals.pairingSteps(state.telegram.botName).map((step) => (
                          <li key={step}>{step}</li>
                        ))}
                      </ol>
                      <CopyField
                        id="setup-tg-code"
                        label={t.signals.pairingCodeLabel}
                        value={state.telegram.pairingCode}
                      />
                    </>
                  )}
                  <div style={{ marginTop: 12 }}>
                    <strong>{t.signals.connectedChatsLabel}</strong>
                    {state.telegram.chats.length === 0 ? (
                      <p className="field-hint">{t.signals.noChatsYet}</p>
                    ) : (
                      <ul className="chat-list">
                        {state.telegram.chats.map((chat) => (
                          <li key={chat.id} className="chat-item">
                            <span>{chat.title}</span>
                            <span className="badge badge-ok">
                              {chat.kind === 'channel' ? text.settings.chatChannel : text.settings.chatPrivate}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ) : (
                <form onSubmit={handleConnectTg} noValidate>
                  <ol className="plain-list" style={{ marginBottom: 12 }}>
                    {t.signals.telegramSteps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                  <div className="btn-row" style={{ marginBottom: 12 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={tgLinkBusy}
                      onClick={() => void handleOpenBotFather()}
                    >
                      {tgLinkBusy ? text.common.working : t.signals.openBotFatherButton}
                    </button>
                    {tgLinkError && (
                      <span className="inline-error" role="alert">
                        {tgLinkError}
                      </span>
                    )}
                  </div>

                  <div className="field">
                    <label htmlFor="setup-tg-token">{t.signals.telegramTokenLabel}</label>
                    <input
                      id="setup-tg-token"
                      type="password"
                      className="input input-mono"
                      placeholder={t.signals.telegramTokenPlaceholder}
                      value={tgToken}
                      onChange={(e) => {
                        setTgToken(e.target.value);
                        setTgError(null);
                      }}
                      disabled={tgBusy}
                    />
                  </div>
                  <div className="btn-row">
                    <button type="submit" className="btn btn-primary" disabled={tgBusy}>
                      {tgBusy ? text.common.connecting : text.common.connect}
                    </button>
                    {tgError && (
                      <span className="inline-error" role="alert">
                        {tgError}
                      </span>
                    )}
                  </div>
                </form>
              )}
              {state.telegram.error && (
                <div className="inline-error" role="alert">
                  {state.telegram.error}
                </div>
              )}
            </div>
          </div>

          <div className="btn-row" style={{ marginTop: 8 }}>
            <button
              type="button"
              className={`btn ${anySignalConnected ? 'btn-primary' : ''}`}
              onClick={() => setStep(4)}
            >
              {anySignalConnected ? t.signals.continueButton : t.signals.skipButton}
            </button>
            {anySignalConnected && (
              <button type="button" className="btn" onClick={() => setStep(4)}>
                {t.signals.skipButton}
              </button>
            )}
          </div>
        </section>
      )}

      {effectiveStep === 4 && (
        <section className="card">
          {createdBotId === null ? (
            <>
              <h2 className="card-title">{t.firstBot.title}</h2>
              <p className="text-muted">{t.firstBot.intro}</p>
              <BotFormEditor
                bridge={bridge}
                futuresEnabled={state.futuresEnabled}
                simple
                submitLabel={t.firstBot.createButton}
                onSaved={(botId) => setCreatedBotId(botId)}
              />
              <div style={{ marginTop: 14 }}>
                <button type="button" className="btn-link" onClick={onFinish}>
                  {text.common.skipForNow}
                </button>
              </div>
            </>
          ) : (
            <>
              <h2 className="card-title">{t.firstBot.readyTitle}</h2>
              <p className="text-muted">{t.firstBot.readyIntro}</p>
              <AlertMessagesPanel
                bridge={bridge}
                botId={createdBotId}
                webhookUrl={state.tradingView.url}
                allowRotate={false}
              />
              <div style={{ marginTop: 24 }}>
                <h2 className="card-title">{text.keepOn.title}</h2>
                <p>{text.keepOn.facts[0]}</p>
                <KeepOnToggles bridge={bridge} state={state} />
                <KeepOnGuide bridge={bridge} state={state} />
              </div>
              <div className="btn-row" style={{ marginTop: 18 }}>
                <button type="button" className="btn btn-primary" onClick={onFinish}>
                  {t.firstBot.goToDashboard}
                </button>
              </div>
            </>
          )}
        </section>
      )}
    </main>
  );
}
