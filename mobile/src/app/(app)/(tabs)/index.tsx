import { router } from 'expo-router';
import { RefreshControl, ScrollView, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Badge, Button, Card, ErrorNotice, H1, H2, Loading, Notice, Row, StatusBadge, Txt } from '@/components/ui';
import { get } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { useColors } from '@/lib/theme';
import { useLoad } from '@/lib/useLoad';

export type Status = {
  status: 'clocked_in' | 'clocked_out';
  openShift: { since: number; branchName: string } | null;
  lastEvent: { eventType: string; serverTime: number; verificationStatus: string } | null;
  today: { status: string; scheduled: { start: number; end: number }[]; workedMinutes: number; lateMinutes: number };
  pendingReviews: number;
  locationCheck: boolean;
};

export default function Home() {
  const { t, fmtTime, fmtDateTime, fmtMinutes } = useI18n();
  const { me } = useSession();
  const c = useColors();
  const { data: s, error, loading, reload } = useLoad(() => get<Status>('/me/status'));
  const clockedIn = s?.status === 'clocked_in';
  const isAdmin = me?.user.role !== 'employee';

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={['top']}>
      <ScrollView contentContainerStyle={{ padding: 16, gap: 14 }} refreshControl={<RefreshControl refreshing={loading && !!s} onRefresh={reload} />}>
        <H1>{t('home.greeting', { name: me?.user.fullName.split(' ')[0] ?? '' })}</H1>
        {!me?.user.noticeAcknowledged ? (
          <Notice tone="info">
            <View style={{ gap: 10 }}>
              <Txt color={c.info}>{t('home.noticeFirst')}</Txt>
              <Button kind="secondary" title={t('home.readNotice')} onPress={() => router.push('/privacy')} />
            </View>
          </Notice>
        ) : null}
        {isAdmin ? <Notice tone="info">{t('mobile.adminOnWeb')}</Notice> : null}
        {error && !s ? <ErrorNotice error={error} onRetry={reload} /> : null}
        {!s && loading ? <Loading /> : null}
        {s ? (
          <>
            <View style={{ borderRadius: 16, padding: 20, gap: 10, alignItems: 'center', backgroundColor: clockedIn ? c.okSoft : c.surface, borderWidth: clockedIn ? 0 : 1, borderColor: c.border }} accessibilityLiveRegion="polite">
              <Txt center bold color={clockedIn ? c.ok : c.text} style={{ fontSize: 22, lineHeight: 28 }}>
                {clockedIn ? t('home.clockedIn') : t('home.clockedOut')}
              </Txt>
              {clockedIn && s.openShift ? (
                <Txt center muted>
                  {t('home.since', { time: fmtTime(s.openShift.since), branch: s.openShift.branchName ?? '' })}
                </Txt>
              ) : s.lastEvent ? (
                <Txt center muted>
                  {t('home.lastEvent', { event: t(`event.${s.lastEvent.eventType}`), time: fmtDateTime(s.lastEvent.serverTime) })}
                </Txt>
              ) : null}
              <View style={{ alignSelf: 'stretch' }}>
                <Button big title={clockedIn ? t('home.scanOut') : t('home.scanIn')} onPress={() => router.push(me?.user.noticeAcknowledged ? '/scan' : { pathname: '/privacy', params: { next: 'scan' } })} />
              </View>
            </View>
            {s.pendingReviews ? <Notice tone="warn">{t('home.pendingReviews', { n: s.pendingReviews })}</Notice> : null}
            <Card>
              <H2>{t('home.today')}</H2>
              {s.today.scheduled.length ? (
                <Txt>{t('home.scheduled', { list: s.today.scheduled.map((x) => `${fmtTime(x.start)}–${fmtTime(x.end)}`).join(', ') })}</Txt>
              ) : (
                <Txt muted>{t(`home.noShift.${s.today.status === 'holiday' ? 'holiday' : 'off'}`)}</Txt>
              )}
              <Row>
                <StatusBadge status={s.today.status} />
                {s.today.workedMinutes ? <Txt small>{t('home.worked', { time: fmtMinutes(s.today.workedMinutes) })}</Txt> : null}
                {s.today.lateMinutes ? <Badge label={t('home.lateBy', { n: s.today.lateMinutes })} tone="warn" /> : null}
              </Row>
            </Card>
            <Button kind="secondary" title={t('home.reportProblem')} onPress={() => router.push('/help')} />
          </>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}
