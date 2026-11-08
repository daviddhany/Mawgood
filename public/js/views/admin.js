import { api, get, post, qs } from '../api.js';
import { t } from '../i18n.js';
import { isSuper, link, state } from '../state.js';
import {
  addDays,
  badge,
  dateRangeControls,
  empty,
  errorMessage,
  fmtDate,
  fmtDateTime,
  fmtTime,
  formModal,
  h,
  load,
  localInputToMs,
  modal,
  mount,
  msToLocalInput,
  statusBadge,
  table,
  todayIn,
  toast,
} from '../ui.js';
import { deviceHistory } from './devices.js';
import { attendanceView } from './employee.js';
import { superProfileTools } from './super.js';

const FLAG_KEYS = ['untrusted_device', 'unsigned_device', 'other_branch', 'outside_schedule', 'location_outside', 'location_low_accuracy', 'location_unavailable', 'implausible_travel', 'recent_failed_scans', 'location_mocked'];

function personLink(id, name) {
  return link(`/admin/people/${id}`, name);
}

// ---------- Attendance feed (name, time and photo side by side) ----------

function initials(name) {
  return (name || '?')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0])
    .join('')
    .toUpperCase();
}

/** One scan: photo + name + time, no click needed. Each photo load is audited on the server. */
export function feedCard(e, onChanged) {
  const photo = e.selfieId
    ? h('img', { class: 'feed-photo', src: `/api/admin/selfies/${e.selfieId}`, alt: `${e.employeeName} · ${fmtTime(e.serverTime)}`, loading: 'lazy', decoding: 'async' })
    : h('div', { class: 'feed-photo feed-photo-empty', 'aria-hidden': 'true' }, h('span', null, initials(e.employeeName)), h('small', null, e.hasSelfie ? t('feed.photoHidden') : t('feed.noPhoto')));
  const isIn = e.eventType === 'clock_in';
  const rejected = e.verificationStatus === 'rejected';
  const flags = e.riskFlags.filter((f) => FLAG_KEYS.includes(f));
  return h(
    'li',
    { class: `feed-card ${rejected ? 'is-rejected' : ''}`, dataset: { id: e.id } },
    photo,
    h(
      'div',
      { class: 'feed-body' },
      h('div', { class: 'feed-name' }, personLink(e.userId, e.employeeName)),
      h('div', { class: 'feed-meta' }, [e.employeeNumber, e.department, e.branchName].filter(Boolean).join(' · ')),
      h('div', { class: 'feed-when' }, h('span', { class: `feed-type ${isIn ? 'in' : 'out'}` }, t(`event.${e.eventType}`)), h('span', { class: 'feed-time' }, fmtTime(e.serverTime)), e.lateMinutes ? h('span', { class: 'feed-late' }, t('home.lateBy', { n: e.lateMinutes })) : null, e.earlyLeaveMinutes ? h('span', { class: 'feed-late' }, t('shift.earlyLeave', { n: e.earlyLeaveMinutes })) : null),
      rejected ? badge(t('feed.rejected'), 'bad') : null,
      e.exceptionCategory ? h('div', { class: 'small muted' }, `${t(`exception.${e.exceptionCategory}`)}${e.exceptionNote ? ': ' + e.exceptionNote : ''}`) : null,
      flags.length ? h('div', { class: 'flags' }, flags.map((f) => badge(t(`flag.${f}`), 'warn'))) : null,
      !rejected && !e.isOwn
        ? h(
            'button',
            {
              class: 'btn btn-small btn-ghost feed-reject',
              onclick: () =>
                formModal(t('feed.rejectTitle'), [{ name: 'reason', label: t('common.reason'), type: 'textarea', required: true, min: 5, hint: t('feed.rejectHint') }], async (v) => {
                  await post(`/admin/events/${e.id}/review`, { decision: 'rejected', reason: v.reason });
                  toast(t('review.saved'), 'ok');
                  onChanged?.();
                }),
            },
            t('feed.reject'),
          )
        : null,
    ),
  );
}

