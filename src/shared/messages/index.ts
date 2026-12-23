/**
 * Messages of the main process are written in English in the code and translated on the way to the user.
 * `{0}` marks a changing part; a part that is a message itself (the reason of an error) is translated too.
 */
import type { Language } from '../languages.js';
import { MESSAGES, type Message } from './en.js';
import { es } from './es.js';
import { pt } from './pt.js';
import { ru } from './ru.js';
import { tr } from './tr.js';

export type Translation = Record<Message, string>;
export const TRANSLATIONS: Record<Exclude<Language, 'en'>, Translation> = { es, pt, ru, tr };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The most specific message first: "Not done: {0}" must not win over a longer one. */
const patterns = MESSAGES.filter((m) => m.includes('{0}'))
  .sort((a, b) => b.replace(/\{\d\}/g, '').length - a.replace(/\{\d\}/g, '').length)
  .map((message) => ({ message, regex: new RegExp(`^${message.split(/\{\d\}/).map(escape).join('([\\s\\S]*?)')}$`) }));
const known = new Set<string>(MESSAGES);

export function localize(language: Language, message: string): string {
  if (language === 'en') return message;
  const to = TRANSLATIONS[language];
  if (known.has(message)) return to[message as Message];
  for (const p of patterns) {
    const parts = p.regex.exec(message)?.slice(1);
    if (parts) return to[p.message].replace(/\{(\d)\}/g, (_all, i) => parts[Number(i)].replace(/\S[\s\S]*/, (part) => localize(language, part)));
  }
  return message;
}
