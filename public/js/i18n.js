// Minimal i18n: every UI string is looked up by key; Arabic switches the document to RTL.
import { ar } from './locales/ar.js';
import { en } from './locales/en.js';

const dictionaries = { en, ar };
let locale = 'en';

export function initLocale(preferred) {
  let stored = null;
  try {
    stored = localStorage.getItem('hadir.locale');
  } catch {
    /* storage may be unavailable */
  }
  const browser = (navigator.language || 'en').startsWith('ar') ? 'ar' : 'en';
  setLocale(preferred || stored || browser, false);
}

export function setLocale(next, persist = true) {
  locale = dictionaries[next] ? next : 'en';
  document.documentElement.lang = locale;
  document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
  if (persist) {
    try {
      localStorage.setItem('hadir.locale', locale);
    } catch {
      /* ignore */
    }
  }
}

export function currentLocale() {
  return locale;
}

export function t(key, params) {
  let s = dictionaries[locale][key] ?? dictionaries.en[key];
  if (s === undefined) return key;
  if (params) s = s.replace(/\{(\w+)\}/g, (m, k) => (params[k] !== undefined && params[k] !== null ? String(params[k]) : m));
  return s;
}

export const LOCALES = Object.keys(dictionaries);
