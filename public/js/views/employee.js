import { api, ApiError, get, post, qs } from '../api.js';
import { captureFrame, classifyCameraError, openCamera, scanQrLoop, stopCamera } from '../camera.js';
import { attendancePost, attendanceUpload, ensureDevice, requestReplacement } from '../devicekey.js';
import { t } from '../i18n.js';
import { link, navigate, state } from '../state.js';
import {
  addDays,
  badge,
  dateRangeControls,
  empty,
  errorMessage,
  fmtDate,
  fmtDateTime,
  fmtMinutes,
  fmtTime,
  formModal,
  h,
  load,
  mount,
  spinner,
  statusBadge,
  todayIn,
  toast,
} from '../ui.js';
import { passwordChange, reauthPrompt } from './login.js';

// ---------- Home ----------

export async function home() {
  const s = await get('/me/status');
  const clockedIn = s.status === 'clocked_in';
  const today = s.today;
  const notice = !state.me.user.noticeAcknowledged
    ? h('div', { class: 'alert alert-info' }, h('p', null, t('home.noticeFirst')), link('/app/privacy', t('home.readNotice'), { class: 'btn btn-secondary' }))
    : null;
  return h(
    'div',
    { class: 'stack' },
    h('h1', null, t('home.greeting', { name: state.me.user.fullName.split(' ')[0] })),
    notice,
    h(
      'section',
      { class: `status-card ${clockedIn ? 'is-in' : 'is-out'}`, 'aria-live': 'polite' },
      h('div', { class: 'status-label' }, clockedIn ? t('home.clockedIn') : t('home.clockedOut')),
      clockedIn ? h('div', { class: 'status-detail' }, t('home.since', { time: fmtTime(s.openShift.since), branch: s.openShift.branchName || '' })) : null,
      !clockedIn && s.lastEvent ? h('div', { class: 'status-detail' }, t('home.lastEvent', { event: t(`event.${s.lastEvent.eventType}`), time: fmtDateTime(s.lastEvent.serverTime) })) : null,
      h('button', { class: 'btn btn-primary btn-xl', onclick: () => navigate('/app/scan') }, clockedIn ? t('home.scanOut') : t('home.scanIn')),
    ),
    s.pendingReviews ? h('div', { class: 'alert alert-warn' }, t('home.pendingReviews', { n: s.pendingReviews })) : null,
    h(
      'section',
      { class: 'card' },
      h('h2', null, t('home.today')),
      today.scheduled.length
        ? h('p', null, t('home.scheduled', { list: today.scheduled.map((x) => `${fmtTime(x.start)}–${fmtTime(x.end)}`).join(', ') }))
        : h('p', { class: 'muted' }, t(`home.noShift.${today.status === 'holiday' ? 'holiday' : 'off'}`)),
      h('div', { class: 'row' }, statusBadge(today.status), today.workedMinutes ? h('span', null, t('home.worked', { time: fmtMinutes(today.workedMinutes) })) : null, today.lateMinutes ? badge(t('home.lateBy', { n: today.lateMinutes }), 'warn') : null),
    ),
    h('div', { class: 'quick-links' }, link('/app/history', t('nav.history'), { class: 'btn btn-secondary' }), link('/app/help', t('home.reportProblem'), { class: 'btn btn-secondary' })),
  );
}

// ---------- Scan + selfie flow ----------

const FLAG_KEYS = ['untrusted_device', 'unsigned_device', 'other_branch', 'outside_schedule', 'location_outside', 'location_low_accuracy', 'location_unavailable', 'implausible_travel', 'recent_failed_scans', 'location_mocked'];

