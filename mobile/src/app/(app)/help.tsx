import { router } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { Button, Card, Empty, ErrorNotice, Field, H1, H2, Loading, Notice, Row, Screen, StatusBadge, Txt } from '@/components/ui';
import { get, post } from '@/lib/api';
import { errorText, useI18n } from '@/lib/i18n';
import { useColors } from '@/lib/theme';
import { useLoad } from '@/lib/useLoad';

const CATEGORIES = ['missed_clock_out', 'forgot_scan', 'wrong_time', 'camera_problem', 'accessibility', 'device_replacement', 'other'] as const;
type Req = { id: string; category: string; workDate: string | null; message: string; status: string; resolutionReason: string | null; resolverName: string | null; createdAt: number };

export default function Help() {
  const { t, fmtDate, fmtDateTime, row } = useI18n();
  const c = useColors();
  const { data, error, loading, reload } = useLoad(() => get<{ requests: Req[] }>('/me/exceptions'));
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]>('missed_clock_out');
  const [date, setDate] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const submit = async () => {
    setFormError(null);
    setSent(false);
    if (message.trim().length < 5) return setFormError(t('form.minLength', { field: t('help.message'), n: 5 }));
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return setFormError(t('error.invalid_input', { field: t('help.date') }));
    setBusy(true);
    try {
      await post('/me/exceptions', { category, workDate: date || undefined, message: message.trim() });
      setMessage('');
      setDate('');
      setSent(true);
      reload();
    } catch (e) {
      setFormError(errorText(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen edges={['top', 'bottom']}>
      <Row style={{ justifyContent: 'space-between' }}>
        <H1>{t('help.title')}</H1>
        <Button kind="ghost" title={t('common.close')} onPress={() => router.back()} />
      </Row>
      <Txt muted>{t('help.intro')}</Txt>
      <Card>
        <H2>{t('help.newRequest')}</H2>
        <Txt bold small>
          {t('help.category')}
        </Txt>
        <View style={{ flexDirection: row, flexWrap: 'wrap', gap: 8 }} accessibilityRole="radiogroup">
          {CATEGORIES.map((k) => {
            const on = k === category;
            return (
              <Pressable
                key={k}
                accessibilityRole="radio"
                accessibilityState={{ selected: on }}
                onPress={() => setCategory(k)}
                style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 99, borderWidth: 1, borderColor: on ? c.primary : c.border, backgroundColor: on ? c.primarySoft : c.surface }}
              >
                <Txt small color={on ? c.primary : c.text}>
                  {t(`request.${k}`)}
                </Txt>
              </Pressable>
            );
          })}
        </View>
        <Field label={t('help.date')} value={date} onChangeText={setDate} placeholder="YYYY-MM-DD" keyboardType="numbers-and-punctuation" maxLength={10} />
        <Field label={t('help.message')} value={message} onChangeText={setMessage} multiline maxLength={1000} />
        {formError ? <Notice tone="bad">{formError}</Notice> : null}
        {sent ? <Notice tone="ok">{t('help.sent')}</Notice> : null}
        <Button title={t('help.send')} onPress={submit} loading={busy} />
      </Card>
      <H2>{t('help.myRequests')}</H2>
      {error ? <ErrorNotice error={error} onRetry={reload} /> : null}
      {loading && !data ? <Loading /> : null}
      {data && !data.requests.length ? <Empty text={t('help.noRequests')} /> : null}
      {data?.requests.map((r) => (
        <Card key={r.id}>
          <Row>
            <Txt bold>{t(`request.${r.category}`)}</Txt>
            <StatusBadge status={r.status === 'open' ? 'pending' : r.status} />
          </Row>
          <Txt>{r.message}</Txt>
          {r.workDate ? <Txt small muted>{fmtDate(r.workDate)}</Txt> : null}
          {r.resolutionReason ? <Txt small>{t('help.resolution', { reason: r.resolutionReason, name: r.resolverName ?? '' })}</Txt> : null}
          <Txt small muted>
            {fmtDateTime(r.createdAt)}
          </Txt>
        </Card>
      ))}
      <Button kind="ghost" title={t('help.privacyLink')} onPress={() => router.push('/privacy')} />
    </Screen>
  );
}
