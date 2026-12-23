import { useEffect, useRef, useState } from 'react';
import type { AccountOrder, Bridge } from '../../shared/api.js';
import { callBridge } from '../bridge.js';
import { formatDateTime, formatPrice, formatQty } from '../format.js';
import { text } from '../text.js';

interface AccountOrdersProps {
  bridge: Bridge;
}

export function AccountOrders({ bridge }: AccountOrdersProps) {
  const [open, setOpen] = useState(false);
  const [orders, setOrders] = useState<AccountOrder[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function loadOrders() {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const res = await callBridge(bridge, 'getOpenOrders');
      if (!mountedRef.current) return;
      if (res.ok) {
        setOrders(res.data);
      } else {
        setError(res.error);
      }
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setLoading(false);
    }
  }

  function handleToggle() {
    if (open) {
      setOpen(false);
    } else {
      setOpen(true);
      void loadOrders();
    }
  }

  const t = text.dashboard;
  const ta = t.accountOrders;
  const typeLabels = ta.types as Record<string, string>;

  return (
    <div className="card">
      <div className="account-orders-header">
        <h2 className="card-title" style={{ marginBottom: 0 }}>
          {ta.title}
        </h2>
        <div className="btn-row" style={{ gap: 8 }}>
          {open && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={loading}
              onClick={() => void loadOrders()}
            >
              {loading ? text.common.loading : text.common.refresh}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            aria-expanded={open}
            onClick={handleToggle}
          >
            {open ? ta.hideButton : ta.showButton}
          </button>
        </div>
      </div>

      {open && (
        <div className="account-orders-body">
          {error && (
            <div className="notice notice-error" role="alert">
              <span>{error}</span>{' '}
              <button
                type="button"
                className="btn btn-sm"
                disabled={loading}
                onClick={() => void loadOrders()}
              >
                {text.common.retry}
              </button>
            </div>
          )}

          {loading && orders === null ? (
            <p className="text-muted" style={{ marginBottom: 0 }}>
              {text.common.loading}
            </p>
          ) : orders !== null && orders.length === 0 ? (
            <p className="text-muted" style={{ marginBottom: 0 }}>
              {ta.empty}
            </p>
          ) : orders !== null && orders.length > 0 ? (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>{ta.columns.time}</th>
                    <th>{ta.columns.market}</th>
                    <th>{ta.columns.symbol}</th>
                    <th>{ta.columns.side}</th>
                    <th>{ta.columns.type}</th>
                    <th>{ta.columns.price}</th>
                    <th>{ta.columns.trigger}</th>
                    <th>{ta.columns.quantity}</th>
                  </tr>
                </thead>
                <tbody>
                  {orders.map((order) => (
                    <tr key={`${order.market}-${order.symbol}-${order.id}`}>
                      <td style={{ whiteSpace: 'nowrap' }}>{formatDateTime(order.at)}</td>
                      <td>{order.market === 'SPOT' ? t.spotLabel : t.futuresLabel}</td>
                      <td>
                        <span className="account-orders-symbol">
                          <strong>{order.symbol}</strong>
                          {order.own && <span className="badge badge-own">{ta.ownBadge}</span>}
                        </span>
                      </td>
                      <td>
                        <span className={order.side === 'BUY' ? 'pnl-positive' : 'pnl-negative'}>
                          {order.side === 'BUY' ? ta.sideBuy : ta.sideSell}
                        </span>
                      </td>
                      <td>{typeLabels[order.type] ?? order.type}</td>
                      <td>{order.price !== null ? formatPrice(order.price) : '—'}</td>
                      <td>{order.triggerPrice !== null ? formatPrice(order.triggerPrice) : '—'}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {formatQty(order.filled)} / {formatQty(order.quantity)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