export async function scan() {
  if (!state.me.user.noticeAcknowledged) {
    navigate('/app/privacy?next=scan', true);
    return null;
  }
  const status = await get('/me/status');
  const root = h('div', { class: 'scan' });
  let stream = null;
  let stopLoop = null;
  let countdownTimer = null;
  let scanSession = null;
  let location = null;
  let locationPromise = null;
  let capturedBlob = null;
  let previewUrl = null;

  const cleanup = () => {
    stopLoop?.();
    stopLoop = null;
    stopCamera(stream);
    stream = null;
    clearInterval(countdownTimer);
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  };
  state.cleanup = () => {
    cleanup();
    if (scanSession) post(`/scan/${scanSession.scanSessionId}/cancel`).catch(() => {});
  };

  const scanHeaders = () => ({ 'X-Scan-Nonce': scanSession.nonce });
  const title = (text) => h('h1', { class: 'scan-title' }, text);
  const backBtn = () => h('button', { class: 'btn btn-ghost', onclick: () => navigate('/app') }, t('common.back'));

  function startLocation() {
    if (!status.locationCheck || !navigator.geolocation) return;
    locationPromise = new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          location = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy };
          resolve();
        },
        () => resolve(),
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 },
      );
    });
  }

  // Step 1: scan the workplace QR code with the rear camera
  async function stepQr() {
    cleanup();
    scanSession = null;
    const video = h('video', { class: 'camera', autoplay: true, muted: true, playsinline: true, 'aria-label': t('scan.qrCameraLabel') });
    mount(
      root,
      title(t('scan.step1')),
      h('p', { class: 'muted' }, t('scan.pointAtCode')),
      status.locationCheck ? h('p', { class: 'small muted' }, t('scan.locationNotice')) : null,
      h('div', { class: 'camera-frame' }, video, h('div', { class: 'qr-guide', 'aria-hidden': 'true' })),
      h('div', { class: 'row center' }, backBtn()),
    );
    startLocation();
    try {
      stream = await openCamera(video, 'environment');
    } catch (e) {
      return stepCameraProblem(classifyCameraError(e), 'qr');
    }
    stopLoop = scanQrLoop(video, (value) => {
      stopCamera(stream);
      stream = null;
      submitQr(value);
    });
  }

  async function submitQr(value) {
    mount(root, spinner(t('scan.checkingCode')));
    if (locationPromise) await Promise.race([locationPromise, new Promise((r) => setTimeout(r, 4000))]);
    try {
      scanSession = await attendancePost('/scan/start', { qr: value, location: location || undefined }, state.me.user);
      stepConfirm();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'reauth_required') {
        if (await reauthPrompt()) return submitQr(value);
      }
      stepResult({ error: e });
    }
  }

  function countdown(el) {
    const end = Date.now() + scanSession.expiresInSeconds * 1000;
    const tick = () => {
      const left = Math.max(0, Math.round((end - Date.now()) / 1000));
      el.textContent = t('scan.timeLeft', { s: left });
      if (left <= 0) {
        clearInterval(countdownTimer);
        stepResult({ error: new ApiError(410, 'scan_session_expired') });
      }
    };
    tick();
    clearInterval(countdownTimer);
    countdownTimer = setInterval(tick, 1000);
  }

  // Step 2: confirm what will be recorded
  function stepConfirm() {
    const timer = h('p', { class: 'small muted', 'aria-live': 'off' });
    const action = t(`event.${scanSession.eventType}`);
    mount(
      root,
      title(t('scan.step2')),
      h('div', { class: 'card confirm' }, h('div', { class: 'confirm-event' }, action), h('div', null, scanSession.branchName), scanSession.openShiftSince ? h('div', { class: 'muted' }, t('scan.inSince', { time: fmtTime(scanSession.openShiftSince) })) : null),
      scanSession.selfieRequired
        ? [h('p', null, t('scan.selfieExplain')), h('button', { class: 'btn btn-primary btn-xl', onclick: stepSelfie }, t('scan.takeSelfie'))]
        : [h('p', null, t('scan.exemptExplain')), h('button', { class: 'btn btn-primary btn-xl', onclick: () => submitException('standing_exemption', '') }, t('scan.submitWithoutPhoto'))],
      timer,
      h('div', { class: 'row center' }, h('button', { class: 'btn btn-ghost', onclick: cancel }, t('common.cancel'))),
    );
    countdown(timer);
  }

  async function cancel() {
    if (scanSession) await post(`/scan/${scanSession.scanSessionId}/cancel`).catch(() => {});
    scanSession = null;
    cleanup();
    navigate('/app');
  }

  // Step 3: live selfie with the front camera (no file upload)
  async function stepSelfie() {
    stopCamera(stream);
    const video = h('video', { class: 'camera mirror', autoplay: true, muted: true, playsinline: true, 'aria-label': t('scan.selfieCameraLabel') });
    const shutter = h('button', { class: 'btn btn-primary btn-xl', disabled: true }, t('scan.capture'));
    const timer = h('p', { class: 'small muted' });
    mount(root, title(t('scan.step3')), h('p', { class: 'muted' }, t('scan.faceHint')), h('div', { class: 'camera-frame selfie' }, video, h('div', { class: 'face-guide', 'aria-hidden': 'true' })), shutter, timer, h('div', { class: 'row center' }, h('button', { class: 'btn btn-ghost', onclick: cancel }, t('common.cancel'))));
    countdown(timer);
    try {
      stream = await openCamera(video, 'user');
    } catch (e) {
      return stepCameraProblem(classifyCameraError(e), 'selfie');
    }
    shutter.disabled = false;
    shutter.addEventListener('click', async () => {
      shutter.disabled = true;
      try {
        capturedBlob = await captureFrame(video);
        stopCamera(stream);
        stream = null;
        stepPreview();
      } catch (e) {
        stepCameraProblem(classifyCameraError(e), 'selfie');
      }
    });
  }

  function stepPreview() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(capturedBlob);
    const submit = h('button', { class: 'btn btn-primary btn-xl' }, t('scan.usePhoto'));
    const timer = h('p', { class: 'small muted' });
    submit.addEventListener('click', async () => {
      submit.disabled = true;
      mount(root, spinner(t('scan.submitting')));
      try {
        const challenge = scanSession.deviceChallenge?.challenge;
        scanSession.deviceChallenge = null; // used; a retry fetches a fresh one
        const res = await attendanceUpload(`/scan/${scanSession.scanSessionId}/selfie`, capturedBlob, state.me.user, scanHeaders(), challenge);
        scanSession = null;
        stepResult({ res });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'selfie_invalid') {
          toast(errorMessage(e), 'bad');
          return stepSelfie();
        }
        scanSession = null;
        stepResult({ error: e });
      }
    });
    mount(root, title(t('scan.step4')), h('img', { class: 'selfie-preview', src: previewUrl, alt: t('scan.previewAlt') }), h('div', { class: 'row center' }, h('button', { class: 'btn btn-secondary', onclick: stepSelfie }, t('scan.retake')), submit), timer);
    countdown(timer);
  }

  // Camera problems: clear explanation + optional exception path
  function stepCameraProblem(kind, phase) {
    cleanup();
    const canException = phase === 'selfie' && scanSession?.exceptionsAllowed;
    const parts = [
      title(t(`camera.${kind}.title`)),
      h('div', { class: 'alert alert-warn', role: 'alert' }, h('p', null, t(`camera.${kind}.body`)), h('p', { class: 'small' }, t('camera.howToFix'))),
      h('div', { class: 'row center' }, h('button', { class: 'btn btn-secondary', onclick: phase === 'qr' ? stepQr : stepSelfie }, t('common.retry'))),
    ];
    if (canException) {
      const note = h('textarea', { id: 'ex-note', rows: 3, maxlength: 500, required: true });
      const err = h('div', { class: 'form-error', role: 'alert' });
      const form = h(
        'form',
        { class: 'form card' },
        h('h2', null, t('camera.exceptionTitle')),
        h('p', { class: 'small muted' }, t('camera.exceptionExplain')),
        h('div', { class: 'field' }, h('label', { for: 'ex-note' }, t('camera.exceptionNote')), note),
        err,
        h('button', { class: 'btn btn-primary', type: 'submit' }, t('camera.exceptionSubmit')),
      );
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (note.value.trim().length < 5) {
          err.textContent = t('form.minLength', { field: t('camera.exceptionNote'), n: 5 });
          return;
        }
        submitException(kind === 'camera_denied' ? 'camera_denied' : kind === 'capture_failed' ? 'capture_failed' : 'camera_unavailable', note.value.trim());
      });
      parts.push(form);
    } else if (phase === 'selfie') {
      parts.push(h('p', { class: 'muted' }, t('camera.noException')), link('/app/help', t('home.reportProblem'), { class: 'btn btn-secondary' }));
    }
    if (phase === 'qr') parts.push(h('p', { class: 'muted small' }, t('camera.qrNeedsCamera')));
    parts.push(h('div', { class: 'row center' }, h('button', { class: 'btn btn-ghost', onclick: cancel }, t('common.cancel'))));
    mount(root, ...parts);
  }

  async function submitException(category, note) {
    mount(root, spinner(t('scan.submitting')));
    try {
      const challenge = scanSession.deviceChallenge?.challenge;
      scanSession.deviceChallenge = null;
      const res = await attendancePost(`/scan/${scanSession.scanSessionId}/exception`, { category, note }, state.me.user, scanHeaders(), challenge);
      scanSession = null;
      stepResult({ res });
    } catch (e) {
      scanSession = null;
      stepResult({ error: e });
    }
  }
  // Step 5: outcome
  function stepResult({ res, error }) {
    cleanup();
    state.refreshMe?.();
    if (res) {
      const ok = res.result === 'recorded';
      mount(
        root,
        h(
          'div',
          { class: `result ${ok ? 'result-ok' : 'result-warn'}`, role: 'status' },
          h('div', { class: 'result-icon', 'aria-hidden': 'true' }, ok ? '✓' : '…'),
          h('h1', null, ok ? t(`result.recorded.${res.eventType}`) : t('result.pending.title')),
          h('p', { class: 'result-time' }, `${fmtTime(res.serverTime)} · ${res.branchName}`),
          res.lateMinutes ? h('p', { class: 'feed-late' }, t('home.lateBy', { n: res.lateMinutes })) : null,
          res.earlyLeaveMinutes ? h('p', { class: 'feed-late' }, t('shift.earlyLeave', { n: res.earlyLeaveMinutes })) : null,
          !ok ? h('p', null, t('result.pending.body')) : null,
          !ok && res.reviewReasons?.length ? h('ul', { class: 'reasons' }, res.reviewReasons.filter((r) => FLAG_KEYS.includes(r)).map((r) => h('li', null, t(`flag.${r}`)))) : null,
          res.verificationStatus === 'exception' ? h('p', { class: 'small' }, t('result.exceptionNote')) : null,
        ),
        h('div', { class: 'row center' }, h('button', { class: 'btn btn-primary', onclick: () => navigate('/app') }, t('common.done'))),
      );
      return;
    }
    const code = error instanceof ApiError ? error.code : 'generic';
    const retryable = ['qr_expired', 'qr_invalid', 'qr_used', 'qr_reused', 'scan_session_expired', 'state_changed', 'scan_session_mismatch', 'network', 'scan_session_not_found', 'rate_limited'].includes(code);
    let detail = errorMessage(error);
    if (code === 'repeated_scan' && error.extra?.lastEventAt) {
      detail = t('error.repeated_scan_detail', { event: t(`event.${error.extra.lastEventType}`), time: fmtTime(error.extra.lastEventAt), next: fmtTime(error.extra.nextAllowedAt) });
    }
    mount(
      root,
      h('div', { class: 'result result-bad', role: 'alert' }, h('div', { class: 'result-icon', 'aria-hidden': 'true' }, '!'), h('h1', null, t('result.rejected.title')), h('p', null, detail), h('p', { class: 'small muted' }, t('result.rejected.nothingRecorded'))),
      h('div', { class: 'row center' }, retryable ? h('button', { class: 'btn btn-primary', onclick: stepQr }, t('scan.scanAgain')) : null, h('button', { class: 'btn btn-secondary', onclick: () => navigate('/app') }, t('common.done')), link('/app/help', t('home.reportProblem'), { class: 'btn btn-ghost' })),
    );
  }

  const device = await ensureDevice(state.me.user).catch(() => null);
  const blocked = device && device.binding !== 'off' && (device.state !== 'approved' || (!device.available && device.binding === 'required'));
  if (blocked) mount(root, h('h1', { class: 'scan-title' }, t('devicekey.title')), devicePanel(device, () => navigate('/app/scan', true)), h('div', { class: 'row center' }, h('button', { class: 'btn btn-ghost', onclick: () => navigate('/app') }, t('common.back'))));
  else stepQr();
  return root;
}

