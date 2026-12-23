/** Languages of the app. English is the source: anything without a translation is shown in English. */
export const LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Español' },
  { code: 'pt', name: 'Português' },
  { code: 'ru', name: 'Русский' },
  { code: 'tr', name: 'Türkçe' },
] as const;

export type Language = (typeof LANGUAGES)[number]['code'];