export async function attendanceFeed() {
  const today = todayIn(state.me.org.timezone);
  let date = today;
  let newest = 0;
  const list = h('ul', { class: 'feed' });
  const count = h('span', { class: 'muted small' });
  const live = h('span', { class: 'live-dot', hidden: true }, t('feed.live'));
  const body = h('div');
  let total = 0;

  const loadAll = () =>
    load(body, async () => {
      const data = await get(`/admin/feed${qs({ date })}`);
      total = data.items.length;
      newest = data.items.reduce((m, i) => Math.max(m, i.serverTime), 0);
      count.textContent = t('feed.count', { n: total });
      mount(list, data.items.map((e) => feedCard(e, loadAll)));
      return data.items.length ? list : empty(t('feed.empty'));
    });

  // While viewing today, quietly add new scans to the top without reloading existing photos.
  const timer = setInterval(async () => {
    if (date !== today || document.hidden) return;
    try {
      const data = await get(`/admin/feed${qs({ date, after: newest || undefined })}`);
      if (!data.items.length) return;
      if (!total) return loadAll();
      newest = data.items.reduce((m, i) => Math.max(m, i.serverTime), newest);
      total += data.items.length;
      count.textContent = t('feed.count', { n: total });
      list.prepend(...data.items.map((e) => feedCard(e, loadAll)));
    } catch {
      /* next tick retries */
    }
  }, 15000);
  state.cleanup = () => clearInterval(timer);

  const picker = h('input', { type: 'date', value: date, max: today, 'aria-label': t('help.date') });
  picker.addEventListener('change', () => {
    date = picker.value || today;
    live.hidden = date !== today;
    loadAll();
  });
  live.hidden = false;
  loadAll();
  return h('div', { class: 'stack' }, h('div', { class: 'page-head' }, h('h1', null, t('feed.title')), h('div', { class: 'row' }, live, count, picker)), h('p', { class: 'muted' }, t('feed.intro')), body);
}

// ---------- Dashboard ----------

export async function dashboard() {
  const d = await get('/admin/dashboard');
  const c = d.counts;
  const stat = (label, value, kind, href) => {
    const inner = [h('div', { class: 'stat-value' }, value), h('div', { class: 'stat-label' }, label)];
    if (!href) return h('div', { class: `stat ${kind || ''}` }, ...inner);
    const a = link(href, '', { class: `stat stat-link ${kind || ''}` });
    a.append(...inner);
    return a;
  };
  const latest = h('div');
  load(latest, async () => {
    const feed = await get('/admin/feed');
    if (!feed.items.length) return empty(t('feed.empty'));
    return h('ul', { class: 'feed feed-compact' }, feed.items.slice(0, 6).map((e) => feedCard(e)));
  });
  const peopleList = (rows, extra) =>
    rows.length ? h('ul', { class: 'mini-list' }, rows.slice(0, 12).map((r) => h('li', null, personLink(r.id, r.fullName), h('span', { class: 'muted small' }, extra(r))))) : empty(t('common.none'));
  return h(
    'div',
    { class: 'stack' },
    h('div', { class: 'page-head' }, h('h1', null, t('dash.title')), h('span', { class: 'muted' }, fmtDate(d.date))),
    h(
      'div',
      { class: 'stats' },
      stat(t('dash.expected'), c.expected),
      stat(t('dash.clockedIn'), c.clockedIn, 'ok'),
      stat(t('dash.late'), c.late, c.late ? 'warn' : ''),
      stat(t('dash.notArrived'), c.notArrived, c.notArrived ? 'warn' : ''),
      stat(t('dash.absent'), c.absent, c.absent ? 'bad' : ''),
      stat(t('dash.missingClockOut'), c.missingClockOut, c.missingClockOut ? 'bad' : ''),
      stat(t('dash.pendingReviews'), c.pendingReviews, c.pendingReviews ? 'warn' : '', '/admin/reviews'),
      stat(t('dash.openExceptions'), c.openExceptions, c.openExceptions ? 'warn' : '', '/admin/exceptions'),
    ),
    h('section', { class: 'card' }, h('div', { class: 'page-head' }, h('h2', null, t('dash.latestScans')), link('/admin/attendance', t('common.viewAll'), { class: 'small' })), latest),
    h(
      'div',
      { class: 'grid' },
      h('section', { class: 'card' }, h('h2', null, t('dash.clockedInNow')), peopleList(d.clockedIn, (r) => t('dash.since', { time: fmtTime(r.since) }))),
      h('section', { class: 'card' }, h('h2', null, t('dash.lateArrivals')), peopleList(d.late, (r) => t('home.lateBy', { n: r.lateMinutes }))),
      h('section', { class: 'card' }, h('h2', null, t('dash.notArrivedYet')), peopleList(d.notArrived, (r) => t('dash.expectedAt', { time: fmtTime(r.scheduledStart) }))),
      h('section', { class: 'card' }, h('h2', null, t('dash.absences')), peopleList(d.absent, (r) => r.department || '')),
      h('section', { class: 'card' }, h('h2', null, t('dash.noClockOut')), peopleList(d.missingClockOut, (r) => `${fmtDate(r.workDate)} · ${fmtTime(r.clockIn)}`)),
      h('section', { class: 'card' }, h('h2', null, t('dash.expectedToday')), peopleList(d.expected, (r) => fmtTime(r.scheduledStart))),
      h(
        'section',
        { class: 'card' },
        h('h2', null, t('dash.recentCorrections')),
        d.corrections.length ? h('ul', { class: 'mini-list' }, d.corrections.map((a) => h('li', null, personLink(a.userId, a.employeeName), h('span', { class: 'small muted' }, `${t(`adjust.kind.${a.kind}`)} · ${a.createdByName} · ${fmtDateTime(a.createdAt)}`)))) : empty(t('common.none')),
        link('/admin/corrections', t('common.viewAll'), { class: 'small' }),
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', null, t('dash.alerts')),
        d.alerts.length ? h('ul', { class: 'mini-list' }, d.alerts.map((a) => h('li', null, statusBadge(a.severity), h('span', null, t(`alert.${a.type}`)), h('span', { class: 'small muted' }, `${a.userName || ''} · ${fmtDateTime(a.createdAt)}`)))) : empty(t('common.none')),
        link('/admin/alerts', t('common.viewAll'), { class: 'small' }),
      ),
    ),
    h('div', { class: 'row' }, exportButton()),
  );
}