// ---------- History ----------

export async function history() {
  const tz = state.me.org.timezone;
  let to = todayIn(tz);
  let from = addDays(to, -13);
  const body = h('div');
  const refresh = () =>
    load(body, async () => {
      const [att, ev] = await Promise.all([get(`/me/attendance${qs({ from, to })}`), get(`/me/events${qs({ from, to })}`)]);
      return attendanceView(att, ev.events, false);
    });
  refresh();
  return h(
    'div',
    { class: 'stack' },
    h('h1', null, t('history.title')),
    dateRangeControls(from, to, (f, tt) => {
      from = f;
      to = tt;
      refresh();
    }),
    body,
  );
}

export function summaryCards(s) {
  const card = (label, value, kind = '') => h('div', { class: `stat ${kind}` }, h('div', { class: 'stat-value' }, value), h('div', { class: 'stat-label' }, label));
  return h(
    'div',
    { class: 'stats' },
    card(t('summary.worked'), fmtMinutes(s.workedMinutes)),
    card(t('summary.present'), s.presentDays),
    card(t('summary.late'), s.lateDays, s.lateDays ? 'warn' : ''),
    card(t('summary.absent'), s.absentDays, s.absentDays ? 'bad' : ''),
    card(t('summary.incomplete'), s.incompleteShifts, s.incompleteShifts ? 'bad' : ''),
  );
}

