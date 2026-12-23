import { useCallback, useEffect, useState } from 'react';
import type { AppState, Bridge, LinkState } from '../shared/api.js';
import { callBridge, resolveBridge } from './bridge.js';
import { BotsScreen } from './screens/BotsScreen.js';
import { DashboardScreen, type NavTab } from './screens/DashboardScreen.js';
import { HelpScreen } from './screens/HelpScreen.js';
import { HistoryScreen } from './screens/HistoryScreen.js';
import { SettingsScreen } from './screens/SettingsScreen.js';
import { SetupWizard } from './screens/SetupWizard.js';
import { setLanguage, text } from './text.js';

interface AppProps {
  bridge?: Bridge;
}

function StatusPill({ label, status }: { label: string; status: LinkState }) {
  return (
    <span className={`status-pill status-${status}`}>
      <span className="status-dot" aria-hidden="true" />
      <span>
        {label}: {text.header.status[status]}
      </span>
    </span>
  );
}

export function App({ bridge: providedBridge }: AppProps) {
  const [bridge, setBridge] = useState<Bridge | null>(providedBridge ?? null);
  const [state, setState] = useState<AppState | null>(null);
  const [initError, setInitError] = useState<string | null>(null);

  const [wizardActive, setWizardActive] = useState<boolean>(false);
  const [tab, setTab] = useState<NavTab>('dashboard');

  const [stopBusy, setStopBusy] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);

  useEffect(() => {
    if (providedBridge) {
      setBridge(providedBridge);
      return;
    }
    let active = true;
    void resolveBridge().then((b) => {
      if (active) setBridge(b);
    });
    return () => {
      active = false;
    };
  }, [providedBridge]);

  const loadInitialState = useCallback(async (activeBridge: Bridge) => {
    setInitError(null);
    const res = await callBridge(activeBridge, 'getState');
    if (res.ok) {
      setState(res.data);
      if (!res.data.riskAccepted || res.data.binance === null) {
        setWizardActive(true);
      }
    } else {
      setInitError(res.error);
    }
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let mounted = true;
    const unsubscribe = bridge.onState((nextState) => {
      if (!mounted) return;
      setState(nextState);
      if (!nextState.riskAccepted || nextState.binance === null) {
        setWizardActive(true);
      }
    });
    void loadInitialState(bridge);
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [bridge, loadInitialState]);

  // A page always opens at its top.
  useEffect(() => {
    document.documentElement.scrollTop = 0;
  }, [tab, wizardActive]);

  async function handleToggleTrading() {
    if (!bridge || !state) return;
    setStopBusy(true);
    setStopError(null);
    const res = await callBridge(bridge, 'setTradingStopped', { stopped: !state.tradingStopped });
    setStopBusy(false);
    if (!res.ok) {
      setStopError(res.error);
    }
  }

  if (state) setLanguage(state.language);

  if (initError) {
    return (
      <div className="center-screen">
        <div className="card" style={{ maxWidth: 460 }}>
          <h1 className="card-title">{text.appName}</h1>
          <div className="notice notice-error" role="alert">
            {initError}
          </div>
          {bridge && (
            <button type="button" className="btn btn-primary" onClick={() => void loadInitialState(bridge)}>
              {text.common.retry}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (!bridge || !state) {
    return (
      <div className="center-screen">
        <p className="text-muted">{text.common.loading}</p>
      </div>
    );
  }

  const mustShowWizard = !state.riskAccepted || state.binance === null || wizardActive;

  const alertsStrip = state.alerts.length > 0 && (
    <div className="alerts-strip" role="region" aria-label={text.alerts.regionLabel}>
      {state.alerts.map((alert, idx) => (
        <div
          key={`${alert.at}-${idx}`}
          className={`alert-item ${alert.level === 'error' ? 'alert-error' : 'alert-warning'}`}
          role="alert"
        >
          <span className="alert-level">
            {alert.level === 'error' ? text.alerts.errorPrefix : text.alerts.warningPrefix}:
          </span>
          <span>{alert.text}</span>
        </div>
      ))}
    </div>
  );

  if (mustShowWizard) {
    return (
      <div className="app-shell">
        {alertsStrip}
        <SetupWizard
          bridge={bridge}
          state={state}
          onFinish={() => {
            setWizardActive(false);
            setTab('dashboard');
          }}
        />
      </div>
    );
  }

  const binanceStatus: LinkState = state.binance ? state.binance.status : 'off';

  const navItems: { id: NavTab; label: string }[] = [
    { id: 'dashboard', label: text.nav.dashboard },
    { id: 'bots', label: text.nav.bots },
    { id: 'history', label: text.nav.history },
    { id: 'settings', label: text.nav.settings },
    { id: 'help', label: text.nav.help },
  ];

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand">{text.appName}</span>
          {state.binance && (
            <span
              className={`mode-badge ${
                state.binance.mode === 'live' ? 'mode-badge-live' : 'mode-badge-demo'
              }`}
            >
              {state.binance.mode === 'live' ? text.header.liveBadge : text.header.demoBadge}
            </span>
          )}
          <div className="status-pills">
            <StatusPill label={text.header.binance} status={binanceStatus} />
            <StatusPill label={text.header.tradingView} status={state.tradingView.status} />
            <StatusPill label={text.header.telegram} status={state.telegram.status} />
          </div>
        </div>

        <div className="topbar-right">
          {state.tradingStopped && (
            <span className="badge badge-warning">{text.header.tradingStoppedHint}</span>
          )}
          <button
            type="button"
            className={`btn btn-sm ${state.tradingStopped ? 'btn-primary' : 'btn-danger-outline'}`}
            disabled={stopBusy}
            onClick={() => void handleToggleTrading()}
          >
            {stopBusy
              ? text.common.working
              : state.tradingStopped
                ? text.header.resumeTrading
                : text.header.stopNewTrades}
          </button>
          {stopError && (
            <span className="inline-error" role="alert" style={{ marginTop: 0 }}>
              {stopError}
            </span>
          )}
        </div>
      </header>

      {alertsStrip}

      <div className="app-body">
        <nav className="sidebar" aria-label={text.nav.label}>
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-btn ${tab === item.id ? 'active' : ''}`}
              aria-current={tab === item.id ? 'page' : undefined}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <main className="main-content">
          {tab === 'dashboard' && <DashboardScreen bridge={bridge} state={state} onNavigate={setTab} />}
          {tab === 'bots' && <BotsScreen bridge={bridge} state={state} />}
          {tab === 'history' && <HistoryScreen bridge={bridge} />}
          {tab === 'settings' && <SettingsScreen bridge={bridge} state={state} />}
          {tab === 'help' && <HelpScreen bridge={bridge} state={state} />}
        </main>
      </div>
    </div>
  );
}
