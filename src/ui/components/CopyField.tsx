import { useState } from 'react';
import { text } from '../text.js';

interface CopyFieldProps {
  id: string;
  label: string;
  value: string;
  multiline?: boolean;
}

export function CopyField({ id, label, value, multiline = false }: CopyFieldProps) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  async function handleCopy() {
    setCopyError(null);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyError(text.common.copyFailed);
    }
  }

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="copy-row">
        {multiline ? (
          <textarea id={id} className="textarea input-mono" rows={3} value={value} readOnly />
        ) : (
          <input id={id} type="text" className="input input-mono" value={value} readOnly />
        )}
        <button type="button" className="btn" onClick={handleCopy}>
          {copied ? text.common.copied : text.common.copy}
        </button>
      </div>
      {copyError && (
        <div className="inline-error" role="alert">
          {copyError}
        </div>
      )}
    </div>
  );
}
