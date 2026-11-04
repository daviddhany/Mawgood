import { del, get, patch, post, put, qs } from '../api.js';
import { t } from '../i18n.js';
import { navigate, state } from '../state.js';
import { badge, empty, errorMessage, fmtDateTime, formModal, h, load, modal, mount, statusBadge, table, toast } from '../ui.js';
import { withReauth } from './login.js';

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];

function opts(list, emptyLabel) {
  return [{ value: '', label: emptyLabel }, ...list.filter((x) => x.active !== 0).map((x) => ({ value: x.id, label: x.name }))];
}

function showSecret(title, intro, value) {
  modal(title, h('div', { class: 'stack' }, h('p', null, intro), h('code', { class: 'secret' }, value), h('p', { class: 'small muted' }, t('users.secretOnce'))), [(close) => h('button', { class: 'btn btn-primary', onclick: close }, t('common.done'))]);
}

// ---------- Account management (embedded in People and Profile) ----------

export const superProfileTools = {
  /** Used by Admins (employees only) and Super Admins (any role); the server enforces the same rule. */
  createButton(lookups, onDone) {
    const isSuper = state.me.user.role === 'super_admin';
    const fields = [
      { name: 'fullName', label: t('people.name'), required: true },
      { name: 'email', label: t('people.email'), type: 'email', required: true },
      { name: 'employeeNumber', label: t('people.number'), hint: t('people.numberAutoHint') },
      isSuper ? { name: 'role', label: t('people.role'), type: 'select', options: ['employee', 'admin', 'super_admin', 'reception'].map((r) => ({ value: r, label: t(`role.${r}`) })), hint: t('users.receptionHint') } : null,
      { name: 'branchId', label: t('people.branch'), type: 'select', options: opts(lookups.branches, '—') },
      { name: 'departmentId', label: t('people.department'), type: 'select', options: opts(lookups.departments, '—') },
      { name: 'scheduleId', label: t('people.schedule'), type: 'select', options: opts(lookups.schedules, t('people.flexible')) },
      isSuper ? { name: 'canReviewSelfies', label: t('users.reviewer'), type: 'checkbox', hint: t('users.reviewerHint') } : null,
    ].filter(Boolean);
    return h(
      'button',
      {
        class: 'btn btn-primary',
        onclick: () =>
          formModal(
            isSuper ? t('users.create') : t('users.createEmployee'),
            fields,
            async (v) => {
              const body = { ...v, role: isSuper ? v.role : 'employee', branchId: v.branchId || null, departmentId: v.departmentId || null, scheduleId: v.scheduleId || null };
              const res = await withReauth(() => post('/admin/users', body));
              showSecret(t('users.created'), t('users.tempPasswordIntro'), res.temporaryPassword);
              onDone?.();
            },
            isSuper ? t('users.create') : t('users.createEmployee'),
          ),
      },
      isSuper ? t('users.create') : t('users.createEmployee'),
    );
  },

  editButtons(u, lookups, onDone) {
    const self = u.id === state.me.user.id;
    const edit = () =>
      formModal(
        t('users.edit'),
        [
          { name: 'fullName', label: t('people.name'), required: true, value: u.fullName },
          { name: 'role', label: t('people.role'), type: 'select', value: u.role, options: ['employee', 'admin', 'super_admin'].map((r) => ({ value: r, label: t(`role.${r}`) })) },
          { name: 'branchId', label: t('people.branch'), type: 'select', value: u.branchId ?? '', options: opts(lookups.branches, '—') },
          { name: 'departmentId', label: t('people.department'), type: 'select', value: u.departmentId ?? '', options: opts(lookups.departments, '—') },
          { name: 'scheduleId', label: t('people.schedule'), type: 'select', value: u.scheduleId ?? '', options: opts(lookups.schedules, t('people.flexible')) },
          { name: 'canReviewSelfies', label: t('users.reviewer'), type: 'checkbox', value: u.canReviewSelfies, hint: t('users.reviewerHint') },
          { name: 'selfieExempt', label: t('users.selfieExempt'), type: 'checkbox', value: u.selfieExempt, hint: t('users.selfieExemptHint') },
          { name: 'selfieExemptReason', label: t('users.selfieExemptReason'), type: 'textarea', value: u.selfieExemptReason ?? '' },
        ],
        async (v) => {
          const body = { fullName: v.fullName, branchId: v.branchId || null, departmentId: v.departmentId || null, scheduleId: v.scheduleId || null, selfieExempt: v.selfieExempt };
          if (v.selfieExempt) body.selfieExemptReason = v.selfieExemptReason;
          if (v.role !== u.role) body.role = v.role;
          if ((v.role === 'admin' || (!body.role && u.role === 'admin')) && v.canReviewSelfies !== u.canReviewSelfies) body.canReviewSelfies = v.canReviewSelfies;
          await withReauth(() => patch(`/super/users/${u.id}`, body));
          toast(t('common.saved'), 'ok');
          onDone?.();
        },
      );
    const withReason = (title, path, after) => () =>
      formModal(title, [{ name: 'reason', label: t('common.reason'), type: 'textarea', required: true, min: 5 }], async (v) => {
        const res = await withReauth(() => post(path, v));
        after?.(res);
        onDone?.();
      });
    return [
      h('button', { class: 'btn btn-secondary', onclick: edit }, t('users.edit')),
      !self && u.status === 'active' ? h('button', { class: 'btn btn-secondary', onclick: withReason(t('users.deactivate'), `/super/users/${u.id}/deactivate`) }, t('users.deactivate')) : null,
      u.status !== 'active' ? h('button', { class: 'btn btn-secondary', onclick: withReason(t('users.reactivate'), `/super/users/${u.id}/reactivate`) }, t('users.reactivate')) : null,
      !self && u.mfaEnabled ? h('button', { class: 'btn btn-secondary', onclick: withReason(t('users.resetMfa'), `/super/users/${u.id}/reset-mfa`) }, t('users.resetMfa')) : null,
      ...superProfileTools.manageButtons(u, onDone),
    ];
  },

  /** Reset password + delete. Admins get these for employees; Super Admins for anyone but themselves. */
  manageButtons(u, onDone) {
    const me = state.me.user;
    const allowed = u.id !== me.id && (me.role === 'super_admin' || u.role === 'employee');
    if (!allowed) return [];
    const reasonField = [{ name: 'reason', label: t('common.reason'), type: 'textarea', required: true, min: 5 }];
    const reset = () =>
      formModal(t('users.resetPassword'), reasonField, async (v) => {
        const res = await withReauth(() => post(`/admin/users/${u.id}/reset-password`, v));
        showSecret(t('users.passwordResetDone'), t('users.tempPasswordIntro'), res.temporaryPassword);
        onDone?.();
      });
    const remove = () =>
      formModal(`${t('users.deleteTitle')} · ${u.fullName}`, [{ ...reasonField[0], hint: t('users.deleteHint') }], async (v) => {
        const res = await withReauth(() => post(`/admin/users/${u.id}/delete`, v));
        toast(res.result === 'deleted' ? t('users.deleted') : t('users.deactivatedInstead'), 'ok');
        if (res.result === 'deleted') navigate('/admin/people');
        else onDone?.();
      }, t('users.delete'));
    return [
      h('button', { class: 'btn btn-secondary', onclick: reset }, t('users.resetPassword')),
      h('button', { class: 'btn btn-secondary btn-danger', onclick: remove, title: t('users.deleteHint') }, t('users.delete')),
    ];
  },

  async security(userId) {
    const { sessions, devices } = await get(`/super/users/${userId}/security`);
    const container = h('div', { class: 'stack' });
    const reload = async () => mount(container, await superProfileTools.security(userId));
    const deviceAction = (d, action) =>
      formModal(t(`devices.${action}`), [{ name: 'reason', label: t('common.reason'), type: 'textarea', required: true, min: 5 }], async (v) => {
        await post(`/super/devices/${d.id}/${action}`, v);
        reload();
      });
    mount(
      container,
      h('h3', null, t('account.devices')),
      devices.length
        ? h('ul', { class: 'mini-list' }, devices.map((d) => h('li', null, h('span', null, d.label), statusBadge(d.status), h('span', { class: 'small muted' }, fmtDateTime(d.last_seen_at)), d.status !== 'trusted' && d.status !== 'revoked' ? h('button', { class: 'btn btn-small btn-ghost', onclick: () => deviceAction(d, 'trust') }, t('devices.trust')) : null, d.status !== 'revoked' ? h('button', { class: 'btn btn-small btn-ghost', onclick: () => deviceAction(d, 'revoke') }, t('devices.revoke')) : null)))
        : empty(t('common.none')),
      h('h3', null, t('account.sessions')),
      h('ul', { class: 'mini-list' }, sessions.slice(0, 8).map((s) => h('li', null, h('span', { class: 'small' }, `${fmtDateTime(s.created_at)} · ${s.ip || ''}`), s.revoked_at ? badge(t(`session.${s.revoked_reason}`) || s.revoked_reason, 'neutral') : badge(t('session.active'), 'ok')))),
      h('button', { class: 'btn btn-small btn-secondary', onclick: async () => { await post(`/super/users/${userId}/revoke-sessions`); toast(t('session.revokedAll'), 'ok'); reload(); } }, t('session.revokeAll')),
    );
    return container;
  },
};

