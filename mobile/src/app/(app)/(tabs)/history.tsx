import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Badge, Empty, ErrorNotice, H1, Loading, Row, Screen, Stat, StatusBadge, Txt } from '@/components/ui';
import { get } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { shadow, useColors } from '@/lib/theme';
import { useLoad } from '@/lib/useLoad';

type Shift = { id: string; clockIn: number | null; clockOut: number | null; status: string; adjusted: boolean; earlyLeaveMinutes: number; inVerification: string | null; outVerification: string | null };
type Day = { date: string; status: string; shifts: Shift[]; workedMinutes: number; lateMinutes: number };
type Attendance = { days: Day[]; summary: { workedMinutes: number; presentDays: number; lateDays: number; absentDays: number; incompleteShifts: number } };

const RANGES = [7, 14, 30] as const;

function todayIso(tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
function minusDays(date: string, n: number) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
}

export default function History() {
  const { t, fmtTime, fmtDate, fmtMinutes, timeZone, row } = useI18n();
  const c = useColors();
  const [days, setDays] = useState<(typeof RANGES)[number]>(7);
  const { data, error, loading, reload } = useLoad(async () => {
    const to = todayIso(timeZone);
    return get<Attendance>(`/me/attendance?from=${minusDays(to, days - 1)}&to=${to}`);
  }, [days, timeZone]);
  const visible = data?.days.filter((d) => d.status !== 'off' || d.shifts.length) ?? [];

  return (
    <Screen>
      <H1>{t('history.title')}</H1>

      {/* Segmented range picker */}
      <View style={[styles.segment, { backgroundColor: c.surface2, flexDirection: row }]} accessibilityRole="tablist">
        {RANGES.map((n) => {
          const on = n === days;
          return (
            <Pressable key={n} onPress={() => setDays(n)} accessibilityRole="tab" accessibilityState={{ selected: on }} style={[styles.segmentItem, on && [{ backgroundColor: c.surface }, shadow]]}>
              <Txt center small bold={on} color={on ? c.primary : c.muted}>
                {t('mobile.lastDays', { n })}
              </Txt>
            </Pressable>
          );
        })}
      </View>

      {error ? <ErrorNotice error={error} onRetry={reload} /> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <Row>
            <Stat label={t('summary.worked')} value={fmtMinutes(data.summary.workedMinutes)} bg={c.lavender} />
            <Stat label={t('summary.present')} value={data.summary.presentDays} bg={c.mint} />
            <Stat label={t('summary.late')} value={data.summary.lateDays} tone={data.summary.lateDays ? 'warn' : undefined} bg={c.peach} />
          </Row>
          {!visible.length ? <Empty text={t('history.empty')} /> : null}
          {visible.map((d) => (
            <View key={d.date} style={[styles.day, shadow, { backgroundColor: c.surface }]}>
              <Row style={{ justifyContent: 'space-between' }}>
                <Txt bold>{fmtDate(d.date)}</Txt>
                <StatusBadge status={d.status} />
              </Row>
              {d.shifts.map((s) => (
                <Row key={s.id} style={{ justifyContent: 'space-between' }}>
                  <Txt>{t('mobile.inOut', { in: fmtTime(s.clockIn), out: fmtTime(s.clockOut) })}</Txt>
                  <Row>
                    {s.adjusted ? <Badge label={t('shift.adjusted')} tone="info" /> : null}
                    {s.inVerification === 'rejected' || s.outVerification === 'rejected' ? <StatusBadge status="rejected" /> : null}
                    {s.status === 'missed_clock_out' ? <StatusBadge status="missed_clock_out" /> : null}
                  </Row>
                </Row>
              ))}
              {d.workedMinutes || d.lateMinutes ? (
                <Row>
                  {d.workedMinutes ? (
                    <Txt small muted>
                      {t('home.worked', { time: fmtMinutes(d.workedMinutes) })}
                    </Txt>
                  ) : null}
                  {d.lateMinutes ? <Badge label={t('home.lateBy', { n: d.lateMinutes })} tone="warn" /> : null}
                </Row>
              ) : null}
            </View>
          ))}
        </>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  segment: { borderRadius: 999, padding: 4, gap: 4 },
  segmentItem: { flex: 1, borderRadius: 999, paddingVertical: 10 },
  day: { borderRadius: 22, padding: 16, gap: 8 },
});
