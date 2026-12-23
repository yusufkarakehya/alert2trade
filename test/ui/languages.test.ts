import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../../src/shared/messages/en.js';
import { localize, TRANSLATIONS } from '../../src/shared/messages/index.js';
import { TEXTS } from '../../src/ui/text.js';

const LANGS = ['es', 'pt', 'ru', 'tr'] as const;

/** Flatten text into a list, calling functions with sample values. */
function flat(value: unknown, at = ''): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (v: unknown, p: string): void => {
    if (typeof v === 'string') out.set(p, v);
    else if (typeof v === 'function') walk(v(/closeDialogBody/.test(p) ? 'X1' : 7, 'X2', 'X3'), p);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${p}.${k}`);
  };
  // Pairing steps expect a bot name (string).
  const copy = structuredCloneWithout(value);
  walk(copy, at);
  return out;
}
function structuredCloneWithout(value: any): unknown {
  const signals = { ...value.setup.signals, pairingSteps: value.setup.signals.pairingSteps('@my_bot') };
  return { ...value, setup: { ...value.setup, signals } };
}

/** Only short labels that naturally stay the same may remain in English. */
const words = (s: string) => s.split(/\s+/).filter((w) => /[a-z]{3}/i.test(w)).length;

describe.each(LANGS)('language: %s', (code) => {
  const en = flat(TEXTS.en);
  const other = flat(TEXTS[code]);

  it('all UI text is present and translated', () => {
    expect([...other.keys()]).toEqual([...en.keys()]);
    const same = [...en].filter(([k, v]) => other.get(k) === v && words(v) >= 4 && !/keyTypeKeypair/.test(k));
    expect(same).toEqual([]);
    for (const [k, v] of other) if (k !== '.setup.risk.originalNote') expect(v.trim(), k).not.toBe('');
    expect(TEXTS[code].setup.risk.originalNote).not.toBe('');
  });

  it('preserves commands, numbers and proper names', () => {
    const keep = /BUY ETH(?: My bot)?|SELL ETH|CLOSE ETH|\/newbot|ETHUSDT|USDT|Alert2Trade|TradingView|BotFather|ngrok|Apache-2\.0|\d+/g;
    for (const [k, v] of en) {
      const missing = [...new Set(v.match(keep) ?? [])].filter((w) => !other.get(k)!.includes(w));
      // Numbers in phrases like "1 open position" may also be spelled out.
      expect(missing.filter((m) => m !== '1'), `${k}: ${other.get(k)}`).toEqual([]);
    }
  });

  it('quoted buttons in this app use their actual names', () => {
    const t = TEXTS[code];
    const m = TRANSLATIONS[code];
    const s = t.setup.signals;
    expect(s.ngrokSteps[0]).toContain(s.openNgrokButton);
    expect(s.ngrokSteps[3]).toContain(t.common.connect);
    expect(s.tradingViewNext).toContain(s.testConnection);
    expect(s.telegramSteps[0]).toContain(s.openBotFatherButton);
    expect(s.telegramSteps[4]).toContain(t.common.connect);
    expect(s.pairingSteps('x')[2]).toContain(m['Connected to Alert2Trade. Send a signal like: BUY ETH'].split('.')[0]);
    expect(t.keepOn.facts[3]).toContain(m.Quit);
    const [alerts, positions, keys, updates] = t.help.sections;
    expect(alerts.points[1]).toContain(t.bots.alertMessagesButton);
    expect(alerts.points[2]).toContain(s.testConnection);
    expect(alerts.points[2]).toContain(t.history.signalsTab);
    expect(positions.points[1]).toContain(t.dashboard.protection.missing);
    expect(positions.points[3]).toContain(t.header.stopNewTrades);
    expect(keys.points[2]).toContain(t.bots.alertsDialog.newSecretButton);
    expect(updates.points[0]).toContain(t.settings.updateButton);
  });

  it('preserves placeholders and commands in messages', () => {
    for (const message of MESSAGES) {
      const translated = TRANSLATIONS[code][message];
      const marks = (s: string) => (s.match(/\{\d\}/g) ?? []).sort();
      expect(marks(translated), message).toEqual(marks(message));
      if (/[a-z]{3} [a-z]/i.test(message.replace(/\{\d\}|\[\w+\]/g, ''))) expect(translated, message).not.toBe(message);
      if (/\.\{0\}$/.test(message)) expect(translated).toMatch(/\.\{0\}$/);
    }
  });
});

it('messages keep variable text in place, translate embedded reasons and display unknown text unchanged', () => {
  const tr = TRANSLATIONS.tr;
  expect(localize('en', 'New trades are paused.')).toBe('New trades are paused.');
  expect(localize('tr', 'Not done: New trades are paused.')).toBe(tr['Not done: {0}'].replace('{0}', tr['New trades are paused.']));
  expect(localize('tr', 'Something Binance said')).toBe('Something Binance said');
  expect(localize('tr', 'ngrok refused the connection. Details: x $& y')).toBe(
    tr['ngrok refused the connection.{0}'].replace('{0}', () => ` ${tr['Details: {0}'].replace('{0}', () => 'x $& y')}`),
  );
  const loss = localize('ru', "Trade rejected: Daily loss limit reached (Today's loss: 12.50 USDT, Limit: 10 USDT). New positions can be opened tomorrow.");
  expect(loss).toContain('12.50');
  expect(loss).toMatch(/[а-я]/);
});

it('the translation list includes every user message in the code', () => {
  const files = ['service.ts', 'telegram.ts', 'tunnel.ts', 'signalServer.ts'].map((f) => path.join('src/main', f));
  files.push('src/core/trading/manage.ts', 'src/core/trading/spotExits.ts', 'src/core/trading/futuresPosition.ts');
  for (const f of readdirSync('src/core/signals')) files.push(path.join('src/core/signals', f));
  const missing: string[] = [];
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node): void => {
      if ((ts.isNewExpression(n) || ts.isCallExpression(n)) && /^(AppError|fail)$/.test(n.expression.getText()))
        for (const a of n.arguments ?? []) {
          const message = ts.isStringLiteralLike(a)
            ? a.text
            : ts.isTemplateExpression(a)
              ? a.head.text + a.templateSpans.map((s, i) => `{${i}}${s.literal.text}`).join('')
              : '';
          if (/[a-z] [a-z]/i.test(message) && !(MESSAGES as readonly string[]).includes(message)) missing.push(`${file}: ${message}`);
        }
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  expect(missing).toEqual([]);
});
