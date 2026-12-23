/** Texts of the chosen language. Components read `text` while rendering, so a language change shows on the next render. */
import { config } from 'zod';
import { en as zodEn, es as zodEs, pt as zodPt, ru as zodRu, tr as zodTr } from 'zod/locales';
import type { Language } from '../shared/languages.js';
import { en } from './lang/en.js';
import { es } from './lang/es.js';
import { pt } from './lang/pt.js';
import { ru } from './lang/ru.js';
import { tr } from './lang/tr.js';

type Widen<T> = T extends string
  ? string
  : T extends (...args: infer A) => infer R
    ? (...args: A) => Widen<R>
    : { readonly [K in keyof T]: Widen<T[K]> };
/** Every language has the same keys and the same number of steps as English. */
export type Text = Widen<typeof en>;

export const TEXTS: Record<Language, Text> = { en, es, pt, ru, tr };
const FORM_ERRORS = { en: zodEn, es: zodEs, pt: zodPt, ru: zodRu, tr: zodTr };

export let text: Text = en;
export let language: Language = 'en';

export function setLanguage(next: Language): void {
  if (next === language) return;
  if (typeof document !== 'undefined') document.documentElement.lang = next;
  language = next;
  text = TEXTS[next];
  config(FORM_ERRORS[next]());
}