function exportButton() {
  return h(
    'button',
    {
      class: 'btn btn-secondary',
      onclick: () =>
        formModal(
          t('export.title'),
          [
            { name: 'from', label: t('common.from'), type: 'date', required: true, value: addDays(todayIn(), -29) },
            { name: 'to', label: t('common.to'), type: 'date', required: true, value: todayIn() },
          ],
          async (v) => download(`/admin/export.csv${qs({ from: v.from, to: v.to })}`, `attendance-summary-${v.from}-${v.to}.csv`),
          t('export.download'),
        ),
    },
    t('export.summary'),
  );
}

async function download(path, filename) {
  const blob = await api('GET', path, undefined, { blob: true });
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ---------- People ----------

export async function people() {
  const lookups = await get('/admin/lookups');
  const q = h('input', { type: 'search', placeholder: t('people.search'), 'aria-label': t('people.search') });
  const status = h('select', { 'aria-label': t('people.status') }, h('option', { value: '' }, t('people.anyStatus')), h('option', { value: 'active' }, t('status.active')), h('option', { value: 'deactivated' }, t('status.deactivated')));
  const branch = h('select', { 'aria-label': t('people.branch') }, h('option', { value: '' }, t('people.anyBranch')), lookups.branches.map((b) => h('option', { value: b.id }, b.name)));
  const dept = h('select', { 'aria-label': t('people.department') }, h('option', { value: '' }, t('people.anyDepartment')), lookups.departments.map((d) => h('option', { value: d.id }, d.name)));
  const results = h('div');
  const refresh = () =>
    load(results, async () => {
      const { users } = await get(`/admin/users${qs({ q: q.value, status: status.value, branchId: branch.value, departmentId: dept.value })}`);
      return table(
        [
          { label: t('people.name'), render: (u) => personLink(u.id, u.fullName) },
          { label: t('people.number'), render: (u) => u.employeeNumber },
          { label: t('people.role'), render: (u) => t(`role.${u.role}`) },
          { label: t('people.department'), render: (u) => u.departmentName || '—' },
          { label: t('people.branch'), render: (u) => u.branchName || '—' },
          { label: t('people.status'), render: (u) => statusBadge(u.status) },
        ],
        users,
        t('people.none'),
      );
    });
  let timer;
  q.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 250);
  });
  for (const s of [status, branch, dept]) s.addEventListener('change', refresh);
  refresh();
  return h(
    'div',
    { class: 'stack' },
    h('div', { class: 'page-head' }, h('h1', null, t('people.title')), superProfileTools.createButton(lookups, refresh)),
    h('div', { class: 'filters' }, q, status, branch, dept),
    results,
  );
}