// ---------- Organisation ----------

export async function org() {
  const root = h('div', { class: 'stack' });
  const render = async () => {
    const data = await get('/super/org');
    mount(root, h('h1', null, t('nav.org')), branchesSection(data, render), state.me.user.role === 'super_admin' ? displaysSection(data, render) : null, schedulesSection(data, render), departmentsSection(data, render), holidaysSection(data, render));
  };
  await render();
  return root;
}

function section(title, action, content) {
  return h('section', { class: 'card' }, h('div', { class: 'page-head' }, h('h2', null, title), action), content);
}

function branchForm(b) {
  return [
    { name: 'name', label: t('org.branchName'), required: true, value: b?.name },
    { name: 'code', label: t('org.branchCode'), required: true, value: b?.code },
    { name: 'timezone', label: t('org.timezone'), required: true, value: b?.timezone ?? state.me.org.timezone, hint: t('org.timezoneHint') },
    { name: 'address', label: t('org.address'), value: b?.address ?? '' },
    { name: 'latitude', label: t('org.latitude'), type: 'number', step: 'any', value: b?.latitude ?? '' },
    { name: 'longitude', label: t('org.longitude'), type: 'number', step: 'any', value: b?.longitude ?? '' },
    { name: 'geofenceEnabled', label: t('org.geofence'), type: 'checkbox', value: !!b?.geofence_enabled, hint: t('org.geofenceHint') },
    { name: 'geofenceRadiusM', label: t('org.radius'), type: 'number', value: b?.geofence_radius_m ?? 200 },
    { name: 'qrSingleUse', label: t('org.singleUse'), type: 'checkbox', value: !!b?.qr_single_use, hint: t('org.singleUseHint') },
    ...(b ? [{ name: 'active', label: t('org.active'), type: 'checkbox', value: !!b.active }] : []),
  ];
}

