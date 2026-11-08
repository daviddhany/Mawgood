import type { ReactNode } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { errorText, useI18n } from '@/lib/i18n';
import { shadow, STATUS_TONE, toneColors, useColors, type Tone } from '@/lib/theme';

export function Screen({ children, scroll = true, edges }: { children: ReactNode; scroll?: boolean; edges?: ('top' | 'bottom')[] }) {
  const c = useColors();
  const content = scroll ? (
    <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
      {children}
    </ScrollView>
  ) : (
    <View style={[styles.scroll, { flex: 1 }]}>{children}</View>
  );
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={edges ?? ['top']}>
      <KeyboardShift>{content}</KeyboardShift>
    </SafeAreaView>
  );
}

/**
 * Keeps focused fields above the on-screen keyboard. Android draws edge to edge, so the window no
 * longer resizes by itself; padding by the keyboard height works the same on Android and iOS.
 */
export function KeyboardShift({ children }: { children: ReactNode }) {
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
      {children}
    </KeyboardAvoidingView>
  );
}

export function Txt({ children, style, muted, small, bold, center, color }: { children: ReactNode; style?: StyleProp<TextStyle>; muted?: boolean; small?: boolean; bold?: boolean; center?: boolean; color?: string }) {
  const c = useColors();
  const { start, rtl } = useI18n();
  return (
    <Text
      textBreakStrategy="simple"
      style={[
        { color: color ?? (muted ? c.muted : c.text), fontSize: small ? 14 : 16, lineHeight: small ? 20 : 23, textAlign: center ? 'center' : start, writingDirection: rtl ? 'rtl' : 'ltr' },
        bold && { fontWeight: '700' },
        style,
      ]}
    >
      {children}
    </Text>
  );
}

export function H1({ children }: { children: ReactNode }) {
  return <Txt style={{ fontSize: 24, lineHeight: 30, fontWeight: '800' }}>{children}</Txt>;
}

export function H2({ children }: { children: ReactNode }) {
  return <Txt style={{ fontSize: 18, lineHeight: 24, fontWeight: '700' }}>{children}</Txt>;
}

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const c = useColors();
  return <View style={[styles.card, shadow, { backgroundColor: c.surface, borderColor: c.border }, style]}>{children}</View>;
}

export function Row({ children, style, wrap = true }: { children: ReactNode; style?: StyleProp<ViewStyle>; wrap?: boolean }) {
  const { row } = useI18n();
  return <View style={[{ flexDirection: row, flexWrap: wrap ? 'wrap' : 'nowrap', gap: 8, alignItems: 'center' }, style]}>{children}</View>;
}

type ButtonKind = 'primary' | 'secondary' | 'ghost';

export function Button({ title, onPress, kind = 'primary', disabled, big, loading }: { title: string; onPress: () => void; kind?: ButtonKind; disabled?: boolean; big?: boolean; loading?: boolean }) {
  const c = useColors();
  const bg = kind === 'primary' ? c.primary : kind === 'secondary' ? c.surface : 'transparent';
  const fg = kind === 'primary' ? c.primaryInk : c.primary;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled || !!loading, busy: !!loading }}
      disabled={disabled || loading}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        big && styles.buttonBig,
        { backgroundColor: bg, borderColor: kind === 'secondary' ? c.border : 'transparent', opacity: disabled ? 0.5 : pressed ? 0.85 : 1 },
      ]}
    >
      {loading ? <ActivityIndicator color={fg} /> : <Text style={{ color: kind === 'secondary' ? c.text : fg, fontWeight: '700', fontSize: big ? 18 : 16 }}>{title}</Text>}
    </Pressable>
  );
}

export function Badge({ label, tone = 'neutral' }: { label: string; tone?: Tone }) {
  const c = useColors();
  const { fg, bg } = toneColors(c, tone);
  return (
    <View style={[styles.badge, { backgroundColor: bg }]}>
      <Text style={{ color: fg, fontSize: 12, fontWeight: '700' }}>{label}</Text>
    </View>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const { t } = useI18n();
  return <Badge label={t(`status.${status}`)} tone={STATUS_TONE[status] ?? 'neutral'} />;
}

export function Field({ label, hint, ...input }: TextInputProps & { label: string; hint?: string }) {
  const c = useColors();
  const { start, rtl } = useI18n();
  return (
    <View style={{ gap: 6 }}>
      <Txt bold small>
        {label}
      </Txt>
      <TextInput
        placeholderTextColor={c.muted}
        accessibilityLabel={label}
        {...input}
        style={[styles.input, { borderColor: c.border, backgroundColor: c.surface2, color: c.text, textAlign: start, writingDirection: rtl ? 'rtl' : 'ltr' }, input.multiline && { minHeight: 90, textAlignVertical: 'top' }]}
      />
      {hint ? (
        <Txt small muted>
          {hint}
        </Txt>
      ) : null}
    </View>
  );
}

export function Notice({ children, tone = 'info' }: { children: ReactNode; tone?: Tone }) {
  const c = useColors();
  const { fg, bg } = toneColors(c, tone);
  return (
    <View accessibilityRole={tone === 'bad' ? 'alert' : undefined} style={[styles.notice, { backgroundColor: bg }]}>
      {typeof children === 'string' ? <Txt color={fg}>{children}</Txt> : children}
    </View>
  );
}

export function ErrorNotice({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t } = useI18n();
  const c = useColors();
  return (
    <Notice tone="bad">
      <View style={{ gap: 10 }}>
        <Txt color={c.bad}>{errorText(t, error)}</Txt>
        {onRetry ? <Button kind="secondary" title={t('common.retry')} onPress={onRetry} /> : null}
      </View>
    </Notice>
  );
}

export function Loading({ label }: { label?: string }) {
  const c = useColors();
  const { t } = useI18n();
  return (
    <View style={styles.loading} accessibilityRole="progressbar" accessibilityLabel={label ?? t('common.loading')}>
      <ActivityIndicator color={c.primary} />
      <Txt muted center>
        {label ?? t('common.loading')}
      </Txt>
    </View>
  );
}

export function Empty({ text }: { text: string }) {
  const c = useColors();
  return (
    <View style={[styles.empty, { backgroundColor: c.surface2 }]}>
      <Txt muted center>
        {text}
      </Txt>
    </View>
  );
}

export function Stat({ label, value, tone, bg }: { label: string; value: string | number; tone?: Tone; bg?: string }) {
  const c = useColors();
  const color = tone && tone !== 'neutral' ? toneColors(c, tone).fg : c.text;
  return (
    <View style={[styles.stat, { backgroundColor: bg ?? c.surface2 }]}>
      <Text style={{ fontSize: 22, fontWeight: '800', color }}>{value}</Text>
      <Text style={{ fontSize: 13, color: c.muted }}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 16, gap: 14, paddingBottom: 32 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 24, padding: 18, gap: 12 },
  button: { minHeight: 50, paddingHorizontal: 22, borderRadius: 999, alignItems: 'center', justifyContent: 'center', borderWidth: 1 },
  buttonBig: { minHeight: 60 },
  badge: { paddingHorizontal: 9, paddingVertical: 3, borderRadius: 99, alignSelf: 'flex-start' },
  input: { borderWidth: 1, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, minHeight: 50 },
  notice: { borderRadius: 18, padding: 14 },
  loading: { padding: 32, alignItems: 'center', gap: 10 },
  empty: { padding: 20, borderRadius: 18 },
  stat: { flexGrow: 1, flexBasis: '30%', minWidth: 96, borderRadius: 20, padding: 14 },
});
