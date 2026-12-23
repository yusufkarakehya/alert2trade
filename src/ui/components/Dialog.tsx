import { useEffect, useRef, type ReactNode } from 'react';
import { text } from '../text.js';

interface DialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  closeDisabled?: boolean;
  children: ReactNode;
}

/** Accessible native <dialog> wrapper with fallback for test environments without showModal. */
export function Dialog({ open, title, onClose, closeDisabled = false, children }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open) {
      if (typeof el.showModal === 'function') {
        if (!el.open) {
          el.showModal();
        }
      } else {
        el.setAttribute('open', '');
      }
    } else {
      if (typeof el.close === 'function') {
        if (el.open) {
          el.close();
        }
      } else {
        el.removeAttribute('open');
      }
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={ref}
      className="modal"
      aria-modal="true"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        if (!closeDisabled) onClose();
      }}
    >
      <div className="modal-header">
        <h2 className="modal-title">{title}</h2>
        <button type="button" className="btn btn-sm" aria-label={text.common.close} title={text.common.close} disabled={closeDisabled} onClick={onClose}>
          ✕
        </button>
      </div>
      <div>{children}</div>
    </dialog>
  );
}