/** Shared by employee history and the admin profile. */
export function attendanceView(att, events, adminMode, actions = {}) {
  const eventsByShift = new Map();
  for (const e of events) {
    if (!eventsByShift.has(e.shiftId)) eventsByShift.set(e.shiftId, []);
    eventsByShift.get(e.shiftId).push(e);
  }
  const days = att.days.filter((d) => d.status !== 'off' || d.shifts.length);
  return h(
    'div',
    { class: 'stack' },
    summaryCards(att.summary),
    days.length
      ? h(
          'ul',
          { class: 'days' },
          days.map((d) =>
            h(
              'li',
              { class: 'day' },
              h('div', { class: 'day-head' }, h('strong', null, fmtDate(d.date)), statusBadge(d.status), d.workedMinutes ? h('span', { class: 'muted' }, fmtMinutes(d.workedMinutes)) : null, d.lateMinutes ? badge(t('home.lateBy', { n: d.lateMinutes }), 'warn') : null, adminMode && actions.addShift && !d.shifts.length && d.status === 'absent' ? h('button', { class: 'btn btn-small btn-ghost', onclick: () => actions.addShift(d.date) }, t('adjust.addShift')) : null),
              d.scheduled.length ? h('div', { class: 'small muted' }, t('day.scheduled', { list: d.scheduled.map((x) => `${fmtTime(x.start)}–${fmtTime(x.end)}`).join(', ') })) : null,
              d.shifts.map((s) => shiftRow(s, eventsByShift.get(s.id) || [], adminMode, actions)),
            ),
          ),
        )
      : empty(t('history.empty')),
  );
}

