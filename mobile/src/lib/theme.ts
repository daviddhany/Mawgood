import { useColorScheme } from 'react-native';

// Same palette as the web app, so both feel like one product.
const light = {
  bg: '#f5f6f4',
  surface: '#ffffff',
  surface2: '#eef1ee',
  text: '#1b2421',
  muted: '#5d6a65',
  border: '#d9dfdb',
  primary: '#0f6b5c',
  primaryInk: '#ffffff',
  primarySoft: '#dcefe9',
  ok: '#1d7a46',
  okSoft: '#e1f3e8',
  warn: '#9a5b00',
  warnSoft: '#fbefd9',
  bad: '#b3261e',
  badSoft: '#fbe3e1',
  info: '#1f5fa8',
  infoSoft: '#e1ecf8',
};

const dark: typeof light = {
  bg: '#111614',
  surface: '#1a211e',
  surface2: '#222b27',
  text: '#e8eeeb',
  muted: '#9fb0a9',
  border: '#2f3a35',
  primary: '#3fb39c',
  primaryInk: '#06231d',
  primarySoft: '#17352e',
  ok: '#5ccf8c',
  okSoft: '#173326',
  warn: '#f0b552',
  warnSoft: '#3a2c12',
  bad: '#ff8a80',
  badSoft: '#3d1d1b',
  info: '#8ab8f0',
  infoSoft: '#1a2a3d',
};

export type Colors = typeof light;

export function useColors(): Colors {
  return useColorScheme() === 'dark' ? dark : light;
}

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'neutral';

export function toneColors(c: Colors, tone: Tone): { fg: string; bg: string } {
  switch (tone) {
    case 'ok':
      return { fg: c.ok, bg: c.okSoft };
    case 'warn':
      return { fg: c.warn, bg: c.warnSoft };
    case 'bad':
      return { fg: c.bad, bg: c.badSoft };
    case 'info':
      return { fg: c.info, bg: c.infoSoft };
    default:
      return { fg: c.muted, bg: c.surface2 };
  }
}

export const STATUS_TONE: Record<string, Tone> = {
  captured: 'ok',
  approved: 'ok',
  pending_review: 'warn',
  exception: 'warn',
  rejected: 'bad',
  present: 'ok',
  late: 'warn',
  absent: 'bad',
  incomplete: 'bad',
  in_progress: 'info',
  not_arrived: 'warn',
  open: 'info',
  closed: 'ok',
  missed_clock_out: 'bad',
  trusted: 'ok',
  pending: 'warn',
  revoked: 'bad',
};
