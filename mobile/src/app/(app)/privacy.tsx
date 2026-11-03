import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Button, Card, ErrorNotice, H1, H2, Screen, Txt } from '@/components/ui';
import { post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useSession } from '@/lib/session';

export default function Privacy() {
  const { t } = useI18n();
  const { me, refresh } = useSession();
  const { next } = useLocalSearchParams<{ next?: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const org = me?.org;

  const acknowledge = async () => {
    setBusy(true);
    setError(null);
    try {
      await post('/me/notice-ack');
      await refresh();
      if (next === 'scan') router.replace('/scan');
      else router.back();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const section = (title: string, body: string) => (
    <>
      <H2>{title}</H2>
      <Txt>{body}</Txt>
    </>
  );

  return (
    <Screen edges={['top', 'bottom']}>
      <H1>{t('privacy.title')}</H1>
      <Card>
        <Txt>{t('privacy.why')}</Txt>
        <H2>{t('privacy.whatTitle')}</H2>
        <Txt>• {t('privacy.what1')}</Txt>
        <Txt>• {t('privacy.what2')}</Txt>
        <Txt>• {t('privacy.what3')}</Txt>
        {section(t('privacy.whoTitle'), t('privacy.who'))}
        {section(t('privacy.howLongTitle'), t('privacy.howLong', { days: org?.selfieRetentionDays ?? 30 }))}
        {section(t('privacy.notTitle'), t('privacy.not'))}
        {section(t('privacy.limitsTitle'), t('privacy.limits'))}
        {section(t('privacy.helpTitle'), org?.allowSelfieExceptions ? t('privacy.helpWithException') : t('privacy.help'))}
      </Card>
      {error ? <ErrorNotice error={error} /> : null}
      {me?.user.noticeAcknowledged ? (
        <>
          <Txt muted center>
            {t('privacy.alreadyAcked')}
          </Txt>
          <Button kind="secondary" title={t('common.close')} onPress={() => router.back()} />
        </>
      ) : (
        <>
          <Button title={t('privacy.acknowledge')} onPress={acknowledge} loading={busy} />
          <Button kind="ghost" title={t('common.cancel')} onPress={() => router.back()} />
        </>
      )}
    </Screen>
  );
}