// ---------- Profile ----------

export async function profile(id) {
  const lookups = await get('/admin/lookups');
  const tz = state.me.org.timezone;
  let to = todayIn(tz);
  let from = addDays(to, -29);
  const head = h('div');
  const body = h('div');
  const side = h('div', { class: 'stack' });

  const actions = {
    viewSelfie: (ev) => viewSelfie(ev.selfieId, ev),
    review: (ev) => reviewDialog(ev, refresh),
    adjust: (shift) => adjustDialog(shift, refresh),
    addShift: (date) => addShiftDialog(id, date, refresh),
  };

  async function refresh() {
    const p = await get(`/admin/users/${id}${qs({ from, to })}`);
    const u = p.user;
    mount(
      head,
      h(
        'div',
        { class: 'profile-head card' },
        h('div', null, h('h1', null, u.fullName), h('div', { class: 'muted' }, `${u.employeeNumber} · ${t(`role.${u.role}`)}`)),
        h(
          'dl',
          { class: 'facts' },
          h('dt', null, t('people.department')),
          h('dd', null, u.departmentName || '—'),
          h('dt', null, t('people.branch')),
          h('dd', null, u.branchName || '—'),
          h('dt', null, t('people.schedule')),
          h('dd', null, u.scheduleName || t('people.flexible')),
          h('dt', null, t('people.status')),
          h('dd', null, statusBadge(u.status)),
          h('dt', null, t('people.email')),
          h('dd', null, u.email),
          u.selfieExempt ? [h('dt', null, t('people.selfieExempt')), h('dd', null, u.selfieExemptReason || '')] : null,
        ),
        h('div', { class: 'row' }, h('button', { class: 'btn btn-secondary', onclick: () => download(`/admin/users/${id}/export.csv${qs({ from, to })}`, `attendance-${u.employeeNumber}-${from}-${to}.csv`) }, t('export.csv')), isSuper() ? superProfileTools.editButtons(u, lookups, refresh) : superProfileTools.manageButtons(u, refresh)),
      ),
    );
    load(body, async () => {
      const [att, ev] = await Promise.all([get(`/admin/users/${id}/attendance${qs({ from, to })}`), get(`/admin/users/${id}/events${qs({ from, to })}`)]);
      const events = ev.events.map((e) => ({ ...e, isOwn: id === state.me.user.id }));
      return attendanceView(att, events, true, id === state.me.user.id ? { viewSelfie: actions.viewSelfie } : actions);
    });
    mount(side);
    side.append(sideSection(t('profile.requests'), async () => {
      const { requests } = await get(`/admin/users/${id}/exceptions`);
      return requests.length ? h('ul', { class: 'mini-list' }, requests.map((r) => h('li', null, h('strong', null, t(`request.${r.category}`)), statusBadge(r.status === 'open' ? 'pending' : r.status), h('div', { class: 'small' }, r.message), r.resolutionReason ? h('div', { class: 'small muted' }, `${r.resolverName}: ${r.resolutionReason}`) : null))) : empty(t('common.none'));
    }));
    side.append(sideSection(t('profile.corrections'), async () => {
      const { adjustments } = await get(`/admin/users/${id}/adjustments`);
      return adjustments.length ? adjustmentsList(adjustments, false) : empty(t('common.none'));
    }));
    if (isSuper()) side.append(sideSection(t('profile.security'), () => superProfileTools.security(id)));
    if (u.role === 'employee') side.append(sideSection(t('devices.history'), () => deviceHistory(id)));
  }

  await refresh();
  return h(
    'div',
    { class: 'stack' },
    link('/admin/people', `← ${t('people.title')}`, { class: 'small' }),
    head,
    dateRangeControls(from, to, (f, tt) => {
      from = f;
      to = tt;
      refresh();
    }),
    h('div', { class: 'profile-grid' }, body, side),
  );
}

