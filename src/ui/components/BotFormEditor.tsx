import { useRef, useState, type FormEvent } from 'react';
import { botFormSchema, DEFAULT_BOT, type BotForm, type Bridge } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { formatUsdt } from '../format.js';
import { text } from '../text.js';
import { FuturesGate } from './FuturesGate.js';
import { parseDecimalInput as toNum } from './ManagePositionDialog.js';
import '../botform.css';

interface BotFormEditorProps {
  bridge: Bridge;
  futuresEnabled: boolean;
  initialBotId?: number;
  initialForm?: BotForm;
  simple?: boolean;
  submitLabel?: string;
  onSaved: (botId: number) => void;
  onCancel?: () => void;
}

interface TpDraft {
  pct: string;
  share: string;
}

function guardDraft(rule: BotForm['usdtdGuard']['closeLongs']) {
  return { enabled: !!rule, count: String(rule?.count ?? 2), withinMin: String(rule?.withinMin ?? 15) };
}

function guardValue(rule: ReturnType<typeof guardDraft>) {
  return rule.enabled ? { count: toNum(rule.count), withinMin: toNum(rule.withinMin) } : null;
}

export function BotFormEditor({
  bridge,
  futuresEnabled,
  initialBotId,
  initialForm,
  simple = false,
  submitLabel,
  onSaved,
  onCancel,
}: BotFormEditorProps) {
  const base = initialForm ?? DEFAULT_BOT;
  const t = text.bots.form;

  const [name, setName] = useState(base.name);
  const [market, setMarket] = useState<'SPOT' | 'FUTURES'>(base.market);
  const [sizeUsdt, setSizeUsdt] = useState(String(base.sizeUsdt));
  const [stopLossPct, setStopLossPct] = useState(String(base.stopLossPct));
  const [maxDailyLossUsdt, setMaxDailyLossUsdt] = useState(String(base.maxDailyLossUsdt));

  // Take profits (single TP input in simple mode, full list in regular mode)
  const [singleTpPct, setSingleTpPct] = useState(base.takeProfits[0] ? String(base.takeProfits[0].pct) : '3');
  const [tpRows, setTpRows] = useState<TpDraft[]>(
    base.takeProfits.map((tp) => ({ pct: String(tp.pct), share: String(tp.share) })),
  );

  // Futures fields
  const [leverage, setLeverage] = useState(String(base.leverage));
  const [marginMode, setMarginMode] = useState<'isolated' | 'cross'>(base.marginMode);

  // Advanced fields (More options)
  const [entryType, setEntryType] = useState<BotForm['entry']['type']>(base.entry.type);
  const [entryOffsetPct, setEntryOffsetPct] = useState(
    base.entry.type === 'limit' ? String(base.entry.offsetPct) : '0.5',
  );
  const [entryCancelAfterMin, setEntryCancelAfterMin] = useState(
    base.entry.type !== 'market' ? String(base.entry.cancelAfterMin) : '60',
  );
  const [tiers, setTiers] = useState<TpDraft[]>(
    base.entry.type === 'scaled'
      ? base.entry.tiers.map((row) => ({ pct: String(row.offsetPct), share: String(row.share) }))
      : [{ pct: '0', share: '50' }, { pct: '1', share: '50' }],
  );
  const entryTotal = tiers.reduce((sum, row) => sum + (toNum(row.share) || 0), 0);
  const [limits, setLimits] = useState({
    maxLongPositions: String(base.maxLongPositions ?? ''),
    maxShortPositions: String(base.maxShortPositions ?? ''),
  });
  const [guards, setGuards] = useState({
    closeLongs: guardDraft(base.usdtdGuard.closeLongs),
    closeShorts: guardDraft(base.usdtdGuard.closeShorts),
  });
  const [breakEvenAfterFirstTp, setBreakEvenAfterFirstTp] = useState(base.breakEvenAfterFirstTp);
  const [trailingEnabled, setTrailingEnabled] = useState(base.trailingStop !== null);
  const [trailingActivatePct, setTrailingActivatePct] = useState(
    base.trailingStop ? String(base.trailingStop.activatePct) : '2',
  );
  const [trailingCallbackPct, setTrailingCallbackPct] = useState(
    base.trailingStop ? String(base.trailingStop.callbackPct) : '0.5',
  );
  const [dcaEnabled, setDcaEnabled] = useState(base.addToPosition !== null);
  const [dcaSizeUsdt, setDcaSizeUsdt] = useState(base.addToPosition ? String(base.addToPosition.sizeUsdt) : '50');
  const [dcaMaxTimes, setDcaMaxTimes] = useState(base.addToPosition ? String(base.addToPosition.maxTimes) : '2');
  const [maxOpenPositions, setMaxOpenPositions] = useState(String(base.maxOpenPositions));
  const [closeAfterMin, setCloseAfterMin] = useState(base.closeAfterMin !== null ? String(base.closeAfterMin) : '');

  const moreOptions = useRef<HTMLDetailsElement>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitBusy, setSubmitBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const sizeNum = toNum(sizeUsdt);
  const slNum = toNum(stopLossPct);
  const estLoss =
    Number.isFinite(sizeNum) && Number.isFinite(slNum) && sizeNum > 0 && slNum > 0 ? (sizeNum * slNum) / 100 : null;

  const tpShareSum = tpRows.reduce((acc, row) => acc + (Number.isFinite(toNum(row.share)) ? toNum(row.share) : 0), 0);

  function clearFieldError(key: string) {
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setSubmitError(null);
  }

  function updateTiers(rows: TpDraft[]) {
    setTiers(rows);
    clearFieldError('entry');
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitError(null);

    if (market === 'FUTURES' && !futuresEnabled) {
      setFieldErrors({ market: t.futuresGateRequiredError });
      return;
    }

    const takeProfits = simple
      ? singleTpPct.trim() === ''
        ? []
        : [{ pct: toNum(singleTpPct), share: 100 }]
      : tpRows.map((r) => ({ pct: toNum(r.pct), share: toNum(r.share) }));

    const futures = !simple && market === 'FUTURES';
    const candidate = {
      maxLongPositions: futures && limits.maxLongPositions ? toNum(limits.maxLongPositions) : null,
      maxShortPositions: futures && limits.maxShortPositions ? toNum(limits.maxShortPositions) : null,
      usdtdGuard: {
        closeLongs: simple ? null : guardValue(guards.closeLongs),
        closeShorts: futures ? guardValue(guards.closeShorts) : null,
      },
      name,
      market,
      sizeUsdt: toNum(sizeUsdt),
      leverage: market === 'SPOT' ? DEFAULT_BOT.leverage : toNum(leverage),
      marginMode: market === 'SPOT' ? DEFAULT_BOT.marginMode : marginMode,
      entry:
        simple || entryType === 'market'
          ? { type: 'market' as const }
          : {
              type: entryType,
              ...(entryType === 'scaled'
                ? { tiers: tiers.map((row) => ({ offsetPct: toNum(row.pct), share: toNum(row.share) })) }
                : { offsetPct: toNum(entryOffsetPct) }),
              cancelAfterMin: toNum(entryCancelAfterMin),
            },
      takeProfits,
      stopLossPct: toNum(stopLossPct),
      breakEvenAfterFirstTp: simple ? false : breakEvenAfterFirstTp,
      trailingStop:
        simple || !trailingEnabled || market === 'SPOT'
          ? null
          : { activatePct: toNum(trailingActivatePct), callbackPct: toNum(trailingCallbackPct) },
      addToPosition:
        simple || !dcaEnabled
          ? null
          : { sizeUsdt: toNum(dcaSizeUsdt), maxTimes: toNum(dcaMaxTimes) },
      maxOpenPositions: simple ? DEFAULT_BOT.maxOpenPositions : toNum(maxOpenPositions),
      maxDailyLossUsdt: toNum(maxDailyLossUsdt),
      closeAfterMin: simple || closeAfterMin.trim() === '' ? null : toNum(closeAfterMin),
    };

    const parsed = botFormSchema.safeParse(candidate);
    if (!parsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form');
        if (!nextErrors[key]) {
          nextErrors[key] = issue.code === 'invalid_type' ? t.invalidNumber : issue.message;
        }
      }
      const advanced = [
        'entry', 'breakEvenAfterFirstTp', 'trailingStop', 'addToPosition', 'maxOpenPositions',
        'closeAfterMin', 'maxLongPositions', 'maxShortPositions', 'usdtdGuard',
      ];
      if (moreOptions.current && advanced.some((key) => nextErrors[key])) moreOptions.current.open = true;
      setFieldErrors(nextErrors);
      return;
    }

    setFieldErrors({});
    setSubmitBusy(true);
    const res = await callBridge(bridge, 'saveBot', {
      ...(initialBotId !== undefined ? { id: initialBotId } : {}),
      form: parsed.data,
    });
    setSubmitBusy(false);

    if (!res.ok) {
      setSubmitError(res.error);
      return;
    }
    onSaved(res.data.id);
  }

  return (
    <form onSubmit={handleSubmit} noValidate>
      <div className="field">
        <label htmlFor="bot-name">{t.nameLabel}</label>
        <input
          id="bot-name"
          type="text"
          className="input"
          placeholder={t.namePlaceholder}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            clearFieldError('name');
          }}
        />
        {fieldErrors.name && (
          <div className="inline-error" role="alert">
            {fieldErrors.name}
          </div>
        )}
      </div>

      <div className="field">
        <label htmlFor="bot-market">{t.marketLabel}</label>
        <select
          id="bot-market"
          className="select"
          value={market}
          onChange={(e) => {
            const next = e.target.value === 'FUTURES' ? 'FUTURES' : 'SPOT';
            setMarket(next);
            clearFieldError('leverage');
            if (next === 'SPOT') setTrailingEnabled(false);
            clearFieldError('market');
            clearFieldError('stopLossPct');
            clearFieldError('trailingStop');
          }}
        >
          <option value="SPOT">{t.spotOption}</option>
          <option value="FUTURES">{t.futuresOption}</option>
        </select>
        {fieldErrors.market && (
          <div className="inline-error" role="alert">
            {fieldErrors.market}
          </div>
        )}
      </div>

      {market === 'FUTURES' && (
        <>
          {!futuresEnabled && (
            <FuturesGate
              bridge={bridge}
              idPrefix="bot-form-futures"
              onEnabled={() => clearFieldError('market')}
            />
          )}
          <div className="notice notice-warning">{t.futuresManualWarning}</div>

          <div className="grid-2">
            <div className="field">
              <label htmlFor="bot-leverage">{t.leverageLabel}</label>
              <input
                id="bot-leverage"
                type="number"
                min={1}
                max={20}
                step={1}
                className="input"
                value={leverage}
                onChange={(e) => {
                  setLeverage(e.target.value);
                  clearFieldError('leverage');
                  clearFieldError('stopLossPct');
                }}
              />
              {fieldErrors.leverage && (
                <div className="inline-error" role="alert">
                  {fieldErrors.leverage}
                </div>
              )}
            </div>

            <div className="field">
              <label htmlFor="bot-margin-mode">{t.marginModeLabel}</label>
              <select
                id="bot-margin-mode"
                className="select"
                value={marginMode}
                onChange={(e) => setMarginMode(e.target.value === 'cross' ? 'cross' : 'isolated')}
              >
                <option value="isolated">{t.marginIsolated}</option>
                <option value="cross">{t.marginCross}</option>
              </select>
            </div>
          </div>
        </>
      )}

      <div className="grid-2">
        <div className="field">
          <label htmlFor="bot-size">{t.sizeUsdtLabel}</label>
          <input
            id="bot-size"
            type="text"
            inputMode="decimal"
            className="input"
            value={sizeUsdt}
            onChange={(e) => {
              setSizeUsdt(e.target.value);
              clearFieldError('sizeUsdt');
            }}
          />
          {fieldErrors.sizeUsdt && (
            <div className="inline-error" role="alert">
              {fieldErrors.sizeUsdt}
            </div>
          )}
        </div>

        <div className="field">
          <label htmlFor="bot-sl">{t.stopLossPctLabel}</label>
          <input
            id="bot-sl"
            type="text"
            inputMode="decimal"
            className="input"
            value={stopLossPct}
            onChange={(e) => {
              setStopLossPct(e.target.value);
              clearFieldError('stopLossPct');
            }}
          />
          {estLoss !== null && <div className="field-hint">{t.estimatedLoss(formatUsdt(estLoss))}</div>}
          {fieldErrors.stopLossPct && (
            <div className="inline-error" role="alert">
              {fieldErrors.stopLossPct}
            </div>
          )}
        </div>
      </div>

      {simple ? (
        <div className="field">
          <label htmlFor="bot-single-tp">{t.singleTpPctLabel}</label>
          <input
            id="bot-single-tp"
            type="text"
            inputMode="decimal"
            className="input"
            value={singleTpPct}
            onChange={(e) => {
              setSingleTpPct(e.target.value);
              clearFieldError('takeProfits');
            }}
          />
          <div className="field-hint">{t.singleTpHint}</div>
          {fieldErrors.takeProfits && (
            <div className="inline-error" role="alert">
              {fieldErrors.takeProfits}
            </div>
          )}
        </div>
      ) : (
        <div className="field">
          <label>{t.takeProfitsLabel}</label>
          <div className="field-hint" style={{ marginTop: 0, marginBottom: 8 }}>
            {t.takeProfitsHint}
          </div>
          {tpRows.map((row, idx) => (
            <div className="tp-row" key={idx}>
              <div>
                <label htmlFor={`tp-pct-${idx}`}>{t.tpPctLabel}</label>
                <input
                  id={`tp-pct-${idx}`}
                  type="text"
                  inputMode="decimal"
                  className="input"
                  value={row.pct}
                  onChange={(e) => {
                    const next = tpRows.map((r, i) => (i === idx ? { ...r, pct: e.target.value } : r));
                    setTpRows(next);
                    clearFieldError('takeProfits');
                  }}
                />
              </div>
              <div>
                <label htmlFor={`tp-share-${idx}`}>{t.tpShareLabel}</label>
                <input
                  id={`tp-share-${idx}`}
                  type="text"
                  inputMode="decimal"
                  className="input"
                  value={row.share}
                  onChange={(e) => {
                    const next = tpRows.map((r, i) => (i === idx ? { ...r, share: e.target.value } : r));
                    setTpRows(next);
                    clearFieldError('takeProfits');
                  }}
                />
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setTpRows((prev) => prev.filter((_, i) => i !== idx));
                  clearFieldError('takeProfits');
                  clearFieldError('breakEvenAfterFirstTp');
                }}
              >
                {t.removeTpButton}
              </button>
            </div>
          ))}
          <div className="btn-row">
            {tpRows.length < 4 && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  const remaining = Math.max(0, 100 - tpShareSum);
                  setTpRows((prev) => [...prev, { pct: '3', share: String(remaining || 50) }]);
                  clearFieldError('takeProfits');
                }}
              >
                {t.addTpButton}
              </button>
            )}
            {tpRows.length > 0 && <span className="field-hint">{t.tpTotalLabel(tpShareSum)}</span>}
          </div>
          {fieldErrors.takeProfits && (
            <div className="inline-error" role="alert">
              {fieldErrors.takeProfits}
            </div>
          )}
        </div>
      )}

      <div className="field">
        <label htmlFor="bot-daily-loss">{t.maxDailyLossLabel}</label>
        <input
          id="bot-daily-loss"
          type="text"
          inputMode="decimal"
          className="input"
          value={maxDailyLossUsdt}
          onChange={(e) => {
            setMaxDailyLossUsdt(e.target.value);
            clearFieldError('maxDailyLossUsdt');
          }}
        />
        <div className="field-hint">{t.maxDailyLossHint}</div>
        {fieldErrors.maxDailyLossUsdt && (
          <div className="inline-error" role="alert">
            {fieldErrors.maxDailyLossUsdt}
          </div>
        )}
      </div>

      {!simple && (
        <details ref={moreOptions} className="details-box">
          <summary>{t.moreOptionsSummary}</summary>
          <div className="details-content">
            <div className="field">
              <label htmlFor="bot-entry-type">{t.entryTypeLabel}</label>
              <select
                id="bot-entry-type"
                className="select"
                value={entryType}
                onChange={(e) => {
                  setEntryType(e.target.value as BotForm['entry']['type']);
                  clearFieldError('entry');
                }}
              >
                <option value="market">{t.entryMarket}</option>
                <option value="limit">{t.entryLimit}</option>
                <option value="scaled">{t.entryScaled}</option>
              </select>
            </div>

            {entryType === 'scaled' && (
              <div className="field scaled-entry">
                <p className="field-hint">{t.scaledHint}</p>
                {tiers.map((row, idx) => (
                  <div className="tp-row" key={idx}>
                    {(['pct', 'share'] as const).map((key) => (
                      <div key={key}>
                        <label htmlFor={`entry-${key}-${idx}`}>{key === 'pct' ? t.betterPrice : t.tpShareLabel}</label>
                        <input
                          id={`entry-${key}-${idx}`}
                          type="text"
                          inputMode="decimal"
                          className="input"
                          value={row[key]}
                          onChange={(e) => updateTiers(tiers.map((r, i) => i === idx ? { ...r, [key]: e.target.value } : r))}
                        />
                      </div>
                    ))}
                    {tiers.length > 2 && (
                      <button type="button" className="btn btn-sm" onClick={() => updateTiers(tiers.filter((_, i) => i !== idx))}>
                        {t.removeTpButton}
                      </button>
                    )}
                  </div>
                ))}
                <div className="btn-row">
                  {tiers.length < 5 && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => updateTiers([...tiers, { pct: String(tiers.length), share: String(Math.max(0, 100 - entryTotal) || 50) }])}
                    >
                      {t.addOrder}
                    </button>
                  )}
                  <span className="field-hint">{t.tpTotalLabel(Number(entryTotal.toFixed(8)))}</span>
                  {Math.abs(entryTotal - 100) > 0.01 && !fieldErrors.entry && <span className="field-hint">{t.shareHint}</span>}
                </div>
              </div>
            )}
            {entryType !== 'market' && (
              <div className="grid-2">
                {entryType === 'limit' && (
                  <div className="field">
                    <label htmlFor="bot-entry-offset">{t.entryOffsetLabel}</label>
                    <input
                      id="bot-entry-offset"
                      type="text"
                      inputMode="decimal"
                      className="input"
                      value={entryOffsetPct}
                      onChange={(e) => {
                        setEntryOffsetPct(e.target.value);
                        clearFieldError('entry');
                      }}
                    />
                  </div>
                )}
                <div className="field">
                  <label htmlFor="bot-entry-cancel">{t.entryCancelAfterLabel}</label>
                  <input
                    id="bot-entry-cancel"
                    type="number"
                    min={1}
                    max={10080}
                    step={1}
                    className="input"
                    value={entryCancelAfterMin}
                    onChange={(e) => {
                      setEntryCancelAfterMin(e.target.value);
                      clearFieldError('entry');
                    }}
                  />
                </div>
              </div>
            )}
            {fieldErrors.entry && (
              <div className="inline-error" role="alert">
                {fieldErrors.entry}
              </div>
            )}

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={breakEvenAfterFirstTp}
                onChange={(e) => {
                  setBreakEvenAfterFirstTp(e.target.checked);
                  clearFieldError('breakEvenAfterFirstTp');
                }}
              />
              <span>{t.breakEvenLabel}</span>
            </label>
            {fieldErrors.breakEvenAfterFirstTp && (
              <div className="inline-error" role="alert" style={{ marginBottom: 10 }}>
                {fieldErrors.breakEvenAfterFirstTp}
              </div>
            )}

            {market === 'FUTURES' && (
              <div style={{ marginBottom: 12 }}>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={trailingEnabled}
                    onChange={(e) => {
                      setTrailingEnabled(e.target.checked);
                      clearFieldError('trailingStop');
                    }}
                  />
                  <span>{t.trailingEnableLabel}</span>
                </label>
                {trailingEnabled && (
                  <div className="grid-2">
                    <div className="field">
                      <label htmlFor="bot-trail-activate">{t.trailingActivateLabel}</label>
                      <input
                        id="bot-trail-activate"
                        type="text"
                        inputMode="decimal"
                        className="input"
                        value={trailingActivatePct}
                        onChange={(e) => {
                          setTrailingActivatePct(e.target.value);
                          clearFieldError('trailingStop');
                        }}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="bot-trail-callback">{t.trailingCallbackLabel}</label>
                      <input
                        id="bot-trail-callback"
                        type="text"
                        inputMode="decimal"
                        className="input"
                        value={trailingCallbackPct}
                        onChange={(e) => {
                          setTrailingCallbackPct(e.target.value);
                          clearFieldError('trailingStop');
                        }}
                      />
                    </div>
                  </div>
                )}
                {fieldErrors.trailingStop && (
                  <div className="inline-error" role="alert">
                    {fieldErrors.trailingStop}
                  </div>
                )}
              </div>
            )}

            <div style={{ marginBottom: 12 }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={dcaEnabled}
                  onChange={(e) => {
                    setDcaEnabled(e.target.checked);
                    clearFieldError('addToPosition');
                  }}
                />
                <span>{t.dcaEnableLabel}</span>
              </label>
              {dcaEnabled && (
                <div className="grid-2">
                  <div className="field">
                    <label htmlFor="bot-dca-size">{t.dcaSizeLabel}</label>
                    <input
                      id="bot-dca-size"
                      type="text"
                      inputMode="decimal"
                      className="input"
                      value={dcaSizeUsdt}
                      onChange={(e) => {
                        setDcaSizeUsdt(e.target.value);
                        clearFieldError('addToPosition');
                      }}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="bot-dca-times">{t.dcaMaxTimesLabel}</label>
                    <input
                      id="bot-dca-times"
                      type="number"
                      min={1}
                      max={10}
                      step={1}
                      className="input"
                      value={dcaMaxTimes}
                      onChange={(e) => {
                        setDcaMaxTimes(e.target.value);
                        clearFieldError('addToPosition');
                      }}
                    />
                  </div>
                </div>
              )}
              {fieldErrors.addToPosition && (
                <div className="inline-error" role="alert">
                  {fieldErrors.addToPosition}
                </div>
              )}
            </div>

            <div className="grid-2">
              <div className="field">
                <label htmlFor="bot-max-open">{t.maxOpenPositionsLabel}</label>
                <input
                  id="bot-max-open"
                  type="number"
                  min={1}
                  max={50}
                  step={1}
                  className="input"
                  value={maxOpenPositions}
                  onChange={(e) => {
                    setMaxOpenPositions(e.target.value);
                    clearFieldError('maxOpenPositions');
                  }}
                />
                {fieldErrors.maxOpenPositions && (
                  <div className="inline-error" role="alert">
                    {fieldErrors.maxOpenPositions}
                  </div>
                )}
              </div>

              <div className="field">
                <label htmlFor="bot-close-after">{t.closeAfterLabel}</label>
                <input
                  id="bot-close-after"
                  type="number"
                  min={1}
                  max={43200}
                  step={1}
                  className="input"
                  placeholder={t.closeAfterPlaceholder}
                  value={closeAfterMin}
                  onChange={(e) => {
                    setCloseAfterMin(e.target.value);
                    clearFieldError('closeAfterMin');
                  }}
                />
                {fieldErrors.closeAfterMin && (
                  <div className="inline-error" role="alert">
                    {fieldErrors.closeAfterMin}
                  </div>
                )}
              </div>
            </div>

            {market === 'FUTURES' && (
              <div className="field">
                <div className="grid-2">
                  {(['maxLongPositions', 'maxShortPositions'] as const).map((key) => (
                    <div key={key}>
                      <label htmlFor={key}>{t[key]}</label>
                      <input
                        id={key}
                        type="number"
                        className="input"
                        min={0}
                        max={50}
                        value={limits[key]}
                        onChange={(e) => {
                          setLimits({ ...limits, [key]: e.target.value });
                          clearFieldError(key);
                        }}
                      />
                      {fieldErrors[key] && <div className="inline-error" role="alert">{fieldErrors[key]}</div>}
                    </div>
                  ))}
                </div>
                <div className="field-hint">{t.limitHint}</div>
              </div>
            )}

            <h3 className="card-title">{t.guardTitle}</h3>
            <p className="field-hint">{t.guardHint}</p>
            {(['closeLongs', 'closeShorts'] as const).map((key) => {
              if (key === 'closeShorts' && market === 'SPOT') return null;
              const rule = guards[key];
              function updateRule(change: Partial<typeof rule>) {
                setGuards({ ...guards, [key]: { ...rule, ...change } });
                clearFieldError('usdtdGuard');
              }
              return (
                <div key={key}>
                  <label className="checkbox-row">
                    <input type="checkbox" checked={rule.enabled} onChange={(e) => updateRule({ enabled: e.target.checked })} />
                    <span>{t[key]}</span>
                  </label>
                  {rule.enabled && (
                    <div className="grid-2 guard-fields">
                      {(['count', 'withinMin'] as const).map((field) => (
                        <div className="field" key={field}>
                          <label htmlFor={key + field}>{t[field]}</label>
                          <input
                            id={key + field}
                            type="number"
                            className="input"
                            min={1}
                            max={field === 'count' ? 20 : 1440}
                            value={rule[field]}
                            onChange={(e) => updateRule({ [field]: e.target.value })}
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {fieldErrors.usdtdGuard && <div className="inline-error" role="alert">{fieldErrors.usdtdGuard}</div>}
          </div>
        </details>
      )}

      <div className="btn-row" style={{ marginTop: 16 }}>
        <button
          type="submit"
          className="btn btn-primary"
          disabled={submitBusy || (market === 'FUTURES' && !futuresEnabled)}
        >
          {submitBusy ? text.common.saving : submitLabel ?? t.saveBotButton}
        </button>
        {onCancel && (
          <button type="button" className="btn" disabled={submitBusy} onClick={onCancel}>
            {text.common.cancel}
          </button>
        )}
        {submitError && (
          <span className="inline-error" role="alert">
            {submitError}
          </span>
        )}
      </div>
    </form>
  );
}
