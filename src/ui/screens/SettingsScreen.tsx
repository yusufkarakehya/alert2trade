import { useEffect, useState, type FormEvent } from 'react';
import type { AppState, BotView, Bridge } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { BinanceConnectForm } from '../components/BinanceConnectForm.js';
import { CopyField } from '../components/CopyField.js';
import { Dialog } from '../components/Dialog.js';
import { FuturesGate } from '../components/FuturesGate.js';
import { KeepOnGuide, KeepOnToggles } from '../components/KeepOn.js';
import { LanguageSelect } from '../components/LanguageSelect.js';
import { formatDateTime } from '../format.js';
import { text } from '../text.js';

interface SettingsScreenProps {
  bridge: Bridge;
  state: AppState;
}

export function SettingsScreen({ bridge, state }: SettingsScreenProps) {
  const t = text.settings;

  // Binance
  const [showChangeBinance, setShowChangeBinance] = useState(false);
  const [removeBinanceOpen, setRemoveBinanceOpen] = useState(false);
  const [removeBinanceBusy, setRemoveBinanceBusy] = useState(false);
  const [removeBinanceError, setRemoveBinanceError] = useState<string | null>(null);

  // TradingView
  const [ngrokToken, setNgrokToken] = useState('');
  const [tvLinkBusy, setTvLinkBusy] = useState(false);
  const [tvLinkError, setTvLinkError] = useState<string | null>(null);
  const [tvConnectBusy, setTvConnectBusy] = useState(false);
  const [tvConnectError, setTvConnectError] = useState<string | null>(null);
  const [tvTestBusy, setTvTestBusy] = useState(false);
  const [tvTestResult, setTvTestResult] = useState<string | null>(null);
  const [tvTestError, setTvTestError] = useState<string | null>(null);
  const [tvDisconnectOpen, setTvDisconnectOpen] = useState(false);
  const [tvDisconnectBusy, setTvDisconnectBusy] = useState(false);
  const [tvDisconnectError, setTvDisconnectError] = useState<string | null>(null);

  // Telegram
  const [tgToken, setTgToken] = useState('');
  const [tgLinkBusy, setTgLinkBusy] = useState(false);
  const [tgLinkError, setTgLinkError] = useState<string | null>(null);
  const [tgConnectBusy, setTgConnectBusy] = useState(false);
  const [tgConnectError, setTgConnectError] = useState<string | null>(null);
  const [newCodeBusy, setNewCodeBusy] = useState(false);
  const [newCodeError, setNewCodeError] = useState<string | null>(null);
  const [removingChatId, setRemovingChatId] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [bots, setBots] = useState<BotView[]>([]);
  const [defaultBotBusy, setDefaultBotBusy] = useState(false);
  const [defaultBotError, setDefaultBotError] = useState<string | null>(null);
  const [tgDisconnectOpen, setTgDisconnectOpen] = useState(false);
  const [tgDisconnectBusy, setTgDisconnectBusy] = useState(false);
  const [tgDisconnectError, setTgDisconnectError] = useState<string | null>(null);

  // Futures disable
  const [disableFuturesBusy, setDisableFuturesBusy] = useState(false);
  const [disableFuturesError, setDisableFuturesError] = useState<string | null>(null);

  // Startup
  const [updateError, setUpdateError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void callBridge(bridge, 'listBots').then((res) => {
      if (active && res.ok) setBots(res.data);
    });
    return () => {
      active = false;
    };
  }, [bridge]);

  async function handleRemoveBinance() {
    setRemoveBinanceBusy(true);
    setRemoveBinanceError(null);
    const res = await callBridge(bridge, 'removeBinance');
    setRemoveBinanceBusy(false);
    if (!res.ok) {
      setRemoveBinanceError(res.error);
      return;
    }
    setRemoveBinanceOpen(false);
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
    setTvConnectError(null);
    const trimmed = ngrokToken.trim();
    if (trimmed.length < 10) {
      setTvConnectError(text.setup.signals.ngrokTokenRequired);
      return;
    }
    setTvConnectBusy(true);
    const res = await callBridge(bridge, 'connectTradingView', { token: trimmed });
    setTvConnectBusy(false);
    if (!res.ok) {
      setTvConnectError(res.error);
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
      setTvTestResult(text.setup.signals.testSuccess(res.data.ms));
    } else {
      setTvTestError(res.error);
    }
  }

  async function handleDisconnectTv() {
    setTvDisconnectBusy(true);
    setTvDisconnectError(null);
    const res = await callBridge(bridge, 'disconnectTradingView');
    setTvDisconnectBusy(false);
    if (!res.ok) {
      setTvDisconnectError(res.error);
      return;
    }
    setTvDisconnectOpen(false);
    setTvTestResult(null);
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
    setTgConnectError(null);
    const trimmed = tgToken.trim();
    if (trimmed.length < 10) {
      setTgConnectError(text.setup.signals.telegramTokenRequired);
      return;
    }
    setTgConnectBusy(true);
    const res = await callBridge(bridge, 'connectTelegram', { token: trimmed });
    setTgConnectBusy(false);
    if (!res.ok) {
      setTgConnectError(res.error);
      return;
    }
    setTgToken('');
  }

  async function handleNewTelegramCode() {
    setNewCodeBusy(true);
    setNewCodeError(null);
    const res = await callBridge(bridge, 'newTelegramCode');
    setNewCodeBusy(false);
    if (!res.ok) setNewCodeError(res.error);
  }

  async function handleRemoveChat(chatId: string) {
    setRemovingChatId(chatId);
    setChatError(null);
    const res = await callBridge(bridge, 'removeTelegramChat', { chatId });
    setRemovingChatId(null);
    if (!res.ok) setChatError(res.error);
  }

  async function handleDefaultBotChange(botIdStr: string) {
    const botId = botIdStr === '' ? null : Number(botIdStr);
    if (botId !== null && (!Number.isInteger(botId) || botId <= 0)) return;
    setDefaultBotBusy(true);
    setDefaultBotError(null);
    const res = await callBridge(bridge, 'setTelegramDefaultBot', { botId });
    setDefaultBotBusy(false);
    if (!res.ok) setDefaultBotError(res.error);
  }

  async function handleDisconnectTg() {
    setTgDisconnectBusy(true);
    setTgDisconnectError(null);
    const res = await callBridge(bridge, 'disconnectTelegram');
    setTgDisconnectBusy(false);
    if (!res.ok) {
      setTgDisconnectError(res.error);
      return;
    }
    setTgDisconnectOpen(false);
  }

  async function handleDisableFutures() {
    setDisableFuturesBusy(true);
    setDisableFuturesError(null);
    const res = await callBridge(bridge, 'setFuturesEnabled', { enabled: false, riskAccepted: false });
    setDisableFuturesBusy(false);
    if (!res.ok) setDisableFuturesError(res.error);
  }

  async function handleUpdate() {
    setUpdateError(null);
    const res = await callBridge(bridge, 'installUpdate');
    if (!res.ok) setUpdateError(res.error);
  }

  const tvConnected = state.tradingView.status !== 'off' || Boolean(state.tradingView.url);
  const tgConnected =
    state.telegram.status !== 'off' || Boolean(state.telegram.botName) || Boolean(state.telegram.pairingCode);

  return (
    <section>
      <div className="page-header">
        <h1 className="page-title">{t.title}</h1>
      </div>

      {/* Binance section */}
      <div className="card">
        <h2 className="card-title">{t.binanceSection}</h2>
        {state.binance && (
          <>
            <dl className="kv-list">
              <dt>{t.accountMode}</dt>
              <dd>
                <span
                  className={`mode-badge ${
                    state.binance.mode === 'live' ? 'mode-badge-live' : 'mode-badge-demo'
                  }`}
                >
                  {state.binance.mode === 'live' ? text.header.liveBadge : text.header.demoBadge}
                </span>
              </dd>
              <dt>{t.keyType}</dt>
              <dd>{state.binance.kind === 'keypair' ? t.keyTypeKeypair : t.keyTypeHmac}</dd>
              <dt>{t.keyEnding}</dt>
              <dd className="input-mono">…{state.binance.keyEnding}</dd>
              <dt>{t.permissions}</dt>
              <dd>
                {t.spotPerm}: {state.binance.spot ? text.common.yes : text.common.no} · {t.futuresPerm}:{' '}
                {state.binance.futures ? text.common.yes : text.common.no}
              </dd>
              <dt>{t.statusLabel}</dt>
              <dd>{text.header.status[state.binance.status]}</dd>
            </dl>
            {state.binance.error && (
              <div className="notice notice-error" role="alert">
                {state.binance.error}
              </div>
            )}
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowChangeBinance((prev) => !prev)}
              >
                {showChangeBinance ? t.hideChangeAccount : t.changeAccountButton}
              </button>
              <button
                type="button"
                className="btn btn-danger-outline btn-sm"
                onClick={() => {
                  setRemoveBinanceError(null);
                  setRemoveBinanceOpen(true);
                }}
              >
                {t.removeBinanceButton}
              </button>
            </div>
          </>
        )}

        {showChangeBinance && (
          <div style={{ marginTop: 16 }}>
            <BinanceConnectForm
              bridge={bridge}
              secureStorage={state.secureStorage}
              idPrefix="settings-binance"
              onConnected={() => setShowChangeBinance(false)}
            />
          </div>
        )}
      </div>

      {/* TradingView section */}
      <div className="card">
        <h2 className="card-title">{t.tradingViewSection}</h2>
        <dl className="kv-list">
          <dt>{t.statusLabel}</dt>
          <dd>{text.header.status[state.tradingView.status]}</dd>
          <dt>{t.lastSignalLabel}</dt>
          <dd>{state.tradingView.lastSignalAt ? formatDateTime(state.tradingView.lastSignalAt) : t.neverLabel}</dd>
        </dl>

        {state.tradingView.error && (
          <div className="notice notice-error" role="alert">
            {state.tradingView.error}
          </div>
        )}

        {tvConnected ? (
          <div>
            {state.tradingView.url && (
              <CopyField
                id="settings-tv-url"
                label={text.setup.signals.webhookUrlLabel}
                value={state.tradingView.url}
              />
            )}
            <div className="btn-row">
              <button type="button" className="btn btn-sm" disabled={tvTestBusy} onClick={() => void handleTestTv()}>
                {tvTestBusy ? text.common.working : text.setup.signals.testConnection}
              </button>
              <button
                type="button"
                className="btn btn-danger-outline btn-sm"
                onClick={() => {
                  setTvDisconnectError(null);
                  setTvDisconnectOpen(true);
                }}
              >
                {text.common.disconnect}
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
            <p className="field-hint" style={{ marginBottom: 12 }}>
              {text.setup.signals.tradingViewNote}
            </p>
            <ol className="plain-list" style={{ marginBottom: 12 }}>
              {text.setup.signals.ngrokSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <div className="btn-row" style={{ marginBottom: 12 }}>
              <button type="button" className="btn btn-sm" disabled={tvLinkBusy} onClick={() => void handleOpenNgrok()}>
                {tvLinkBusy ? text.common.working : text.setup.signals.openNgrokButton}
              </button>
              {tvLinkError && (
                <span className="inline-error" role="alert">
                  {tvLinkError}
                </span>
              )}
            </div>
            <div className="field">
              <label htmlFor="settings-ngrok-token">{text.setup.signals.ngrokTokenLabel}</label>
              <input
                id="settings-ngrok-token"
                type="password"
                className="input input-mono"
                placeholder={text.setup.signals.ngrokTokenPlaceholder}
                value={ngrokToken}
                onChange={(e) => {
                  setNgrokToken(e.target.value);
                  setTvConnectError(null);
                }}
                disabled={tvConnectBusy}
              />
            </div>
            <div className="btn-row">
              <button type="submit" className="btn btn-primary btn-sm" disabled={tvConnectBusy}>
                {tvConnectBusy ? text.common.connecting : text.common.connect}
              </button>
              {tvConnectError && (
                <span className="inline-error" role="alert">
                  {tvConnectError}
                </span>
              )}
            </div>
          </form>
        )}
      </div>

      {/* Telegram section */}
      <div className="card">
        <h2 className="card-title">{t.telegramSection}</h2>
        <dl className="kv-list">
          <dt>{t.statusLabel}</dt>
          <dd>{text.header.status[state.telegram.status]}</dd>
          {state.telegram.botName && (
            <>
              <dt>{t.botNameLabel}</dt>
              <dd>{state.telegram.botName}</dd>
            </>
          )}
        </dl>

        {state.telegram.error && (
          <div className="notice notice-error" role="alert">
            {state.telegram.error}
          </div>
        )}

        {tgConnected ? (
          <div>
            {state.telegram.pairingCode && (
              <>
                <ol className="plain-list" style={{ marginBottom: 12 }}>
                  {text.setup.signals.pairingSteps(state.telegram.botName).map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                <CopyField
                  id="settings-tg-code"
                  label={text.setup.signals.pairingCodeLabel}
                  value={state.telegram.pairingCode}
                />
              </>
            )}
            <div className="btn-row" style={{ marginBottom: 14 }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={newCodeBusy}
                onClick={() => void handleNewTelegramCode()}
              >
                {newCodeBusy ? text.common.working : t.newCodeButton}
              </button>
              <button
                type="button"
                className="btn btn-danger-outline btn-sm"
                onClick={() => {
                  setTgDisconnectError(null);
                  setTgDisconnectOpen(true);
                }}
              >
                {text.common.disconnect}
              </button>
              {newCodeError && (
                <span className="inline-error" role="alert">
                  {newCodeError}
                </span>
              )}
            </div>

            <div style={{ marginBottom: 14 }}>
              <strong>{text.setup.signals.connectedChatsLabel}</strong>
              {state.telegram.chats.length === 0 ? (
                <p className="field-hint">{text.setup.signals.noChatsYet}</p>
              ) : (
                <ul className="chat-list">
                  {state.telegram.chats.map((chat) => (
                    <li key={chat.id} className="chat-item">
                      <div>
                        <strong>{chat.title}</strong>{' '}
                        <span className="badge badge-neutral">
                          {chat.kind === 'channel' ? t.chatChannel : t.chatPrivate}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={removingChatId === chat.id}
                        onClick={() => void handleRemoveChat(chat.id)}
                      >
                        {removingChatId === chat.id ? text.common.working : t.removeChatButton}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {chatError && (
                <div className="inline-error" role="alert">
                  {chatError}
                </div>
              )}
            </div>

            <div className="field" style={{ marginBottom: 0 }}>
              <label htmlFor="settings-tg-default-bot">{t.defaultBotLabel}</label>
              {bots.length === 0 ? (
                <p className="field-hint">{t.noBotsForDefault}</p>
              ) : (
                <select
                  id="settings-tg-default-bot"
                  className="select"
                  value={state.telegram.defaultBotId ? String(state.telegram.defaultBotId) : ''}
                  disabled={defaultBotBusy}
                  onChange={(e) => void handleDefaultBotChange(e.target.value)}
                >
                  <option value="">{text.common.none}</option>
                  {bots.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.form.name} ({bot.form.market})
                    </option>
                  ))}
                </select>
              )}
              {bots.length > 0 && <p className="field-hint">{t.defaultBotHint}</p>}
              {defaultBotError && (
                <div className="inline-error" role="alert">
                  {defaultBotError}
                </div>
              )}
            </div>
          </div>
        ) : (
          <form onSubmit={handleConnectTg} noValidate>
            <ol className="plain-list" style={{ marginBottom: 12 }}>
              {text.setup.signals.telegramSteps.map((step) => (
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
                {tgLinkBusy ? text.common.working : text.setup.signals.openBotFatherButton}
              </button>
              {tgLinkError && (
                <span className="inline-error" role="alert">
                  {tgLinkError}
                </span>
              )}
            </div>
            <div className="field">
              <label htmlFor="settings-tg-token">{text.setup.signals.telegramTokenLabel}</label>
              <input
                id="settings-tg-token"
                type="password"
                className="input input-mono"
                placeholder={text.setup.signals.telegramTokenPlaceholder}
                value={tgToken}
                onChange={(e) => {
                  setTgToken(e.target.value);
                  setTgConnectError(null);
                }}
                disabled={tgConnectBusy}
              />
            </div>
            <div className="btn-row">
              <button type="submit" className="btn btn-primary btn-sm" disabled={tgConnectBusy}>
                {tgConnectBusy ? text.common.connecting : text.common.connect}
              </button>
              {tgConnectError && (
                <span className="inline-error" role="alert">
                  {tgConnectError}
                </span>
              )}
            </div>
          </form>
        )}
      </div>

      {/* Futures section */}
      <div className="card">
        <h2 className="card-title">{t.futuresSection}</h2>
        {state.futuresEnabled ? (
          <>
            <p>{t.futuresEnabledNote}</p>
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-sm"
                disabled={disableFuturesBusy}
                onClick={() => void handleDisableFutures()}
              >
                {disableFuturesBusy ? text.common.working : t.disableFuturesButton}
              </button>
              {disableFuturesError && (
                <span className="inline-error" role="alert">
                  {disableFuturesError}
                </span>
              )}
            </div>
          </>
        ) : (
          <>
            <p>{t.futuresDisabledNote}</p>
            <FuturesGate bridge={bridge} idPrefix="settings-futures" />
          </>
        )}
      </div>

      {/* Keep running section */}
      <div className="card">
        <h2 className="card-title">{text.keepOn.title}</h2>
        <KeepOnToggles bridge={bridge} state={state} />
        <KeepOnGuide bridge={bridge} state={state} />
      </div>

      {/* Language section */}
      <div className="card">
        <h2 className="card-title">{t.languageSection}</h2>
        <LanguageSelect bridge={bridge} id="settings-language" />
      </div>

      {/* About section */}
      <div className="card">
        <h2 className="card-title">{t.aboutSection}</h2>
        <dl className="kv-list" style={{ marginBottom: 0 }}>
          <dt>{t.versionLabel}</dt>
          <dd>
            {text.appName} v{state.version}
          </dd>
        </dl>
        {state.update && (
          <div style={{ marginTop: 12 }}>
            <strong>{t.updateAvailable(state.update.version)}</strong>
            <p className="field-hint">{t.updateHint}</p>
            <button type="button" className="btn btn-primary" disabled={state.update.downloading} onClick={() => void handleUpdate()}>
              {state.update.downloading ? t.updateBusy : t.updateButton}
            </button>
            {updateError && (
              <div className="inline-error" role="alert">
                {updateError}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Remove Binance confirmation */}
      <Dialog
        open={removeBinanceOpen}
        title={t.removeBinanceTitle}
        onClose={() => !removeBinanceBusy && setRemoveBinanceOpen(false)}
      >
        <p>{t.removeBinanceBody}</p>
        {removeBinanceError && (
          <div className="inline-error" role="alert">
            {removeBinanceError}
          </div>
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="btn"
            disabled={removeBinanceBusy}
            onClick={() => setRemoveBinanceOpen(false)}
          >
            {text.common.cancel}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={removeBinanceBusy}
            onClick={() => void handleRemoveBinance()}
          >
            {removeBinanceBusy ? text.common.working : t.removeBinanceConfirm}
          </button>
        </div>
      </Dialog>

      {/* Disconnect TradingView confirmation */}
      <Dialog
        open={tvDisconnectOpen}
        title={t.disconnectTvTitle}
        onClose={() => !tvDisconnectBusy && setTvDisconnectOpen(false)}
      >
        <p>{t.disconnectTvBody}</p>
        {tvDisconnectError && (
          <div className="inline-error" role="alert">
            {tvDisconnectError}
          </div>
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="btn"
            disabled={tvDisconnectBusy}
            onClick={() => setTvDisconnectOpen(false)}
          >
            {text.common.cancel}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={tvDisconnectBusy}
            onClick={() => void handleDisconnectTv()}
          >
            {tvDisconnectBusy ? text.common.working : t.disconnectTvConfirm}
          </button>
        </div>
      </Dialog>

      {/* Disconnect Telegram confirmation */}
      <Dialog
        open={tgDisconnectOpen}
        title={t.disconnectTgTitle}
        onClose={() => !tgDisconnectBusy && setTgDisconnectOpen(false)}
      >
        <p>{t.disconnectTgBody}</p>
        {tgDisconnectError && (
          <div className="inline-error" role="alert">
            {tgDisconnectError}
          </div>
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="btn"
            disabled={tgDisconnectBusy}
            onClick={() => setTgDisconnectOpen(false)}
          >
            {text.common.cancel}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={tgDisconnectBusy}
            onClick={() => void handleDisconnectTg()}
          >
            {tgDisconnectBusy ? text.common.working : t.disconnectTgConfirm}
          </button>
        </div>
      </Dialog>
    </section>
  );
}