function branchBody(v) {
  const num = (x) => (x === '' ? null : Number(x));
  return { ...v, latitude: num(v.latitude), longitude: num(v.longitude), geofenceRadiusM: Number(v.geofenceRadiusM) || 200 };
}

function branchesSection(data, rerender) {
  return section(
    t('org.branches'),
    h('button', { class: 'btn btn-primary btn-small', onclick: () => formModal(t('org.addBranch'), branchForm(null), async (v) => { await post('/super/branches', branchBody(v)); rerender(); }) }, t('org.addBranch')),
    table(
      [
        { label: t('org.branchName'), render: (b) => b.name },
        { label: t('org.branchCode'), render: (b) => b.code },
        { label: t('org.timezone'), render: (b) => b.timezone },
        { label: t('org.geofence'), render: (b) => (b.geofence_enabled ? `${b.geofence_radius_m} m` : '—') },
        { label: t('org.singleUse'), render: (b) => (b.qr_single_use ? t('common.yes') : t('common.no')) },
        { label: t('people.status'), render: (b) => statusBadge(b.active ? 'active' : 'deactivated') },
        { label: '', render: (b) => h('button', { class: 'btn btn-small btn-ghost', onclick: () => formModal(t('org.editBranch'), branchForm(b), async (v) => { await patch(`/super/branches/${b.id}`, branchBody(v)); rerender(); }) }, t('common.edit')) },
      ],
      data.branches,
    ),
  );
}

