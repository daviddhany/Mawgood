// Pastel, light-only palette shared with the web app. Text colours keep at least 4.5:1 contrast.
const palette = {
  bg: '#fbf8f4',
  surface: '#ffffff',
  surface2: '#f4f0fa',
  text: '#2e2a3b',
  muted: '#6e687d',
  border: '#ebe5f1',
  primary: '#6253c9',
  primaryInk: '#ffffff',
  primarySoft: '#ece9fc',
  ok: '#217657',
  okSoft: '#dcf4e8',
  warn: '#9a5512',
  warnSoft: '#fdebd6',
  bad: '#b03b58',
  badSoft: '#fce3ea',
  info: '#2c69b0',
  infoSoft: '#e0edfb',
  lavender: '#e9e4fb',
  mint: '#d7f3e6',
  peach: '#ffe4d4',
  butter: '#fff3c9',
  rose: '#fde2ea',
};

export type Colors = typeof palette;

export function useColors(): Colors {
  return palette;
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

export const shadow = {
  shadowColor: '#6253c9',
  shadowOpacity: 0.08,
  shadowRadius: 16,
  shadowOffset: { width: 0, height: 6 },
  elevation: 2,
} as const;
