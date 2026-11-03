import { useState } from 'react';
import { KeyboardAvoidingView, Platform, View } from 'react-native';
import { Button, Card, Field, H1, Notice, Row, Screen, Txt } from '@/components/ui';
import { BASE_URL } from '@/lib/api';
import { errorText, useI18n } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { useColors } from '@/lib/theme';

export default function SignIn() {
  const { me } = useSession();
  const gate = me?.gate;
  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <Screen>
        <Brand />
        {gate === 'mfa_pending' ? <MfaForm /> : gate === 'password_change' ? <PasswordForm /> : gate === 'mfa_enroll' ? <EnrollOnWeb /> : <LoginForm />}
        <LanguageToggle />
      </Screen>
    </KeyboardAvoidingView>
  );
}

function Brand() {
  const c = useColors();
  const { row } = useI18n();
  return (
    <View style={{ flexDirection: row, alignItems: 'center', gap: 10, marginTop: 24, marginBottom: 8 }}>
      <View style={{ width: 40, height: 40, borderRadius: 11, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center' }}>
        <Txt color={c.primaryInk} bold center style={{ fontSize: 20 }}>
          H
        </Txt>
      </View>
      <Txt bold style={{ fontSize: 22 }}>
        Hadir
      </Txt>
    </View>
  );
}

function LanguageToggle() {
  const { locale, setLocale } = useI18n();
  return (
    <Row style={{ justifyContent: 'center' }}>
      <Button kind="ghost" title={locale === 'ar' ? 'English' : 'العربية'} onPress={() => setLocale(locale === 'ar' ? 'en' : 'ar')} />
    </Row>
  );
}

function LoginForm() {
  const { t } = useI18n();
  const { signIn } = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setError(null);
    if (!email.trim() || !password) {
      setError({ code: 'missing' });
      return;
    }
    setBusy(true);
    try {
      await signIn(email.trim(), password);
      setPassword('');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <H1>{t('login.title')}</H1>
      <Txt muted>{t('login.subtitle')}</Txt>
      <Field label={t('login.email')} value={email} onChangeText={setEmail} autoCapitalize="none" autoCorrect={false} keyboardType="email-address" textContentType="username" autoComplete="email" />
      <Field label={t('login.password')} value={password} onChangeText={setPassword} secureTextEntry textContentType="password" autoComplete="password" onSubmitEditing={submit} />
      {error ? <Notice tone="bad">{(error as any).code === 'missing' ? t('login.missing') : errorText(t, error)}</Notice> : null}
      <Button title={t('login.submit')} onPress={submit} loading={busy} />
      <Txt small muted>
        {t('login.help')}
      </Txt>
      <Txt small muted>
        {t('mobile.server', { url: BASE_URL })}
      </Txt>
    </Card>
  );
}

function MfaForm() {
  const { t } = useI18n();
  const { verifyMfa, signOut } = useSession();
  const [code, setCode] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await verifyMfa(code.trim());
    } catch (e) {
      setError(e);
      setCode('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <H1>{t('mfa.title')}</H1>
      <Txt muted>{t('mfa.prompt')}</Txt>
      <Field label={t('mfa.code')} value={code} onChangeText={setCode} keyboardType="number-pad" maxLength={6} textContentType="oneTimeCode" autoComplete="one-time-code" onSubmitEditing={submit} />
      {error ? <Notice tone="bad">{errorText(t, error)}</Notice> : null}
      <Button title={t('mfa.verify')} onPress={submit} loading={busy} disabled={code.length !== 6} />
      <Button kind="ghost" title={t('nav.signOut')} onPress={() => signOut()} />
    </Card>
  );
}

function PasswordForm() {
  const { t } = useI18n();
  const { changePassword, signOut } = useSession();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setError(null);
    if (next !== again) return setError(t('password.mismatch'));
    setBusy(true);
    try {
      await changePassword(current, next);
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <H1>{t('password.title')}</H1>
      <Txt muted>{t('password.forcedIntro')}</Txt>
      <Field label={t('password.temporary')} value={current} onChangeText={setCurrent} secureTextEntry textContentType="password" />
      <Field label={t('password.new')} value={next} onChangeText={setNext} secureTextEntry textContentType="newPassword" hint={t('password.rules')} />
      <Field label={t('password.repeat')} value={again} onChangeText={setAgain} secureTextEntry textContentType="newPassword" />
      {error ? <Notice tone="bad">{error}</Notice> : null}
      <Button title={t('password.save')} onPress={submit} loading={busy} />
      <Button kind="ghost" title={t('nav.signOut')} onPress={() => signOut()} />
    </Card>
  );
}

function EnrollOnWeb() {
  const { t } = useI18n();
  const { signOut } = useSession();
  return (
    <Card>
      <H1>{t('mfa.enrollTitle')}</H1>
      <Txt>{t('mobile.enrollOnWeb', { url: BASE_URL })}</Txt>
      <Button kind="secondary" title={t('nav.signOut')} onPress={() => signOut()} />
    </Card>
  );
}
