/**
 * Scan flow: rear camera reads the workplace QR -> server opens a short scan session ->
 * front camera takes a live selfie (no photo library) -> upload bound to that session.
 * The server decides clock-in vs clock-out and uses its own clock; this screen only displays.
 */
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import * as Location from 'expo-location';
import { router } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Image, Linking, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Badge, Button, Card, Field, H1, KeyboardShift, Loading, Notice, Row, Txt } from '@/components/ui';
import { ApiError, deleteFile, get, post, uploadSelfie, withTimeout } from '@/lib/api';
import { attendancePost, selfieSignature } from '@/lib/deviceBinding';
import { errorText, useI18n } from '@/lib/i18n';
import { useSession } from '@/lib/session';
import { useColors } from '@/lib/theme';

type ScanSession = {
  scanSessionId: string;
  nonce: string;
  eventType: 'clock_in' | 'clock_out';
  branchName: string;
  expiresInSeconds: number;
  selfieRequired: boolean;
  exceptionsAllowed: boolean;
  openShiftSince: number | null;
  /** One-time challenge for signing the next step with this phone's key (when binding applies). */
  deviceChallenge?: { challenge: string } | null;
};
type Result = { result: 'recorded' | 'pending_review'; eventType: string; serverTime: number; branchName: string; verificationStatus: string; reviewReasons: string[]; lateMinutes?: number; earlyLeaveMinutes?: number };
type Problem = 'camera_denied' | 'camera_unavailable' | 'capture_failed';
type Step =
  | { name: 'qr' }
  | { name: 'checking' }
  | { name: 'reauth'; qr: string }
  | { name: 'confirm' }
  | { name: 'selfie'; notice?: string }
  | { name: 'preview'; uri: string }
  | { name: 'submitting' }
  | { name: 'problem'; kind: Problem; phase: 'qr' | 'selfie' }
  | { name: 'done'; result: Result }
  | { name: 'failed'; error: unknown };

const FLAGS = ['untrusted_device', 'unsigned_device', 'other_branch', 'outside_schedule', 'location_outside', 'location_low_accuracy', 'location_unavailable', 'location_mocked', 'implausible_travel', 'recent_failed_scans'];
const RETRYABLE = ['qr_expired', 'qr_invalid', 'qr_used', 'qr_reused', 'scan_session_expired', 'state_changed', 'scan_session_mismatch', 'scan_session_not_found', 'network', 'rate_limited', 'device_challenge_expired', 'device_challenge_replayed'];

