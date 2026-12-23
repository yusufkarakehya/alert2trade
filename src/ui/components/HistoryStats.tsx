import { formatPct, formatSignedUsdt } from '../format.js';
import type { BotPeriodBucket, BotStatsRow, TradeSummary } from '../stats.js';
import { text } from '../text.js';

interface HistoryStatsProps {
  summary: TradeSummary;
  botRows: BotStatsRow[];
}

function pnlClass(value: number): string {
  if (value > 0) return 'pnl-positive';
  if (value < 0) return 'pnl-negative';
  return '';
}

function BotBucketCell({ bucket }: { bucket: BotPeriodBucket }) {
  if (bucket.trades === 0) {
    return <span className="text-muted">—</span>;
  }
  return (
    <>
      <span className={pnlClass(bucket.net)}>{formatSignedUsdt(bucket.net)}</span>{' '}
      <span className="history-bot-count">({bucket.trades})</span>
    </>
  );
}

export function HistoryStats({ summary, botRows }: HistoryStatsProps) {
  const t = text.history;

  const netText = summary.trades > 0 ? formatSignedUsdt(summary.net) : '—';
  const netClass = summary.trades > 0 ? pnlClass(summary.net) : 'text-muted';
  const winRateText = summary.winRate !== null ? `${formatPct(summary.winRate)}%` : '—';
  const pfText =
    summary.profitFactor !== null ? summary.profitFactor.toFixed(2) : summary.wins > 0 ? '∞' : '—';

  return (
    <>
      <div className="history-stats-grid">
        <div className="history-stat-tile">
          <div className="history-stat-label">{t.stats.net}</div>
          <div className={`history-stat-value ${netClass}`}>{netText}</div>
        </div>
        <div className="history-stat-tile">
          <div className="history-stat-label">{t.stats.winRate}</div>
          <div className="history-stat-value">{winRateText}</div>
        </div>
        <div className="history-stat-tile">
          <div className="history-stat-label">{t.stats.profitFactor}</div>
          <div className="history-stat-value">{pfText}</div>
        </div>
        <div className="history-stat-tile">
          <div className="history-stat-label">{t.stats.trades}</div>
          <div className="history-stat-value">{summary.trades}</div>
        </div>
        <div className="history-stat-tile">
          <div className="history-stat-label">{t.stats.tpSl}</div>
          <div className="history-stat-value">
            {summary.takeProfits} / {summary.stops}
          </div>
        </div>
      </div>

      {botRows.length > 0 && (
        <div className="card history-by-bot">
          <h2 className="card-title">{t.stats.byBotTitle}</h2>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t.stats.botColumn}</th>
                  <th>{t.periods['24h']}</th>
                  <th>{t.periods['7d']}</th>
                  <th>{t.periods['30d']}</th>
                  <th>{t.periods.all}</th>
                </tr>
              </thead>
              <tbody>
                {botRows.map((row) => (
                  <tr key={row.botName}>
                    <td>
                      <strong>{row.botName}</strong>
                    </td>
                    <td>
                      <BotBucketCell bucket={row['24h']} />
                    </td>
                    <td>
                      <BotBucketCell bucket={row['7d']} />
                    </td>
                    <td>
                      <BotBucketCell bucket={row['30d']} />
                    </td>
                    <td>
                      <BotBucketCell bucket={row.all} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}
