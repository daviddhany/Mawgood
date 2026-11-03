import Ionicons from '@expo/vector-icons/Ionicons';
import { router } from 'expo-router';
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Badge, Button, Field, H1, Notice, Row, Screen, StatusBadge, Txt } from '@/components/ui';
import { BASE_URL, get, post } from '@/lib/api';
import { errorText, useI18n } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { shadow, useColors } from '@/lib/theme';
import { useLoad } from '@/lib/useLoad';

type Device = { id: string; label: string; status: string; last_seen_at: number; current: boolean };

function MenuRow({ icon, label, onPress, tint }: { icon: keyof typeof Ionicons.glyphMap; label: string; onPress: () => void; tint: string }) {
  const c = useColors();
  const { row, rtl } = useI18n();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={({ pressed }) => [styles.menuRow, { flexDirection: row, opacity: pressed ? 0.7 : 1 }]}>
      <View style={[styles.menuIcon, { backgroundColor: tint }]}>
        <Ionicons name={icon} size={20} color={c.text} />
      </View>
      <Txt style={{ flex: 1 }}>{label}</Txt>
      <Ionicons name={rtl ? 'chevron-back' : 'chevron-forward'} size={18} color={c.muted} />
    </Pressable>
  );
}

export default function Profile() {
  const { t, locale, setLocale, fmtDateTime, row } = useI18n();
  const c = useColors();
  const { me, signOut } = useSession();
  const [showSecurity, setShowSecurity] = useState(false);
  const devices = useLoad(() => get<{ devices: Device[] }>('/me/devices'));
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

  const initials = (me?.user.fullName ?? '?')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0])
    .join('')
    .toUpperCase();

  return (
    <Screen>
      <H1>{t('mobile.profile')}</H1>

      <View style={[styles.card, shadow, { backgroundColor: c.surface, flexDirection: row, alignItems: 'center', gap: 14 }]}>
        <View style={[styles.avatar, { backgroundColor: c.lavender }]}>
          <Txt bold color={c.primary} style={{ fontSize: 22 }}>
            {initials}
          </Txt>
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <Txt bold style={{ fontSize: 18 }}>
            {me?.user.fullName}
          </Txt>
          <Txt small muted>
            {me?.user.email}
          </Txt>
          <Txt small muted>
            {t(`role.${me?.user.role}`)}
          </Txt>
        </View>
      </View>

      {/* Language switch: both always visible */}
      <View style={[styles.card, shadow, { backgroundColor: c.surface }]}>
        <Txt bold>{t('mobile.language')}</Txt>
        <View style={[styles.segment, { backgroundColor: c.surface2, flexDirection: row }]} accessibilityRole="radiogroup">
          {(
            [
              ['en', 'English'],
              ['ar', 'العربية'],
            ] as const
          ).map(([code, label]) => {
            const on = locale === code;
            return (
              <Pressable key={code} onPress={() => setLocale(code)} accessibilityRole="radio" accessibilityState={{ selected: on }} style={[styles.segmentItem, on && [{ backgroundColor: c.surface }, shadow]]}>
                <Txt center bold={on} color={on ? c.primary : c.muted}>
                  {label}
                </Txt>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={[styles.card, shadow, { backgroundColor: c.surface, paddingVertical: 6 }]}>
        <MenuRow icon="help-buoy-outline" label={t('help.title')} tint={c.peach} onPress={() => router.push('/help')} />
        <MenuRow icon="shield-checkmark-outline" label={t('help.privacyLink')} tint={c.mint} onPress={() => router.push('/privacy')} />
        <MenuRow icon="key-outline" label={t('mobile.security')} tint={c.lavender} onPress={() => setShowSecurity((v) => !v)} />
      </View>

      {showSecurity ? (
        <View style={[styles.card, shadow, { backgroundColor: c.surface }]}>
          <Txt bold>{t('password.title')}</Txt>
          <Field label={t('password.current')} value={cur} onChangeText={setCur} secureTextEntry textContentType="password" />
          <Field label={t('password.new')} value={next} onChangeText={setNext} secureTextEntry textContentType="newPassword" hint={t('password.rules')} />
          <Field label={t('password.repeat')} value={again} onChangeText={setAgain} secureTextEntry textContentType="newPassword" />
          {pwMsg ? <Notice tone={pwMsg.ok ? 'ok' : 'bad'}>{pwMsg.text}</Notice> : null}
          <Button title={t('password.save')} onPress={changePw} loading={busy} />

          <Txt bold style={{ marginTop: 8 }}>
            {t('account.devices')}
          </Txt>
          <Txt small muted>
            {t('account.devicesExplain')}
          </Txt>
          {devices.data?.devices.map((d) => (
            <Row key={d.id}>
              <Txt small>{d.label}</Txt>
              <StatusBadge status={d.status} />
              {d.current ? <Badge label={t('account.thisDevice')} tone="info" /> : null}
              <Txt small muted>
                {fmtDateTime(d.last_seen_at)}
              </Txt>
            </Row>
          ))}
          <Button kind="ghost" title={t('account.signOutEverywhere')} onPress={() => signOut(true)} />
        </View>
      ) : null}

      <Button kind="secondary" title={t('nav.signOut')} onPress={() => signOut()} />
      <Txt small muted center>
        {t('mobile.server', { url: BASE_URL })}
      </Txt>
    </Screen>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 24, padding: 18, gap: 12 },
  avatar: { width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center' },
  segment: { borderRadius: 999, padding: 4, gap: 4 },
  segmentItem: { flex: 1, borderRadius: 999, paddingVertical: 10 },
  menuRow: { alignItems: 'center', gap: 12, paddingVertical: 10 },
  menuIcon: { width: 38, height: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
});
