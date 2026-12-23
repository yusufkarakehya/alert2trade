import type { AppState, Bridge } from '../../shared/api.js';
import { KeepOnGuide, KeepOnToggles } from '../components/KeepOn.js';
import { text } from '../text.js';

export function HelpScreen({ bridge, state }: { bridge: Bridge; state: AppState }) {
  const t = text.help;
  return (
    <section>
      <div className="page-header">
        <h1 className="page-title">{t.title}</h1>
      </div>

      <div className="card">
        <h2 className="card-title">{text.keepOn.title}</h2>
        <ul className="plain-list">
          {text.keepOn.facts.map((fact) => (
            <li key={fact}>{fact}</li>
          ))}
        </ul>
        <KeepOnToggles bridge={bridge} state={state} />
        <div style={{ marginTop: 16 }}>
          <KeepOnGuide bridge={bridge} state={state} />
        </div>
      </div>

      <div className="card">
        <h2 className="card-title">{t.telegramTitle}</h2>
        <dl className="kv-list">
          {t.telegramCommands.map((c) => (
            <div key={c.command} style={{ display: 'contents' }}>
              <dt>
                <code>{c.command}</code>
              </dt>
              <dd>{c.meaning}</dd>
            </div>
          ))}
        </dl>
        <p className="field-hint">{t.telegramNote}</p>
      </div>

      {t.sections.map((section) => (
        <div className="card" key={section.title}>
          <h2 className="card-title">{section.title}</h2>
          <ul className="plain-list" style={{ marginBottom: 0 }}>
            {section.points.map((point) => (
              <li key={point}>{point}</li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
