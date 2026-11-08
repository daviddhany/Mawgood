import { useState } from 'react';
import { View } from 'react-native';
import { Button, Card, ErrorNotice, Field, Notice, Txt } from '@/components/ui';
import { ensureDevice, requestReplacement, type DeviceStatus } from '@/lib/deviceBinding';
import { errorText, useI18n } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { useLoad } from '@/lib/useLoad';

/**
 * This phone's standing with the employee's account. Registers the very first phone
 * automatically; otherwise explains why this phone can't clock in and offers a replacement request.
 */
export function DeviceCard() {
  const { t } = useI18n();
  const { me } = useSession();
  const user = me?.user;
  const { data: s, error, loading, reload } = useLoad<DeviceStatus | null>(() => (user ? ensureDevice(user) : Promise.resolve(null)), [user?.id]);
  const [reason, setReason] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<unknown>(null);

  if (!user || user.role !== 'employee') return null;
  if (loading && !s) return <Notice tone="info">{t('devicekey.registering')}</Notice>;
  if (error && !s) return <ErrorNotice error={error} onRetry={reload} />;
  if (!s || s.binding === 'off') return null;
  if (!s.available) return s.binding === 'required' ? <Notice tone="warn">{t('devicekey.unavailable')}</Notice> : null;
  if (s.state === 'approved') return null;
  if (s.state === 'pending') return <Notice tone="info">{t('devicekey.pending')}</Notice>;
  if (s.state === 'revoked') return <Notice tone="bad">{t('devicekey.revoked')}</Notice>;

  const send = async () => {
    setSending(true);
    setSendError(null);
    try {
      await requestReplacement(user, reason.trim());
      setReason('');
      await reload();
    } catch (e) {
      setSendError(e);
    } finally {
      setSending(false);
    }
  };

  const message = s.state === 'rejected' ? t('devicekey.rejected') : s.state === 'no_active_device' ? t('devicekey.noActive') : t('devicekey.otherDevice');
  return (
    <Card style={{ gap: 12 }}>
      <Txt bold>{t('devicekey.title')}</Txt>
      <Notice tone={s.state === 'rejected' ? 'bad' : 'warn'}>{message}</Notice>
      {s.state === 'rejected' && s.rejectionReason ? <Txt small muted>{t('devicekey.rejectedReason', { reason: s.rejectionReason })}</Txt> : null}
      {s.pendingRequest && !s.pendingRequest.forThisDevice ? <Txt small muted>{t('error.device_replacement_pending')}</Txt> : null}
      <Field label={t('devicekey.reasonLabel')} value={reason} onChangeText={setReason} multiline maxLength={500} />
      {sendError ? <Txt small color="#b42318">{errorText(t, sendError)}</Txt> : null}
      <View style={{ gap: 8 }}>
        <Button title={t('devicekey.requestReplacement')} onPress={send} loading={sending} disabled={reason.trim().length < 5 || sending} />
        <Button title={t('devicekey.tryAgain')} kind="ghost" onPress={reload} />
      </View>
    </Card>
  );
}
