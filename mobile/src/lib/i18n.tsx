import * as SecureStore from 'expo-secure-store';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { I18nManager, type TextStyle, type ViewStyle } from 'react-native';
import { ar } from '../../../public/js/locales/ar.js';
import { en } from '../../../public/js/locales/en.js';
import { mobileAr, mobileEn } from './mobileStrings';

type Locale = 'en' | 'ar';
const DICTS: Record<Locale, Record<string, string>> = {
  en: { ...(en as Record<string, string>), ...mobileEn },
  ar: { ...(ar as Record<string, string>), ...mobileAr },
};

function deviceLocale(): Locale {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale.startsWith('ar') ? 'ar' : 'en';
  } catch {
    return 'en';
  }
}

export type I18n = {
  locale: Locale;
  rtl: boolean;
  t: (key: string, params?: Record<string, unknown>) => string;
  setLocale: (l: Locale) => void;
  /** flexDirection for a horizontal row that follows reading direction. */
  row: ViewStyle['flexDirection'];
  /** Text alignment at the start of the line in the current language. */
  start: TextStyle['textAlign'];
  timeZone: string;
  setTimeZone: (tz: string) => void;
  fmtTime: (ms: number | null | undefined) => string;
  fmtDateTime: (ms: number | null | undefined) => string;
  fmtDate: (date: string | null | undefined) => string;
  fmtMinutes: (min: number) => string;
};

const Ctx = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(deviceLocale());
  const [timeZone, setTimeZone] = useState('UTC');

  useEffect(() => {
    SecureStore.getItemAsync('hadir.locale').then((v) => {
      if (v === 'en' || v === 'ar') setLocaleState(v);
    });
  }, []);

  const setLocale = useCallback((l: Locale) => {
    setLocaleState(l);
    SecureStore.setItemAsync('hadir.locale', l).catch(() => {});
  }, []);

  const value = useMemo<I18n>(() => {
    const rtl = locale === 'ar';
    // We lay out RTL ourselves so switching language needs no app reload. If the OS has already
    // flipped the layout (device in an RTL language), undo that for English and keep it for Arabic.
    const sysRtl = I18nManager.isRTL;
    const flip = rtl !== sysRtl;
    const swap = sysRtl && I18nManager.doLeftAndRightSwapInRTL;
    const startAlign = rtl ? 'right' : 'left';
    const intl = rtl ? 'ar-EG' : 'en-GB';
    const t = (key: string, params?: Record<string, unknown>) => {
      let s = DICTS[locale][key] ?? DICTS.en[key];
      if (s === undefined) return key;
      if (params) s = s.replace(/\{(\w+)\}/g, (m, k) => (params[k] !== undefined && params[k] !== null ? String(params[k]) : m));
      return s;
    };
    const fmt = (opts: Intl.DateTimeFormatOptions, ms: number) => {
      try {
        return new Intl.DateTimeFormat(intl, { timeZone, ...opts }).format(new Date(ms));
      } catch {
        return new Date(ms).toLocaleString();
      }
    };
    return {
      locale,
      rtl,
      t,
      setLocale,
      row: flip ? 'row-reverse' : 'row',
      start: swap ? (startAlign === 'left' ? 'right' : 'left') : startAlign,
      timeZone,
      setTimeZone,
      fmtTime: (ms) => (ms === null || ms === undefined ? '—' : fmt({ hour: '2-digit', minute: '2-digit' }, ms)),
      fmtDateTime: (ms) => (ms === null || ms === undefined ? '—' : fmt({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }, ms)),
      fmtDate: (date) => {
        if (!date) return '—';
        const [y, m, d] = date.split('-').map(Number);
        try {
          return new Intl.DateTimeFormat(intl, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(Date.UTC(y, m - 1, d)));
        } catch {
          return date;
        }
      },
      fmtMinutes: (min) => {
        const v = Math.max(0, Math.round(min || 0));
        return t('fmt.hoursMinutes', { h: Math.floor(v / 60), m: v % 60 });
      },
    };
  }, [locale, timeZone, setLocale]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const v = useContext(Ctx);
  if (!v) throw new Error('useI18n outside provider');
  return v;
}

/** Maps an ApiError (or anything) to a translated, user-facing message. */
export function errorText(t: I18n['t'], err: any): string {
  if (err && typeof err.code === 'string') {
    const key = `error.${err.code}`;
    const msg = t(key, err.extra);
    if (msg !== key) return msg;
    if (err.message && err.message !== err.code) return err.message;
  }
  return t('error.generic');
}