export default function Scan() {
  const { t, fmtTime } = useI18n();
  const c = useColors();
  const { refresh, me } = useSession();
  const user = useRef(me?.user);
  user.current = me?.user;
  const [permission, requestPermission] = useCameraPermissions();
  const [step, setStep] = useState<Step>({ name: 'qr' });
  const [secondsLeft, setSecondsLeft] = useState(0);
  const session = useRef<ScanSession | null>(null);
  const scanned = useRef(false);
  const location = useRef<{ lat: number; lng: number; accuracy: number; mocked?: boolean } | null>(null);
  const locationTask = useRef<Promise<void> | null>(null);
  const [locationNote, setLocationNote] = useState<string | null>(null);
  const deadline = useRef(0);
  const camera = useRef<CameraView>(null);
  const [cameraReady, setCameraReady] = useState(false);
  const [capturing, setCapturing] = useState(false);

  // Optional location check, disclosed on screen, only when the employer enabled it.
  useEffect(() => {
    get<{ locationCheck: boolean }>('/me/status')
      .then((s) => {
        if (!s.locationCheck) return;
        setLocationNote(t('scan.locationNotice'));
        locationTask.current = (async () => {
          const { status } = await Location.requestForegroundPermissionsAsync();
          if (status !== 'granted') {
            setLocationNote(t('mobile.locationDenied'));
            return;
          }
          const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
          location.current = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy ?? 9999, mocked: pos.mocked };
        })().catch(() => {});
      })
      .catch(() => {});
  }, [t]);

  // Cancel an unfinished scan session if the screen is closed.
  useEffect(
    () => () => {
      const s = session.current;
      if (s) post(`/scan/${s.scanSessionId}/cancel`, {}, { 'X-Scan-Nonce': s.nonce }).catch(() => {});
    },
    [],
  );

  // Countdown while a scan session is open.
  useEffect(() => {
    if (!['confirm', 'selfie', 'preview', 'problem'].includes(step.name) || !session.current) return;
    const tick = () => {
      const left = Math.max(0, Math.round((deadline.current - Date.now()) / 1000));
      setSecondsLeft(left);
      if (left <= 0) {
        session.current = null;
        setStep({ name: 'failed', error: new ApiError(410, 'scan_session_expired') });
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [step.name]);

  const startScan = useCallback(async (qr: string) => {
    setStep({ name: 'checking' });
    if (locationTask.current) await Promise.race([locationTask.current, new Promise((r) => setTimeout(r, 5000))]);
    try {
      const s = await attendancePost<ScanSession>('/scan/start', { qr, location: location.current ?? undefined }, user.current!);
      session.current = s;
      deadline.current = Date.now() + s.expiresInSeconds * 1000;
      setStep({ name: 'confirm' });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'reauth_required') return setStep({ name: 'reauth', qr });
      setStep({ name: 'failed', error: e });
    }
  }, []);

  const onBarcode = useCallback(
    (r: BarcodeScanningResult) => {
      if (scanned.current || !r.data) return;
      scanned.current = true;
      startScan(r.data);
    },
    [startScan],
  );

  const rescan = () => {
    scanned.current = false;
    session.current = null;
    setStep({ name: 'qr' });
  };

  const cancel = async () => {
    const s = session.current;
    session.current = null;
    if (s) await post(`/scan/${s.scanSessionId}/cancel`, {}, { 'X-Scan-Nonce': s.nonce }).catch(() => {});
    router.back();
  };

  const capture = async () => {
    if (!camera.current || !cameraReady || capturing) return;
    // The camera must stay mounted until takePictureAsync resolves: switching screens first
    // unmounts the CameraView and the capture never completes.
    setCapturing(true);
    let original: string | null = null;
    try {
      const photo = await withTimeout(camera.current.takePictureAsync({ quality: 0.7, exif: false, shutterSound: false }), 10_000);
      original = photo.uri;
      // Downscale so the long side is 960 px (keeps uploads small); the result is a fresh JPEG in the app's cache.
      const rendered = await withTimeout(ImageManipulator.manipulate(photo.uri).resize(photo.width >= photo.height ? { width: 960 } : { height: 960 }).renderAsync(), 10_000);
      const saved = await withTimeout(rendered.saveAsync({ format: SaveFormat.JPEG, compress: 0.8 }), 10_000);
      setStep({ name: 'preview', uri: saved.uri });
    } catch {
      setStep({ name: 'problem', kind: 'capture_failed', phase: 'selfie' });
    } finally {
      deleteFile(original);
      setCapturing(false);
    }
  };

  const submitSelfie = async (uri: string) => {
    const s = session.current!;
    setStep({ name: 'submitting' });
    try {
      const signature = await selfieSignature(s.scanSessionId, uri, user.current!, s.deviceChallenge?.challenge);
      s.deviceChallenge = null; // used; a retry fetches a fresh challenge
      const res = await uploadSelfie(s.scanSessionId, s.nonce, uri, signature);
      session.current = null;
      deleteFile(uri);
      refresh().catch(() => {});
      setStep({ name: 'done', result: res });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'selfie_invalid') {
        deleteFile(uri);
        setCameraReady(false);
        return setStep({ name: 'selfie', notice: errorText(t, e) });
      }
      deleteFile(uri);
      session.current = null;
      setStep({ name: 'failed', error: e });
    }
  };

  const submitException = async (category: string, note: string) => {
    const s = session.current!;
    setStep({ name: 'submitting' });
    try {
      const challenge = s.deviceChallenge?.challenge;
      s.deviceChallenge = null;
      const res = await attendancePost<Result>(`/scan/${s.scanSessionId}/exception`, { category, note }, user.current!, { 'X-Scan-Nonce': s.nonce }, challenge);
      session.current = null;
      setStep({ name: 'done', result: res });
    } catch (e) {
      session.current = null;
      setStep({ name: 'failed', error: e });
    }
  };

  const timer = session.current ? (
    <Txt small muted center>
      {t('scan.timeLeft', { s: secondsLeft })}
    </Txt>
  ) : null;

  // ---------- Camera permission (needed for both QR and selfie) ----------
  if (!permission) return <Shell><Loading /></Shell>;
  if (!permission.granted && (step.name === 'qr' || step.name === 'selfie')) {
    return (
      <Shell>
        <H1>{t('mobile.cameraPermissionTitle')}</H1>
        <Txt>{permission.canAskAgain ? t('mobile.cameraPermissionBody') : t('mobile.cameraBlockedBody')}</Txt>
        {permission.canAskAgain ? <Button title={t('mobile.allowCamera')} onPress={requestPermission} /> : <Button title={t('mobile.openSettings')} onPress={() => Linking.openSettings()} />}
        {step.name === 'selfie' && session.current?.exceptionsAllowed ? <ExceptionForm onSubmit={(note) => submitException('camera_denied', note)} /> : null}
        {step.name === 'qr' ? <Txt small muted>{t('camera.qrNeedsCamera')}</Txt> : null}
        {timer}
        <Button kind="ghost" title={t('common.cancel')} onPress={cancel} />
      </Shell>
    );
  }

  switch (step.name) {
    case 'qr':
      return (
        <View style={{ flex: 1, backgroundColor: '#000' }}>
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={onBarcode}
            onMountError={() => setStep({ name: 'problem', kind: 'camera_unavailable', phase: 'qr' })}
          />
          <SafeAreaView style={styles.overlay} pointerEvents="box-none">
            <View style={styles.overlayTop}>
              <Txt center bold color="#fff" style={{ fontSize: 20 }}>
                {t('scan.step1')}
              </Txt>
              <Txt center color="#eee">
                {t('mobile.aimAtCode')}
              </Txt>
              {locationNote ? (
                <Txt center small color="#ddd">
                  {locationNote}
                </Txt>
              ) : null}
            </View>
            <View style={styles.qrGuide} accessible={false} />
            <View style={{ padding: 16 }}>
              <Button kind="secondary" title={t('common.cancel')} onPress={cancel} />
            </View>
          </SafeAreaView>
        </View>
      );

    case 'checking':
      return <Shell><Loading label={t('scan.checkingCode')} /></Shell>;

    case 'reauth':
      return <Reauth onDone={() => startScan(step.qr)} onCancel={cancel} />;

    case 'confirm': {
      const s = session.current!;
      return (
        <Shell>
          <H1>{t('scan.step2')}</H1>
          <Card>
            <Txt bold color={c.primary} style={{ fontSize: 26, lineHeight: 32 }}>
              {t(`event.${s.eventType}`)}
            </Txt>
            <Txt>{s.branchName}</Txt>
            {s.openShiftSince ? <Txt muted>{t('scan.inSince', { time: fmtTime(s.openShiftSince) })}</Txt> : null}
          </Card>
          {s.selfieRequired ? (
            <>
              <Txt>{t('scan.selfieExplain')}</Txt>
              <Button big title={t('scan.takeSelfie')} onPress={() => { setCameraReady(false); setStep({ name: 'selfie' }); }} />
            </>
          ) : (
            <>
              <Txt>{t('scan.exemptExplain')}</Txt>
              <Button big title={t('scan.submitWithoutPhoto')} onPress={() => submitException('standing_exemption', '')} />
            </>
          )}
          {timer}
          <Button kind="ghost" title={t('common.cancel')} onPress={cancel} />
        </Shell>
      );
    }

    case 'selfie':
      return (
        <View style={{ flex: 1, backgroundColor: '#000' }}>
          <CameraView
            ref={camera}
            style={StyleSheet.absoluteFill}
            facing="front"
            onCameraReady={() => setCameraReady(true)}
            onMountError={() => setStep({ name: 'problem', kind: 'camera_unavailable', phase: 'selfie' })}
          />
          <SafeAreaView style={styles.overlay} pointerEvents="box-none">
            <View style={styles.overlayTop}>
              <Txt center bold color="#fff" style={{ fontSize: 20 }}>
                {t('scan.step3')}
              </Txt>
              <Txt center color="#eee">
                {t('scan.faceHint')}
              </Txt>
              {step.notice ? <Notice tone="bad">{step.notice}</Notice> : null}
            </View>
            <View style={styles.faceGuide} accessible={false} />
            <View style={{ padding: 16, gap: 10 }}>
              <Button big title={capturing ? t('mobile.preparing') : t('scan.capture')} onPress={capture} disabled={!cameraReady} loading={capturing} />
              <Txt small center color="#ddd">
                {t('scan.timeLeft', { s: secondsLeft })}
              </Txt>
              <Button kind="secondary" title={t('common.cancel')} onPress={cancel} disabled={capturing} />
            </View>
          </SafeAreaView>
        </View>
      );

    case 'preview':
      return (
        <Shell>
          <H1>{t('scan.step4')}</H1>
          <Image source={{ uri: step.uri }} style={styles.preview} accessibilityLabel={t('scan.previewAlt')} />
          <Row style={{ justifyContent: 'center' }}>
            <Button
              kind="secondary"
              title={t('scan.retake')}
              onPress={() => {
                deleteFile(step.uri);
                setCameraReady(false);
                setStep({ name: 'selfie' });
              }}
            />
            <Button title={t('scan.usePhoto')} onPress={() => submitSelfie(step.uri)} />
          </Row>
          {timer}
        </Shell>
      );

    case 'submitting':
      return <Shell><Loading label={t('scan.submitting')} /></Shell>;

    case 'problem':
      return (
        <Shell>
          <H1>{t(`camera.${step.kind}.title`)}</H1>
          <Notice tone="warn">{t(`camera.${step.kind}.body`)}</Notice>
          <Button kind="secondary" title={t('common.retry')} onPress={() => (step.phase === 'qr' ? rescan() : (setCameraReady(false), setStep({ name: 'selfie' })))} />
          {step.phase === 'selfie' && session.current?.exceptionsAllowed ? (
            <ExceptionForm onSubmit={(note) => submitException(step.kind, note)} />
          ) : (
            <Txt small muted>
              {step.phase === 'qr' ? t('camera.qrNeedsCamera') : t('camera.noException')}
            </Txt>
          )}
          {timer}
          <Button kind="ghost" title={t('common.cancel')} onPress={cancel} />
        </Shell>
      );

    case 'done': {
      const r = step.result;
      const ok = r.result === 'recorded';
      const tone = ok ? { fg: c.ok, bg: c.okSoft } : { fg: c.warn, bg: c.warnSoft };
      return (
        <Shell>
          <View style={[styles.result, { backgroundColor: tone.bg }]} accessibilityLiveRegion="polite">
            <View style={[styles.resultIcon, { backgroundColor: tone.fg }]}>
              <Txt center bold color="#fff" style={{ fontSize: 34, lineHeight: 40 }}>
                {ok ? '✓' : '…'}
              </Txt>
            </View>
            <Txt center bold style={{ fontSize: 22, lineHeight: 28 }}>
              {ok ? t(`result.recorded.${r.eventType}`) : t('result.pending.title')}
            </Txt>
            <Txt center bold>
              {fmtTime(r.serverTime)} · {r.branchName}
            </Txt>
            {r.lateMinutes ? <Badge label={t('home.lateBy', { n: r.lateMinutes })} tone="bad" /> : null}
            {r.earlyLeaveMinutes ? <Badge label={t('shift.earlyLeave', { n: r.earlyLeaveMinutes })} tone="warn" /> : null}
            {!ok ? <Txt center>{t('result.pending.body')}</Txt> : null}
            {!ok
              ? r.reviewReasons
                  .filter((f) => FLAGS.includes(f))
                  .map((f) => (
                    <Txt key={f} center small>
                      • {t(`flag.${f}`)}
                    </Txt>
                  ))
              : null}
            {r.verificationStatus === 'exception' ? (
              <Txt center small>
                {t('result.exceptionNote')}
              </Txt>
            ) : null}
          </View>
          <Button title={t('common.done')} onPress={() => router.back()} />
        </Shell>
      );
    }

    case 'failed': {
      const e = step.error as any;
      const code = e?.code ?? 'generic';
      const detail =
        code === 'repeated_scan' && e.extra?.lastEventAt
          ? t('error.repeated_scan_detail', { event: t(`event.${e.extra.lastEventType}`), time: fmtTime(e.extra.lastEventAt), next: fmtTime(e.extra.nextAllowedAt) })
          : errorText(t, e);
      return (
        <Shell>
          <View style={[styles.result, { backgroundColor: c.badSoft }]} accessibilityRole="alert">
            <View style={[styles.resultIcon, { backgroundColor: c.bad }]}>
              <Txt center bold color="#fff" style={{ fontSize: 34, lineHeight: 40 }}>
                !
              </Txt>
            </View>
            <Txt center bold style={{ fontSize: 22, lineHeight: 28 }}>
              {t('result.rejected.title')}
            </Txt>
            <Txt center>{detail}</Txt>
            <Txt center small muted>
              {t('result.rejected.nothingRecorded')}
            </Txt>
          </View>
          {RETRYABLE.includes(code) ? <Button title={t('scan.scanAgain')} onPress={rescan} /> : null}
          <Button kind="secondary" title={t('common.done')} onPress={() => router.back()} />
          <Button kind="ghost" title={t('home.reportProblem')} onPress={() => router.replace('/help')} />
        </Shell>
      );
    }
  }
}

