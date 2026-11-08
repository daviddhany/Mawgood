import Ionicons from '@expo/vector-icons/Ionicons';
import { router } from 'expo-router';
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { DeviceCard } from '@/components/DeviceCard';
import { Badge, Button, ErrorNotice, KeyboardShift, Loading, Notice, Row, StatusBadge, Txt } from '@/components/ui';
import { get } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { shadow, useColors } from '@/lib/theme';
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
  const { t, fmtTime, fmtMinutes, locale, timeZone } = useI18n();
  const { me } = useSession();
  const c = useColors();
  const { data: s, error, loading, reload } = useLoad(() => get<Status>('/me/status'));
  const clockedIn = s?.status === 'clocked_in';
  const isAdmin = me?.user.role !== 'employee';
  const today = new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', { timeZone, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date());

  const scan = () => router.push(me?.user.noticeAcknowledged ? '/scan' : { pathname: '/privacy', params: { next: 'scan' } });
  const ring = clockedIn ? c.mint : c.lavender;
  const core = clockedIn ? c.ok : c.primary;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={['top']}>
      <KeyboardShift>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20, gap: 18 }} refreshControl={<RefreshControl refreshing={loading && !!s} onRefresh={reload} tintColor={c.primary} />}>
        <View style={{ gap: 2 }}>
          <Txt muted>{today}</Txt>
          <Txt bold style={{ fontSize: 28, lineHeight: 34 }}>
            {t('home.greeting', { name: me?.user.fullName.split(' ')[0] ?? '' })}
          </Txt>
        </View>

        {!me?.user.noticeAcknowledged ? (
          <Pressable onPress={() => router.push('/privacy')} style={[styles.pill, { backgroundColor: c.butter }]} accessibilityRole="button">
            <Ionicons name="information-circle" size={20} color={c.warn} />
            <Txt small color={c.warn} style={{ flex: 1 }}>
              {t('home.noticeFirst')}
            </Txt>
          </Pressable>
        ) : null}

        <DeviceCard />

        {error && !s ? <ErrorNotice error={error} onRetry={reload} /> : null}
        {!s && loading ? <Loading /> : null}

        {s ? (
          <>
            {/* One big, obvious action. */}
            <View style={{ alignItems: 'center', gap: 14, paddingVertical: 8 }}>
              <Pressable
                onPress={scan}
                accessibilityRole="button"
                accessibilityLabel={clockedIn ? t('home.scanOut') : t('home.scanIn')}
                style={({ pressed }) => [styles.ring, { backgroundColor: ring, transform: [{ scale: pressed ? 0.97 : 1 }] }]}
              >
                <View style={[styles.core, shadow, { backgroundColor: core }]}>
                  <Ionicons name={clockedIn ? 'log-out-outline' : 'scan-outline'} size={56} color="#fff" />
                  <Txt center bold color="#fff" style={{ fontSize: 17, marginTop: 6 }}>
                    {clockedIn ? t('event.clock_out') : t('event.clock_in')}
                  </Txt>
                </View>
              </Pressable>
              <View style={[styles.pill, { backgroundColor: clockedIn ? c.mint : c.surface2 }]} accessibilityLiveRegion="polite">
                <View style={[styles.dot, { backgroundColor: clockedIn ? c.ok : c.muted }]} />
                <Txt bold color={clockedIn ? c.ok : c.text}>
                  {clockedIn && s.openShift ? t('home.since', { time: fmtTime(s.openShift.since), branch: s.openShift.branchName ?? '' }) : t('home.clockedOut')}
                </Txt>
              </View>
              <Txt small muted center>
                {clockedIn ? t('mobile.tapToScanOut') : t('mobile.tapToScanIn')}
              </Txt>
            </View>

            {s.pendingReviews ? <Notice tone="warn">{t('home.pendingReviews', { n: s.pendingReviews })}</Notice> : null}

            {/* Today at a glance */}
            <View style={[styles.today, shadow, { backgroundColor: c.surface }]}>
              <Row style={{ justifyContent: 'space-between' }}>
                <Txt bold style={{ fontSize: 18 }}>
                  {t('home.today')}
                </Txt>
                <StatusBadge status={s.today.status} />
              </Row>
              <Row wrap={false} style={{ gap: 10 }}>
                <View style={[styles.tile, { backgroundColor: c.lavender }]}>
                  <Txt small muted>
                    {t('mobile.shift')}
                  </Txt>
                  <Txt bold>{s.today.scheduled.length ? s.today.scheduled.map((x) => `${fmtTime(x.start)}–${fmtTime(x.end)}`).join(', ') : '—'}</Txt>
                </View>
                <View style={[styles.tile, { backgroundColor: c.mint }]}>
                  <Txt small muted>
                    {t('summary.worked')}
                  </Txt>
                  <Txt bold>{fmtMinutes(s.today.workedMinutes)}</Txt>
                </View>
              </Row>
              {s.today.lateMinutes ? <Badge label={t('home.lateBy', { n: s.today.lateMinutes })} tone="warn" /> : null}
            </View>

            {isAdmin ? (
              <Txt small muted center>
                {t('mobile.adminOnWeb')}
              </Txt>
            ) : null}
            <Button kind="ghost" title={t('home.reportProblem')} onPress={() => router.push('/help')} />
          </>
        ) : null}
      </ScrollView>
      </KeyboardShift>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  ring: { width: 232, height: 232, borderRadius: 116, alignItems: 'center', justifyContent: 'center' },
  core: { width: 184, height: 184, borderRadius: 92, alignItems: 'center', justifyContent: 'center' },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 999 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  today: { borderRadius: 24, padding: 18, gap: 12 },
  tile: { flex: 1, borderRadius: 18, padding: 12, gap: 4 },
});