function sideSection(title, fn) {
  const content = h('div');
  load(content, fn);
  return h('section', { class: 'card' }, h('h2', null, title), content);
}

export function adjustmentsList(rows, withEmployee) {
  return h(
    'ul',
    { class: 'mini-list' },
    rows.map((a) =>
      h(
        'li',
        null,
        h('div', null, withEmployee ? [personLink(a.userId, a.employeeName), ' · '] : null, h('strong', null, t(`adjust.kind.${a.kind}`)), ' · ', fmtDate(a.workDate)),
        h('div', { class: 'small' }, t('adjust.change', { from: a.originalValue ? fmtDateTime(a.originalValue) : t('adjust.none'), to: a.adjustedValue ? fmtDateTime(a.adjustedValue) : t('adjust.none') })),
        h('div', { class: 'small' }, t('adjust.reasonLabel', { reason: a.reason })),
        h('div', { class: 'small muted' }, t('adjust.by', { name: a.createdByName, time: fmtDateTime(a.createdAt) })),
      ),
    ),
  );
}

// ---------- Selfie viewing (each view is logged on the server) ----------

export async function viewSelfie(selfieId, context) {
  const img = h('img', { class: 'selfie-view', alt: t('review.photoAlt') });
  const status = h('p', { class: 'small muted' }, t('common.loading'));
  const m = modal(t('review.photoTitle'), h('div', { class: 'stack' }, h('p', { class: 'small' }, t('review.photoNotice')), status, img, context ? h('p', { class: 'small muted' }, `${t(`event.${context.eventType}`)} · ${fmtDateTime(context.serverTime)}`) : null, isSuper() ? legalHoldButton(selfieId) : null));
  try {
    const blob = await api('GET', `/admin/selfies/${selfieId}`, undefined, { blob: true });
    const url = URL.createObjectURL(blob);
    img.src = url;
    status.remove();
    m.dialog.addEventListener('close', () => URL.revokeObjectURL(url));
  } catch (e) {
    status.textContent = errorMessage(e);
  }
}

function legalHoldButton(selfieId) {
  return h(
    'button',
    {
      class: 'btn btn-small btn-secondary',
      onclick: () =>
        formModal(
          t('hold.title'),
          [
            { name: 'hold', label: t('hold.place'), type: 'checkbox', value: true },
            { name: 'reason', label: t('common.reason'), type: 'textarea', required: true, min: 5 },
          ],
          async (v) => {
            await post(`/super/selfies/${selfieId}/legal-hold`, { hold: v.hold, reason: v.reason });
            toast(t('hold.saved'), 'ok');
          },
        ),
    },
    t('hold.button'),
  );
}

// ---------- Review queue ----------