function Shell({ children }: { children: React.ReactNode }) {
  const c = useColors();
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }}>
      <KeyboardShift>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, padding: 16, gap: 14, justifyContent: 'center' }}>
          {children}
        </ScrollView>
      </KeyboardShift>
    </SafeAreaView>
  );
}

function ExceptionForm({ onSubmit }: { onSubmit: (note: string) => void }) {
  const { t } = useI18n();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <Card>
      <Txt bold>{t('camera.exceptionTitle')}</Txt>
      <Txt small muted>
        {t('camera.exceptionExplain')}
      </Txt>
      <Field label={t('camera.exceptionNote')} value={note} onChangeText={setNote} multiline maxLength={500} />
      {error ? <Notice tone="bad">{error}</Notice> : null}
      <Button
        title={t('camera.exceptionSubmit')}
        onPress={() => {
          if (note.trim().length < 5) return setError(t('form.minLength', { field: t('camera.exceptionNote'), n: 5 }));
          onSubmit(note.trim());
        }}
      />
    </Card>
  );
}

function Reauth({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const { t } = useI18n();
  const { me, reauth } = useSession();
  const [pw, setPw] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await reauth(pw, code);
      onDone();
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell>
      <H1>{t('reauth.title')}</H1>
      <Txt muted>{t('reauth.intro')}</Txt>
      <Field label={t('login.password')} value={pw} onChangeText={setPw} secureTextEntry textContentType="password" />
      {me?.user.mfaEnabled ? <Field label={t('mfa.code')} value={code} onChangeText={setCode} keyboardType="number-pad" maxLength={6} /> : null}
      {error ? <Notice tone="bad">{error}</Notice> : null}
      <Button title={t('reauth.confirm')} onPress={submit} loading={busy} />
      <Button kind="ghost" title={t('common.cancel')} onPress={onCancel} />
    </Shell>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'space-between' },
  overlayTop: { padding: 20, gap: 6, backgroundColor: 'rgba(0,0,0,0.45)' },
  qrGuide: { alignSelf: 'center', width: 250, height: 250, borderWidth: 4, borderColor: 'rgba(255,255,255,0.9)', borderRadius: 20 },
  faceGuide: { alignSelf: 'center', width: 230, height: 300, borderWidth: 3, borderStyle: 'dashed', borderColor: 'rgba(255,255,255,0.85)', borderRadius: 150 },
  preview: { width: '100%', aspectRatio: 3 / 4, borderRadius: 14, backgroundColor: '#222' },
  result: { borderRadius: 16, padding: 24, gap: 10, alignItems: 'center' },
  resultIcon: { width: 72, height: 72, borderRadius: 36, alignItems: 'center', justifyContent: 'center' },
});