function displaysSection(data, rerender) {
  const add = () =>
    formModal(
      t('display.add'),
      [
        { name: 'branchId', label: t('people.branch'), type: 'select', required: true, options: data.branches.filter((b) => b.active).map((b) => ({ value: b.id, label: b.name })) },
        { name: 'name', label: t('display.name'), required: true, hint: t('display.nameHint') },
      ],
      async (v) => {
        const res = await post(`/super/branches/${v.branchId}/displays`, { name: v.name });
        modal(t('display.pairTitle'), h('div', { class: 'stack' }, h('p', null, t('display.pairIntro', { url: `${location.origin}/display` })), h('code', { class: 'secret pairing' }, res.pairingCode), h('p', { class: 'small muted' }, t('display.pairExpires', { time: fmtDateTime(res.expiresAt) }))), [(close) => h('button', { class: 'btn btn-primary', onclick: () => { close(); rerender(); } }, t('common.done'))]);
      },
      t('display.add'),
    );
  return section(
    t('display.title'),
    h('button', { class: 'btn btn-primary btn-small', onclick: add }, t('display.add')),
    h('div', null, h('p', { class: 'small muted' }, t('display.intro')), table(
      [
        { label: t('display.name'), render: (d) => d.name },
        { label: t('people.branch'), render: (d) => d.branch_name },
        { label: t('people.status'), render: (d) => statusBadge(d.status === 'active' ? 'active' : 'pending') },
        { label: t('display.lastSeen'), render: (d) => fmtDateTime(d.last_seen_at) },
        { label: '', render: (d) => h('button', { class: 'btn btn-small btn-ghost', onclick: async () => { await post(`/super/displays/${d.id}/revoke`); rerender(); } }, t('display.revoke')) },
      ],
      data.displays,
    )),
  );
}

function scheduleEditor(s, onSave) {
  const days = WEEKDAYS.map((wd) => {
    const segs = s?.segments.filter((x) => x.weekday === wd) ?? [];
    const on = h('input', { type: 'checkbox', checked: s ? segs.length > 0 : wd !== 5 && wd !== 6 });
    const start = h('input', { type: 'time', value: segs[0]?.start_time ?? '09:00', 'aria-label': t('schedule.start') });
    const end = h('input', { type: 'time', value: segs[0]?.end_time ?? '17:00', 'aria-label': t('schedule.end') });
    return { wd, on, start, end, row: h('div', { class: 'sched-row' }, h('label', { class: 'check' }, on, h('span', null, t(`weekday.${wd}`))), start, h('span', { 'aria-hidden': 'true' }, '–'), end) };
  });
  const name = h('input', { value: s?.name ?? '', required: true, id: 'sched-name' });
  const grace = h('input', { type: 'number', value: s?.grace_minutes ?? 10, min: 0, max: 120, id: 'sched-grace' });
  const early = h('input', { type: 'number', value: s?.early_clock_in_minutes ?? 120, min: 0, max: 480, id: 'sched-early' });
  const maxH = h('input', { type: 'number', value: s?.max_shift_hours ?? 16, min: 2, max: 24, id: 'sched-max' });
  const err = h('div', { class: 'form-error', role: 'alert' });
  const fld = (label, input, hint) => h('div', { class: 'field' }, h('label', { for: input.id }, label), input, hint ? h('small', { class: 'hint' }, hint) : null);
  const m = modal(
    s ? t('schedule.edit') : t('schedule.add'),
    h('div', { class: 'form' }, fld(t('schedule.name'), name), h('p', { class: 'small muted' }, t('schedule.overnightHint')), days.map((d) => d.row), fld(t('schedule.grace'), grace, t('schedule.graceHint')), fld(t('schedule.early'), early, t('schedule.earlyHint')), fld(t('schedule.maxHours'), maxH, t('schedule.maxHoursHint')), err),
    [
      (close) => h('button', { class: 'btn btn-secondary', onclick: close }, t('common.cancel')),
      (close) =>
        h(
          'button',
          {
            class: 'btn btn-primary',
            onclick: async () => {
              try {
                await onSave({
                  name: name.value.trim(),
                  graceMinutes: Number(grace.value),
                  earlyClockInMinutes: Number(early.value),
                  maxShiftHours: Number(maxH.value),
                  segments: days.filter((d) => d.on.checked).map((d) => ({ weekday: d.wd, start: d.start.value, end: d.end.value })),
                });
                close();
              } catch (e) {
                err.textContent = errorMessage(e);
              }
            },
          },
          t('common.save'),
        ),
    ],
  );
  return m;
}