function shiftRow(s, events, adminMode, actions) {
  const inEv = events.find((e) => e.eventType === 'clock_in');
  const outEv = events.find((e) => e.eventType === 'clock_out');
  const evInfo = (ev, label, time, original) =>
    h(
      'div',
      { class: 'punch' },
      h('span', { class: 'punch-label' }, label),
      h('span', { class: 'punch-time' }, fmtTime(time)),
      original !== undefined && original !== time && original !== null ? h('span', { class: 'small muted strike', title: t('shift.original') }, fmtTime(original)) : null,
      ev ? statusBadge(ev.verificationStatus) : null,
      ev?.review ? h('span', { class: 'small muted' }, t('shift.reviewedBy', { name: ev.review.reviewerName || '', reason: ev.review.reason || '—' })) : null,
      ev?.exceptionCategory ? h('span', { class: 'small muted' }, t(`exception.${ev.exceptionCategory}`)) : null,
      adminMode && ev?.selfieId && actions.viewSelfie ? h('button', { class: 'btn btn-small btn-ghost', onclick: () => actions.viewSelfie(ev) }, t('review.viewPhoto')) : null,
      adminMode && ev && actions.review && !ev.isOwn ? h('button', { class: 'btn btn-small btn-ghost', onclick: () => actions.review(ev) }, t('review.review')) : null,
    );
  return h(
    'div',
    { class: 'shift' },
    evInfo(inEv, t('event.clock_in'), s.clockIn, s.originalClockIn),
    evInfo(outEv, t('event.clock_out'), s.clockOut, s.originalClockOut),
    h(
      'div',
      { class: 'row small' },
      s.status !== 'closed' ? statusBadge(s.status) : null,
      s.outsideSchedule ? badge(t('flag.outside_schedule'), 'warn') : null,
      s.earlyLeaveMinutes ? badge(t('shift.earlyLeave', { n: s.earlyLeaveMinutes }), 'warn') : null,
      s.adjusted ? badge(t('shift.adjusted'), 'info') : null,
      adminMode && actions.adjust ? h('button', { class: 'btn btn-small btn-ghost', onclick: () => actions.adjust(s) }, t('adjust.correct')) : null,
    ),
  );
}