export async function reviews() {
  let mode = 'pending';
  const list = h('div');
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const refresh = () =>
    load(list, async () => {
      const data = await get(`/admin/reviews${qs({ status: mode })}`);
      if (!data.items.length) return empty(mode !== 'pending' ? t('common.none') : data.reviewPolicy === 'auto' ? t('review.autoMode') : t('review.emptyPending'));
      return h(
        'ul',
        { class: 'review-list' },
        data.items.map((e) =>
          h(
            'li',
            { class: 'card review-item' },
            h('div', { class: 'row' }, personLink(e.userId, e.employeeName), h('span', { class: 'muted small' }, e.employeeNumber), statusBadge(e.verificationStatus)),
            h('div', null, `${t(`event.${e.eventType}`)} · ${fmtDateTime(e.serverTime)} · ${e.branchName}`),
            e.riskFlags.length ? h('ul', { class: 'flags' }, e.riskFlags.filter((f) => FLAG_KEYS.includes(f)).map((f) => h('li', null, badge(t(`flag.${f}`), 'warn')))) : null,
            e.distanceM !== null && e.distanceM !== undefined ? h('div', { class: 'small muted' }, t('review.distance', { m: e.distanceM })) : null,
            e.exceptionCategory ? h('div', { class: 'small' }, h('strong', null, t(`exception.${e.exceptionCategory}`)), ': ', e.exceptionNote || '') : null,
            !e.hasSelfie && !e.exceptionCategory ? h('div', { class: 'small muted' }, t('review.photoDeleted')) : null,
            h(
              'div',
              { class: 'row' },
              e.selfieId ? h('button', { class: 'btn btn-secondary btn-small', onclick: () => viewSelfie(e.selfieId, e) }, t('review.viewPhoto')) : null,
              e.hasSelfie && !data.canViewSelfies ? h('span', { class: 'small muted' }, t('review.notReviewer')) : null,
              mode === 'pending' && !e.isOwn ? h('button', { class: 'btn btn-primary btn-small', onclick: () => reviewDialog(e, refresh) }, t('review.decide')) : null,
              e.isOwn ? h('span', { class: 'small muted' }, t('review.ownScan')) : null,
            ),
          ),
        ),
      );
    });
  const setMode = (m) => {
    mode = m;
    mount(tabs, ['pending', 'all'].map((k) => h('button', { class: `tab ${mode === k ? 'active' : ''}`, role: 'tab', 'aria-selected': String(mode === k), onclick: () => setMode(k) }, t(`review.tab.${k}`))));
    refresh();
  };
  setMode('pending');
  return h('div', { class: 'stack' }, h('h1', null, t('review.title')), h('p', { class: 'muted' }, t('review.intro')), tabs, list);
}

export function reviewDialog(ev, onDone) {
  formModal(
    t('review.decideTitle'),
    [
      { name: 'decision', label: t('review.decision'), type: 'select', required: true, options: [{ value: 'approved', label: t('review.approve') }, { value: 'rejected', label: t('review.reject') }] },
      { name: 'reason', label: t('common.reason'), type: 'textarea', hint: t('review.reasonHint') },
    ],
    async (v) => {
      await post(`/admin/events/${ev.id}/review`, { decision: v.decision, reason: v.reason || undefined });
      toast(t('review.saved'), 'ok');
      onDone?.();
    },
  );
}

// ---------- Corrections ----------

function adjustDialog(shift, onDone) {
  const fields = [
    { name: 'kind', label: t('adjust.what'), type: 'select', required: true, options: ['set_clock_in', 'set_clock_out', 'void_shift'].map((k) => ({ value: k, label: t(`adjust.kind.${k}`) })) },
    { name: 'value', label: t('adjust.newTime'), type: 'datetime-local', value: msToLocalInput(shift.clockOut ?? shift.clockIn ?? Date.now()), hint: t('adjust.timeHint', { tz: state.me.org.timezone }) },
    { name: 'reason', label: t('common.reason'), type: 'textarea', required: true, min: 5 },
  ];
  formModal(t('adjust.title'), fields, async (v) => {
    await post('/admin/adjustments', { kind: v.kind, shiftId: shift.id, value: v.kind === 'void_shift' ? undefined : localInputToMs(v.value), reason: v.reason });
    toast(t('adjust.saved'), 'ok');
    onDone?.();
  });
}

function addShiftDialog(userId, date, onDone) {
  formModal(
    t('adjust.addShift'),
    [
      { name: 'clockIn', label: t('event.clock_in'), type: 'datetime-local', required: true, value: `${date}T09:00` },
      { name: 'clockOut', label: t('event.clock_out'), type: 'datetime-local', required: true, value: `${date}T17:00` },
      { name: 'reason', label: t('common.reason'), type: 'textarea', required: true, min: 5 },
    ],
    async (v) => {
      await post('/admin/adjustments', { kind: 'add_shift', userId, workDate: date, clockIn: localInputToMs(v.clockIn), clockOut: localInputToMs(v.clockOut), reason: v.reason });
      toast(t('adjust.saved'), 'ok');
      onDone?.();
    },
  );
}

export async function corrections() {
  const { adjustments } = await get('/admin/adjustments');
  return h('div', { class: 'stack' }, h('h1', null, t('nav.corrections')), h('p', { class: 'muted' }, t('adjust.intro')), adjustments.length ? h('section', { class: 'card' }, adjustmentsList(adjustments, true)) : empty(t('common.none')));
}

