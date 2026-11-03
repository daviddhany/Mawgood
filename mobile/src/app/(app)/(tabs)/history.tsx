import { useState } from 'react';
import { View } from 'react-native';
import { Badge, Button, Card, Empty, ErrorNotice, H1, Loading, Row, Screen, Stat, StatusBadge, Txt } from '@/components/ui';
import { get } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { useColors } from '@/lib/theme';
import { useLoad } from '@/lib/useLoad';

type Shift = {
  id: string;
  clockIn: number | null;
  clockOut: number | null;
  originalClockIn: number | null;
  originalClockOut: number | null;
  status: string;
  adjusted: boolean;
  outsideSchedule: boolean;
  earlyLeaveMinutes: number;
  inVerification: string | null;
  outVerification: string | null;
};
type Day = { date: string; status: string; scheduled: { start: number; end: number }[]; shifts: Shift[]; workedMinutes: number; lateMinutes: number };
type Attendance = { from: string; to: string; days: Day[]; summary: { workedMinutes: number; presentDays: number; lateDays: number; absentDays: number; incompleteShifts: number } };
type Ev = { id: string; eventType: string; serverTime: number; verificationStatus: string; shiftId: string; review: { decision: string; reason: string | null; reviewerName: string } | null };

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
  const { t, fmtTime, fmtDate, fmtMinutes, timeZone } = useI18n();
  const c = useColors();
  const [days, setDays] = useState<(typeof RANGES)[number]>(14);
  const { data, error, loading, reload } = useLoad(async () => {
    const to = todayIso(timeZone);
    const from = minusDays(to, days - 1);
    const q = `?from=${from}&to=${to}`;
    const [att, ev] = await Promise.all([get<Attendance>(`/me/attendance${q}`), get<{ events: Ev[] }>(`/me/events${q}`)]);
    return { att, events: ev.events };
  }, [days, timeZone]);

  const visible = data?.att.days.filter((d) => d.status !== 'off' || d.shifts.length) ?? [];

  return (
    <Screen>
      <H1>{t('history.title')}</H1>
      <Row>
        {RANGES.map((n) => (
          <Button key={n} kind={n === days ? 'primary' : 'secondary'} title={`${n}`} onPress={() => setDays(n)} />
        ))}
      </Row>
      {error ? <ErrorNotice error={error} onRetry={reload} /> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <Row>
            <Stat label={t('summary.worked')} value={fmtMinutes(data.att.summary.workedMinutes)} />
            <Stat label={t('summary.present')} value={data.att.summary.presentDays} />
            <Stat label={t('summary.late')} value={data.att.summary.lateDays} tone={data.att.summary.lateDays ? 'warn' : undefined} />
            <Stat label={t('summary.absent')} value={data.att.summary.absentDays} tone={data.att.summary.absentDays ? 'bad' : undefined} />
            <Stat label={t('summary.incomplete')} value={data.att.summary.incompleteShifts} tone={data.att.summary.incompleteShifts ? 'bad' : undefined} />
          </Row>
          {!visible.length ? <Empty text={t('history.empty')} /> : null}
          {visible.map((d) => (
            <Card key={d.date}>
              <Row>
                <Txt bold>{fmtDate(d.date)}</Txt>
                <StatusBadge status={d.status} />
                {d.workedMinutes ? <Txt small muted>{fmtMinutes(d.workedMinutes)}</Txt> : null}
                {d.lateMinutes ? <Badge label={t('home.lateBy', { n: d.lateMinutes })} tone="warn" /> : null}
              </Row>
              {d.shifts.map((s) => {
                const evs = data.events.filter((e) => e.shiftId === s.id);
                const punch = (type: 'clock_in' | 'clock_out', time: number | null, original: number | null, verification: string | null) => {
                  const ev = evs.find((e) => e.eventType === type);
                  return (
                    <View style={{ gap: 4 }}>
                      <Row>
                        <Txt small muted style={{ minWidth: 80 }}>
                          {t(`event.${type}`)}
                        </Txt>
                        <Txt bold>{fmtTime(time)}</Txt>
                        {original !== null && original !== time ? (
                          <Txt small muted style={{ textDecorationLine: 'line-through' }}>
                            {fmtTime(original)}
                          </Txt>
                        ) : null}
                        {verification ? <StatusBadge status={verification} /> : null}
                      </Row>
                      {ev?.review?.reason ? (
                        <Txt small muted>
                          {t('shift.reviewedBy', { name: ev.review.reviewerName, reason: ev.review.reason })}
                        </Txt>
                      ) : null}
                    </View>
                  );
                };
                return (
                  <View key={s.id} style={{ gap: 6, borderTopWidth: 1, borderColor: c.border, paddingTop: 8 }}>
                    {punch('clock_in', s.clockIn, s.originalClockIn, s.inVerification)}
                    {punch('clock_out', s.clockOut, s.originalClockOut, s.outVerification)}
                    <Row>
                      {s.status !== 'closed' ? <StatusBadge status={s.status} /> : null}
                      {s.outsideSchedule ? <Badge label={t('flag.outside_schedule')} tone="warn" /> : null}
                      {s.earlyLeaveMinutes ? <Badge label={t('shift.earlyLeave', { n: s.earlyLeaveMinutes })} tone="warn" /> : null}
                      {s.adjusted ? <Badge label={t('shift.adjusted')} tone="info" /> : null}
                    </Row>
                  </View>
                );
              })}
            </Card>
          ))}
        </>
      ) : null}
    </Screen>
  );
}