// ---------- Help / exception requests ----------

const REQUEST_CATEGORIES = ['missed_clock_out', 'forgot_scan', 'wrong_time', 'camera_problem', 'accessibility', 'device_replacement', 'other'];

export async function help() {
  const list = h('div');
  const refresh = () =>
    load(list, async () => {
      const { requests } = await get('/me/exceptions');
      if (!requests.length) return empty(t('help.noRequests'));
      return h('ul', { class: 'list' }, requests.map((r) => h('li', { class: 'list-item' }, h('div', { class: 'row' }, h('strong', null, t(`request.${r.category}`)), statusBadge(r.status === 'open' ? 'pending' : r.status)), h('p', null, r.message), r.workDate ? h('div', { class: 'small muted' }, fmtDate(r.workDate)) : null, r.resolutionReason ? h('div', { class: 'small' }, t('help.resolution', { reason: r.resolutionReason, name: r.resolverName || '' })) : null, h('div', { class: 'small muted' }, fmtDateTime(r.createdAt)))));
    });
  refresh();
  const open = () =>
    formModal(
      t('help.newRequest'),
      [
        { name: 'category', label: t('help.category'), type: 'select', required: true, options: REQUEST_CATEGORIES.map((c) => ({ value: c, label: t(`request.${c}`) })) },
        { name: 'workDate', label: t('help.date'), type: 'date', value: todayIn(state.me.org.timezone) },
        { name: 'message', label: t('help.message'), type: 'textarea', required: true, min: 5 },
      ],
      async (v) => {
        await post('/me/exceptions', { category: v.category, workDate: v.workDate || undefined, message: v.message });
        toast(t('help.sent'), 'ok');
        refresh();
      },
      t('help.send'),
    );
  return h('div', { class: 'stack' }, h('h1', null, t('help.title')), h('p', null, t('help.intro')), h('button', { class: 'btn btn-primary', onclick: open }, t('help.newRequest')), h('h2', null, t('help.myRequests')), list, h('p', null, link('/app/privacy', t('help.privacyLink'))));
}

// ---------- Privacy notice ----------