// ---------- Exception requests ----------

export async function exceptions() {
  let mode = 'open';
  const list = h('div');
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const refresh = () =>
    load(list, async () => {
      const { requests } = await get(`/admin/exceptions${qs({ status: mode === 'all' ? 'all' : undefined })}`);
      if (!requests.length) return empty(t('common.none'));
      return h(
        'ul',
        { class: 'review-list' },
        requests.map((r) =>
          h(
            'li',
            { class: 'card' },
            h('div', { class: 'row' }, personLink(r.userId, r.employeeName), h('strong', null, t(`request.${r.category}`)), statusBadge(r.status === 'open' ? 'pending' : r.status)),
            r.workDate ? h('div', { class: 'small muted' }, fmtDate(r.workDate)) : null,
            h('p', null, r.message),
            h('div', { class: 'small muted' }, fmtDateTime(r.createdAt)),
            r.resolutionReason ? h('div', { class: 'small' }, `${r.resolverName}: ${r.resolutionReason}`) : null,
            r.status === 'open' && r.userId !== state.me.user.id
              ? h(
                  'div',
                  { class: 'row' },
                  link(`/admin/people/${r.userId}`, t('exceptions.openProfile'), { class: 'btn btn-secondary btn-small' }),
                  h(
                    'button',
                    {
                      class: 'btn btn-primary btn-small',
                      onclick: () =>
                        formModal(
                          t('exceptions.resolve'),
                          [
                            { name: 'decision', label: t('review.decision'), type: 'select', options: [{ value: 'approved', label: t('review.approve') }, { value: 'rejected', label: t('review.reject') }] },
                            { name: 'reason', label: t('common.reason'), type: 'textarea', required: true, min: 5, hint: t('exceptions.hint') },
                          ],
                          async (v) => {
                            await post(`/admin/exceptions/${r.id}/resolve`, v);
                            toast(t('review.saved'), 'ok');
                            refresh();
                          },
                        ),
                    },
                    t('exceptions.resolve'),
                  ),
                )
              : null,
          ),
        ),
      );
    });
  const setMode = (m) => {
    mode = m;
    mount(tabs, ['open', 'all'].map((k) => h('button', { class: `tab ${mode === k ? 'active' : ''}`, role: 'tab', 'aria-selected': String(mode === k), onclick: () => setMode(k) }, t(`exceptions.tab.${k}`))));
    refresh();
  };
  setMode('open');
  return h('div', { class: 'stack' }, h('h1', null, t('nav.exceptions')), h('p', { class: 'muted' }, t('exceptions.intro')), tabs, list);
}

// ---------- Security alerts ----------

export async function alerts() {
  const list = h('div');
  const refresh = () =>
    load(list, async () => {
      const { alerts: rows } = await get('/admin/alerts?status=all');
      return table(
        [
          { label: t('alerts.when'), render: (a) => fmtDateTime(a.createdAt) },
          { label: t('alerts.type'), render: (a) => t(`alert.${a.type}`) },
          { label: t('alerts.severity'), render: (a) => statusBadge(a.severity) },
          { label: t('alerts.person'), render: (a) => (a.userId ? personLink(a.userId, a.userName) : '—') },
          {
            label: t('alerts.status'),
            render: (a) =>
              a.status === 'open'
                ? isSuper()
                  ? h('button', { class: 'btn btn-small btn-secondary', onclick: () => formModal(t('alerts.ack'), [{ name: 'note', label: t('alerts.note'), type: 'textarea', required: true, min: 3 }], async (v) => { await post(`/super/alerts/${a.id}/ack`, v); refresh(); }) }, t('alerts.ack'))
                  : badge(t('alerts.open'), 'warn')
                : h('span', { class: 'small muted' }, `${a.acknowledgedByName}: ${a.ackNote}`),
          },
        ],
        rows,
      );
    });
  refresh();
  return h('div', { class: 'stack' }, h('h1', null, t('nav.alerts')), h('p', { class: 'muted' }, t('alerts.intro')), list);
}
