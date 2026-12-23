import { useCallback, useEffect, useState } from 'react';
import type { AppState, BotView, Bridge } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { AlertMessagesPanel } from '../components/AlertMessagesPanel.js';
import { BotFormEditor } from '../components/BotFormEditor.js';
import { Dialog } from '../components/Dialog.js';
import { formatUsdt } from '../format.js';
import { text } from '../text.js';

interface BotsScreenProps {
  bridge: Bridge;
  state: AppState;
}

export function BotsScreen({ bridge, state }: BotsScreenProps) {
  const [bots, setBots] = useState<BotView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [editing, setEditing] = useState<{ mode: 'new' } | { mode: 'edit'; bot: BotView } | null>(null);
  const [alertsBot, setAlertsBot] = useState<BotView | null>(null);
  const [deletingBot, setDeletingBot] = useState<BotView | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [toggleBusyId, setToggleBusyId] = useState<number | null>(null);
  const [toggleErrors, setToggleErrors] = useState<Record<number, string>>({});

  const t = text.bots;

  const loadBots = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const res = await callBridge(bridge, 'listBots');
    setLoading(false);
    if (res.ok) {
      setBots(res.data);
    } else {
      setLoadError(res.error);
    }
  }, [bridge]);

  useEffect(() => {
    void loadBots();
  }, [loadBots]);

  async function handleToggleActive(bot: BotView) {
    setToggleBusyId(bot.id);
    setToggleErrors((prev) => {
      const next = { ...prev };
      delete next[bot.id];
      return next;
    });
    const res = await callBridge(bridge, 'setBotActive', { id: bot.id, active: !bot.active });
    setToggleBusyId(null);
    if (!res.ok) {
      setToggleErrors((prev) => ({ ...prev, [bot.id]: res.error }));
      return;
    }
    await loadBots();
  }

  async function handleConfirmDelete() {
    if (!deletingBot) return;
    setDeleteBusy(true);
    setDeleteError(null);
    const res = await callBridge(bridge, 'deleteBot', { id: deletingBot.id });
    setDeleteBusy(false);
    if (!res.ok) {
      setDeleteError(res.error);
      return;
    }
    setDeletingBot(null);
    await loadBots();
  }

  return (
    <section>
      <div className="page-header">
        <h1 className="page-title">{t.title}</h1>
        {!editing && (
          <button type="button" className="btn btn-primary" onClick={() => setEditing({ mode: 'new' })}>
            {t.newBotButton}
          </button>
        )}
      </div>

      {loadError && (
        <div className="notice notice-error" role="alert">
          <span>{loadError}</span>{' '}
          <button type="button" className="btn btn-sm" onClick={() => void loadBots()}>
            {text.common.retry}
          </button>
        </div>
      )}

      {editing && (
        <div className="card">
          <h2 className="card-title">{editing.mode === 'new' ? t.newBotTitle : t.editBotTitle}</h2>
          <BotFormEditor
            key={editing.mode === 'edit' ? editing.bot.id : 'new'}
            bridge={bridge}
            futuresEnabled={state.futuresEnabled}
            initialBotId={editing.mode === 'edit' ? editing.bot.id : undefined}
            initialForm={editing.mode === 'edit' ? editing.bot.form : undefined}
            onSaved={() => {
              setEditing(null);
              void loadBots();
            }}
            onCancel={() => setEditing(null)}
          />
        </div>
      )}

      {loading && bots.length === 0 ? (
        <p className="text-muted">{text.common.loading}</p>
      ) : bots.length === 0 ? (
        <div className="card">
          <p className="text-muted" style={{ marginBottom: 12 }}>
            {t.empty}
          </p>
          {!editing && (
            <button type="button" className="btn btn-primary" onClick={() => setEditing({ mode: 'new' })}>
              {t.newBotButton}
            </button>
          )}
        </div>
      ) : (
        bots.map((bot) => {
          const tpText =
            bot.form.takeProfits.length === 0
              ? t.summary.noTakeProfit
              : bot.form.takeProfits.map((tp) => `${tp.pct}% (${tp.share}%)`).join(', ');
          const isToggleBusy = toggleBusyId === bot.id;

          return (
            <article key={bot.id} className="card">
              <div className="bot-card-header">
                <div className="btn-row">
                  <h2 className="card-title" style={{ marginBottom: 0 }}>
                    {bot.form.name}
                  </h2>
                  <span className="badge badge-neutral">{bot.form.market}</span>
                  <span className={`badge ${bot.active ? 'badge-ok' : 'badge-warning'}`}>
                    {bot.active ? t.statusActive : t.statusPaused}
                  </span>
                  {bot.openPositions > 0 && (
                    <span className="badge badge-neutral">{t.openPositionsCount(bot.openPositions)}</span>
                  )}
                </div>

                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={isToggleBusy}
                  onClick={() => void handleToggleActive(bot)}
                >
                  {isToggleBusy ? text.common.working : bot.active ? t.turnOff : t.turnOn}
                </button>
              </div>

              {toggleErrors[bot.id] && (
                <div className="inline-error" role="alert" style={{ marginBottom: 8 }}>
                  {toggleErrors[bot.id]}
                </div>
              )}

              <div className="bot-meta">
                {bot.form.entry.type === 'scaled' && <span>{t.form.entryScaled}</span>}
                <span>
                  <strong>{t.summary.size}:</strong> ${formatUsdt(bot.form.sizeUsdt)}
                </span>
                <span>
                  <strong>{t.summary.stopLoss}:</strong> {bot.form.stopLossPct}%
                </span>
                <span>
                  <strong>{t.summary.takeProfit}:</strong> {tpText}
                </span>
                <span>
                  <strong>{t.summary.dailyLimit}:</strong> ${formatUsdt(bot.form.maxDailyLossUsdt)}
                </span>
              </div>

              <div className="btn-row">
                <button type="button" className="btn btn-sm" onClick={() => setEditing({ mode: 'edit', bot })}>
                  {text.common.edit}
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setAlertsBot(bot)}>
                  {t.alertMessagesButton}
                </button>
                <button
                  type="button"
                  className="btn btn-danger-outline btn-sm"
                  onClick={() => {
                    setDeleteError(null);
                    setDeletingBot(bot);
                  }}
                >
                  {text.common.delete}
                </button>
              </div>
            </article>
          );
        })
      )}

      {/* Alert messages dialog */}
      <Dialog
        open={alertsBot !== null}
        title={alertsBot ? t.alertsDialog.title(alertsBot.form.name) : ''}
        onClose={() => setAlertsBot(null)}
      >
        {alertsBot && (
          <AlertMessagesPanel
            bridge={bridge}
            botId={alertsBot.id}
            webhookUrl={state.tradingView.url}
            allowRotate
          />
        )}
      </Dialog>

      {/* Delete bot confirmation dialog */}
      <Dialog
        open={deletingBot !== null}
        title={t.deleteDialogTitle}
        onClose={() => !deleteBusy && setDeletingBot(null)}
      >
        {deletingBot && (
          <>
            <p>{t.deleteDialogBody(deletingBot.form.name)}</p>
            {deleteError && (
              <div className="inline-error" role="alert">
                {deleteError}
              </div>
            )}
            <div className="modal-actions">
              <button type="button" className="btn" disabled={deleteBusy} onClick={() => setDeletingBot(null)}>
                {text.common.cancel}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={deleteBusy}
                onClick={() => void handleConfirmDelete()}
              >
                {deleteBusy ? text.common.working : t.deleteConfirm}
              </button>
            </div>
          </>
        )}
      </Dialog>
    </section>
  );
}
