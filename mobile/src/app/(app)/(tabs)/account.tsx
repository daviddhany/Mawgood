import { useState } from 'react';
import { Button, Card, ErrorNotice, Field, H1, H2, Loading, Notice, Row, Screen, StatusBadge, Txt, Badge } from '@/components/ui';
import { BASE_URL, get, post } from '@/lib/api';
import { errorText, useI18n } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { useLoad } from '@/lib/useLoad';

type Device = { id: string; label: string; status: string; last_seen_at: number; current: boolean };

export default function Account() {
  const { t, locale, setLocale, fmtDateTime } = useI18n();
  const { me, signOut } = useSession();
  const { data, error, loading, reload } = useLoad(() => get<{ devices: Device[] }>('/me/devices'));
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [pwMsg, setPwMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const changePw = async () => {
    setPwMsg(null);
    if (next !== again) return setPwMsg({ ok: false, text: t('password.mismatch') });
    setBusy(true);
    try {
      await post('/auth/password', { currentPassword: cur, newPassword: next });
      setCur('');
      setNext('');
      setAgain('');
      setPwMsg({ ok: true, text: t('password.changed') });
    } catch (e) {
      setPwMsg({ ok: false, text: errorText(t, e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <H1>{t('account.title')}</H1>
      <Card>
        <Txt bold>{me?.user.fullName}</Txt>
        <Txt muted small>
          {me?.user.email} · {t(`role.${me?.user.role}`)}
        </Txt>
        <Button kind="secondary" title={locale === 'ar' ? 'English' : 'العربية'} onPress={() => setLocale(locale === 'ar' ? 'en' : 'ar')} />
      </Card>
      <Card>
        <H2>{t('password.title')}</H2>
        <Field label={t('password.current')} value={cur} onChangeText={setCur} secureTextEntry textContentType="password" />
        <Field label={t('password.new')} value={next} onChangeText={setNext} secureTextEntry textContentType="newPassword" hint={t('password.rules')} />
        <Field label={t('password.repeat')} value={again} onChangeText={setAgain} secureTextEntry textContentType="newPassword" />
        {pwMsg ? <Notice tone={pwMsg.ok ? 'ok' : 'bad'}>{pwMsg.text}</Notice> : null}
        <Button title={t('password.save')} onPress={changePw} loading={busy} />
      </Card>
      <Card>
        <H2>{t('account.devices')}</H2>
        <Txt small muted>
          {t('account.devicesExplain')}
        </Txt>
        {error ? <ErrorNotice error={error} onRetry={reload} /> : null}
        {loading && !data ? <Loading /> : null}
        {data?.devices.map((d) => (
          <Row key={d.id}>
            <Txt>{d.label}</Txt>
            <StatusBadge status={d.status} />
            {d.current ? <Badge label={t('account.thisDevice')} tone="info" /> : null}
            <Txt small muted>
              {t('account.lastSeen', { time: fmtDateTime(d.last_seen_at) })}
            </Txt>
          </Row>
        ))}
      </Card>
      <Card>
        <H2>{t('account.sessions')}</H2>
        <Button kind="secondary" title={t('nav.signOut')} onPress={() => signOut()} />
        <Button kind="ghost" title={t('account.signOutEverywhere')} onPress={() => signOut(true)} />
      </Card>
      <Txt small muted center>
        {t('mobile.server', { url: BASE_URL })}
      </Txt>
    </Screen>
  );
}
