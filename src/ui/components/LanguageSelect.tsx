import { useState } from 'react';
import type { Bridge } from '../../shared/api.js';
import { LANGUAGES, type Language } from '../../shared/languages.js';
import { callBridge } from '../bridge.js';
import { language, text } from '../text.js';

export function LanguageSelect({ bridge, id }: { bridge: Bridge; id: string }) {
  const [error, setError] = useState<string | null>(null);

  async function choose(next: Language) {
    setError(null);
    const res = await callBridge(bridge, 'setLanguage', { language: next });
    if (!res.ok) setError(res.error);
  }

  return (
    <div>
      <label htmlFor={id} className="sr-only">
        {text.settings.languageSection}
      </label>
      <select id={id} className="select" value={language} onChange={(e) => void choose(e.target.value as Language)}>
        {LANGUAGES.map((l) => (
          <option key={l.code} value={l.code} lang={l.code}>
            {l.name}
          </option>
        ))}
      </select>
      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
