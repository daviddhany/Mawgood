import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { clearSession, get, loadTokens, post, saveTokens, setUnauthorizedHandler } from './api';
import { loadDeviceIdentity } from './deviceBinding';
import { useI18n } from './i18n';

export type Me = {
  user: {
    id: string;
    fullName: string;
    email: string;
    role: 'employee' | 'admin' | 'super_admin';
    noticeAcknowledged: boolean;
    mfaEnabled: boolean;
    selfieExempt: boolean;
    locale: 'en' | 'ar';
  };
  gate: 'ok' | 'password_change' | 'mfa_pending' | 'mfa_enroll';
  reauthRequired: boolean;
  org: { name: string; timezone: string; selfieRetentionDays: number; allowSelfieExceptions: boolean };
};

type SessionValue = {
  loading: boolean;
  me: Me | null;
  signIn: (email: string, password: string) => Promise<void>;
  verifyMfa: (code: string) => Promise<void>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  reauth: (password: string, code?: string) => Promise<void>;
  refresh: () => Promise<void>;
  signOut: (everywhere?: boolean) => Promise<void>;
};

const Ctx = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [me, setMe] = useState<Me | null>(null);
  const { setTimeZone } = useI18n();

  const apply = useCallback(
    (m: Me | null) => {
      setMe(m);
      if (m) setTimeZone(m.org.timezone);
    },
    [setTimeZone],
  );

  const refresh = useCallback(async () => {
    apply(await get<Me>('/me'));
  }, [apply]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearSession();
      setMe(null);
    });
    (async () => {
      try {
        await loadDeviceIdentity();
        if (await loadTokens()) await refresh();
      } catch {
        await clearSession();
        setMe(null);
      } finally {
        setLoading(false);
      }
    })();
  }, [refresh]);

  const value = useMemo<SessionValue>(
    () => ({
      loading,
      me,
      refresh,
      async signIn(email, password) {
        await loadDeviceIdentity(); // so the server can note a sign-in from a phone that isn't the approved one
        const res = await post<Me & { sessionToken: string; deviceToken: string }>('/auth/login', { email, password });
        await saveTokens(res.sessionToken, res.deviceToken);
        const { sessionToken: _s, deviceToken: _d, ...rest } = res;
        apply(rest);
      },
      async verifyMfa(code) {
        apply(await post<Me>('/auth/mfa/verify', { code }));
      },
      async changePassword(currentPassword, newPassword) {
        apply(await post<Me>('/auth/password', { currentPassword, newPassword }));
      },
      async reauth(password, code) {
        await post('/auth/reauth', { password, code: code || undefined });
        setMe((m) => (m ? { ...m, reauthRequired: false } : m));
      },
      async signOut(everywhere = false) {
        await post(everywhere ? '/auth/logout-all' : '/auth/logout').catch(() => {});
        await clearSession();
        setMe(null);
      },
    }),
    [loading, me, refresh, apply],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession outside provider');
  return v;
}