function schedulesSection(data, rerender) {
  const describe = (s) => {
    if (!s.segments.length) return t('schedule.noDays');
    return s.segments.map((x) => `${t(`weekday.short.${x.weekday}`)} ${x.start_time}–${x.end_time}`).join(', ');
  };
  return section(
    t('schedule.title'),
    h('button', { class: 'btn btn-primary btn-small', onclick: () => scheduleEditor(null, async (body) => { await post('/super/schedules', body); rerender(); }) }, t('schedule.add')),
    table(
      [
        { label: t('schedule.name'), render: (s) => s.name },
        { label: t('schedule.days'), render: (s) => h('span', { class: 'small' }, describe(s)) },
        { label: t('schedule.grace'), render: (s) => `${s.grace_minutes}′` },
        { label: '', render: (s) => h('button', { class: 'btn btn-small btn-ghost', onclick: () => scheduleEditor(s, async (body) => { await put(`/super/schedules/${s.id}`, body); rerender(); }) }, t('common.edit')) },
      ],
      data.schedules,
    ),
  );
}

function departmentsSection(data, rerender) {
  const fields = (d) => [
    { name: 'name', label: t('org.departmentName'), required: true, value: d?.name },
    { name: 'code', label: t('org.departmentCode'), required: true, value: d?.code ?? '', hint: t('org.departmentCodeHint') },
  ];
  const withUpper = (v) => ({ ...v, code: v.code.toUpperCase() });
  return section(
    t('org.departments'),
    h('button', { class: 'btn btn-primary btn-small', onclick: () => formModal(t('org.addDepartment'), fields(null), async (v) => { await post('/super/departments', withUpper(v)); rerender(); }) }, t('org.addDepartment')),
    table(
      [
        { label: t('org.departmentName'), render: (d) => d.name },
        { label: t('org.departmentCode'), render: (d) => (d.code ? h('code', null, d.code) : '—') },
        { label: t('people.status'), render: (d) => statusBadge(d.active ? 'active' : 'deactivated') },
        {
          label: '',
          render: (d) =>
            h(
              'div',
              { class: 'row' },
              h('button', { class: 'btn btn-small btn-ghost', onclick: () => formModal(t('org.editDepartment'), fields(d), async (v) => { await patch(`/super/departments/${d.id}`, withUpper(v)); rerender(); }) }, t('common.edit')),
              h('button', { class: 'btn btn-small btn-ghost', onclick: async () => { await patch(`/super/departments/${d.id}`, { active: !d.active }); rerender(); } }, d.active ? t('org.deactivate') : t('org.activate')),
            ),
        },
      ],
      data.departments,
    ),
  );
}

function holidaysSection(data, rerender) {
  return section(
    t('org.holidays'),
    h('button', { class: 'btn btn-primary btn-small', onclick: () => formModal(t('org.addHoliday'), [{ name: 'date', label: t('org.holidayFrom'), type: 'date', required: true }, { name: 'dateTo', label: t('org.holidayTo'), type: 'date', hint: t('org.holidayToHint') }, { name: 'name', label: t('org.holidayName'), required: true }, { name: 'branchId', label: t('people.branch'), type: 'select', options: opts(data.branches, t('org.allBranches')) }], async (v) => { await post('/super/holidays', { ...v, dateTo: v.dateTo || undefined, branchId: v.branchId || null }); rerender(); }) }, t('org.addHoliday')),
    table(
      [
        { label: t('help.date'), render: (x) => x.date },
        { label: t('org.holidayName'), render: (x) => x.name },
        { label: t('people.branch'), render: (x) => x.branch_name || t('org.allBranches') },
        { label: '', render: (x) => h('button', { class: 'btn btn-small btn-ghost', onclick: async () => { await del(`/super/holidays/${x.id}`); rerender(); } }, t('common.delete')) },
      ],
      data.holidays,
    ),
  );
}

// ---------- Settings ----------

const SETTING_FIELDS = [
  ['org_name', 'text'],
  ['org_timezone', 'text'],
  ['qr_refresh_seconds', 'number'],
  ['qr_grace_seconds', 'number'],
  ['scan_session_ttl_seconds', 'number'],
  ['min_event_interval_minutes', 'number'],
  ['scan_review_policy', ['auto', 'manual']],
  ['outside_schedule_policy', ['allow', 'flag', 'reject']],
  ['allow_selfie_exceptions', 'bool'],
  ['selfie_retention_days', 'number'],
  ['device_policy', ['off', 'flag']],
  ['require_mfa_for_admins', 'bool'],
  ['session_idle_minutes', 'number'],
  ['session_absolute_hours', 'number'],
  ['login_lockout_threshold', 'number'],
  ['login_lockout_minutes', 'number'],
  ['failed_scan_alert_threshold', 'number'],
  ['location_max_accuracy_m', 'number'],
  ['implausible_speed_kmh', 'number'],
];