export async function privacy() {
  const org = state.me.org;
  const acked = state.me.user.noticeAcknowledged;
  const next = new URLSearchParams(location.search).get('next');
  const btn = h(
    'button',
    {
      class: 'btn btn-primary',
      onclick: async () => {
        await post('/me/notice-ack');
        await state.refreshMe();
        navigate(next === 'scan' ? '/app/scan' : '/app', true);
      },
    },
    t('privacy.acknowledge'),
  );
  return h(
    'article',
    { class: 'stack prose' },
    h('h1', null, t('privacy.title')),
    h('p', null, t('privacy.why')),
    h('h2', null, t('privacy.whatTitle')),
    h('ul', null, h('li', null, t('privacy.what1')), h('li', null, t('privacy.what2')), h('li', null, t('privacy.what3'))),
    h('h2', null, t('privacy.whoTitle')),
    h('p', null, t('privacy.who')),
    h('h2', null, t('privacy.howLongTitle')),
    h('p', null, t('privacy.howLong', { days: org.selfieRetentionDays })),
    h('h2', null, t('privacy.notTitle')),
    h('p', null, t('privacy.not')),
    h('h2', null, t('privacy.limitsTitle')),
    h('p', null, t('privacy.limits')),
    h('h2', null, t('privacy.helpTitle')),
    h('p', null, org.allowSelfieExceptions ? t('privacy.helpWithException') : t('privacy.help')),
    acked ? h('p', { class: 'muted' }, t('privacy.alreadyAcked')) : btn,
  );
}

// ---------- Account ----------

export async function account() {
  const devices = h('div');
  load(devices, async () => {
    const { devices: list } = await get('/me/devices');
    if (!list.length) return empty(t('common.none'));
    return h('ul', { class: 'list' }, list.map((d) => h('li', { class: 'list-item row' }, h('span', null, d.label), statusBadge(d.status), d.current ? badge(t('account.thisDevice'), 'info') : null, h('span', { class: 'small muted' }, t('account.lastSeen', { time: fmtDateTime(d.last_seen_at) })))));
  });
  return h(
    'div',
    { class: 'stack' },
    h('h1', null, t('account.title')),
    h('section', { class: 'card' }, h('h2', null, t('password.title')), passwordChange(false)),
    h('section', { class: 'card' }, h('h2', null, t('account.devices')), h('p', { class: 'small muted' }, t('account.devicesExplain')), devices),
    h(
      'section',
      { class: 'card' },
      h('h2', null, t('account.sessions')),
      h(
        'button',
        {
          class: 'btn btn-secondary',
          onclick: async () => {
            await post('/auth/logout-all');
            state.me = null;
            navigate('/login', true);
          },
        },
        t('account.signOutEverywhere'),
      ),
    ),
  );
}

/** Explains why this browser/phone can't clock in, with a replacement request where it applies. */
export function devicePanel(device, onChange) {
  if (!device.available) return h('div', { class: 'alert alert-warn', role: 'alert' }, t('devicekey.unavailable'));
  if (device.state === 'pending') return h('div', { class: 'alert alert-info', role: 'status' }, t('devicekey.pending'));
  if (device.state === 'revoked') return h('div', { class: 'alert alert-bad', role: 'alert' }, t('devicekey.revoked'));
  const message = device.state === 'rejected' ? t('devicekey.rejected') : device.state === 'no_active_device' ? t('devicekey.noActive') : t('devicekey.otherDevice');
  const reasonEl = h('textarea', { id: 'dev-reason', rows: 3, maxlength: 500, required: true });
  const err = h('div', { class: 'form-error', role: 'alert' });
  const form = h(
    'form',
    { class: 'form card' },
    h('div', { class: device.state === 'rejected' ? 'alert alert-bad' : 'alert alert-warn' }, message),
    device.state === 'rejected' && device.rejectionReason ? h('p', { class: 'small muted' }, t('devicekey.rejectedReason', { reason: device.rejectionReason })) : null,
    h('div', { class: 'field' }, h('label', { for: 'dev-reason' }, t('devicekey.reasonLabel')), reasonEl),
    err,
    h('button', { class: 'btn btn-primary', type: 'submit' }, t('devicekey.requestReplacement')),
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (reasonEl.value.trim().length < 5) {
      err.textContent = t('form.minLength', { field: t('devicekey.reasonLabel'), n: 5 });
      return;
    }
    try {
      await requestReplacement(state.me.user, reasonEl.value.trim());
      toast(t('devicekey.requestSent'), 'ok');
      onChange();
    } catch (ex) {
      err.textContent = errorMessage(ex);
    }
  });
  return form;
}