export async function settings() {
  const { settings: s } = await get('/super/settings');
  const inputs = {};
  const err = h('div', { class: 'form-error', role: 'alert' });
  const rows = SETTING_FIELDS.map(([key, type]) => {
    let input;
    const id = `set-${key}`;
    if (type === 'bool') input = h('input', { id, type: 'checkbox', checked: s[key] });
    else if (Array.isArray(type)) input = h('select', { id }, type.map((o) => h('option', { value: o, selected: s[key] === o }, t(`settings.opt.${o}`))));
    else input = h('input', { id, type, value: s[key] });
    inputs[key] = [input, type];
    return h('div', { class: type === 'bool' ? 'field field-check' : 'field' }, h('label', { for: id }, t(`settings.${key}`)), input, h('small', { class: 'hint' }, t(`settings.${key}.hint`)));
  });
  const save = h('button', { class: 'btn btn-primary' }, t('common.save'));
  save.addEventListener('click', async () => {
    err.textContent = '';
    const patchBody = {};
    for (const [key, [input, type]] of Object.entries(inputs)) {
      const v = type === 'bool' ? input.checked : type === 'number' ? Number(input.value) : input.value;
      if (v !== s[key]) patchBody[key] = v;
    }
    if (!Object.keys(patchBody).length) return toast(t('settings.noChanges'));
    try {
      const res = await withReauth(() => patch('/super/settings', { settings: patchBody }));
      Object.assign(s, res.settings);
      await state.refreshMe();
      toast(t('common.saved'), 'ok');
    } catch (e) {
      err.textContent = errorMessage(e);
    }
  });
  const retention = h('button', { class: 'btn btn-secondary', onclick: async () => { const r = await post('/super/retention/run'); toast(t('settings.retentionRan', { n: r.deleted }), 'ok'); } }, t('settings.runRetention'));
  const held = h('div');
  load(held, async () => {
    const { selfies } = await get('/super/selfies/held');
    return selfies.length ? h('ul', { class: 'mini-list' }, selfies.map((x) => h('li', null, `${x.full_name} (${x.employee_number}) · ${fmtDateTime(x.created_at)}`, h('div', { class: 'small muted' }, x.legal_hold_reason)))) : empty(t('common.none'));
  });
  return h(
    'div',
    { class: 'stack' },
    h('h1', null, t('nav.settings')),
    h('section', { class: 'card form settings-form' }, rows, err, save),
    h('section', { class: 'card' }, h('h2', null, t('settings.retentionTitle')), h('p', { class: 'small muted' }, t('settings.retentionIntro', { days: s.selfie_retention_days })), retention, h('h3', null, t('settings.legalHolds')), held),
  );
}

// ---------- Audit log ----------

export async function audit() {
  const action = h('input', { type: 'search', placeholder: t('audit.filterAction'), 'aria-label': t('audit.filterAction') });
  const list = h('div');
  let entries = [];
  const more = h('button', { class: 'btn btn-secondary' }, t('audit.more'));
  const renderList = () =>
    mount(
      list,
      table(
        [
          { label: t('audit.when'), render: (e) => fmtDateTime(e.at) },
          { label: t('audit.actor'), render: (e) => e.actor_name || e.actor_role || '—' },
          { label: t('audit.action'), render: (e) => h('code', null, e.action) },
          { label: t('audit.target'), render: (e) => (e.target_type ? `${e.target_type}:${(e.target_id || '').slice(0, 8)}` : '—') },
          { label: t('audit.details'), render: (e) => h('code', { class: 'small details' }, JSON.stringify(e.details)) },
        ],
        entries,
      ),
    );
  const fetchPage = async (reset) => {
    const before = reset || !entries.length ? undefined : entries[entries.length - 1].id;
    const res = await get(`/super/audit${qs({ action: action.value, before })}`);
    entries = reset ? res.entries : entries.concat(res.entries);
    more.hidden = res.entries.length < 100;
    renderList();
  };
  more.addEventListener('click', () => fetchPage(false));
  let timer;
  action.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => fetchPage(true), 300);
  });
  await fetchPage(true);
  return h('div', { class: 'stack' }, h('h1', null, t('nav.audit')), h('p', { class: 'muted' }, t('audit.intro')), action, list, more);
}
