// Device management: one approved phone per employee. A first phone is approved automatically;
// Admins handle replacement requests and remove lost or stolen phones.
import { get, post, qs } from '../api.js';
import { t } from '../i18n.js';
import { link } from '../state.js';
import { empty, errorMessage, fmtDateTime, formModal, h, load, mount, statusBadge, table, toast } from '../ui.js';

const personLink = (id, name) => link(`/admin/people/${id}`, name);
const platformLabel = (p) => t(`devices.platform.${p}`) || p;
const deviceName = (d) => [platformLabel(d.platform), d.deviceModel || d.model].filter(Boolean).join(' · ');

function replacementActions(q, refresh) {
  const approve = () =>
    formModal(
      `${t('devices.approveReplacement')} · ${q.employeeName}`,
      [{ name: 'reason', label: t('devices.note'), type: 'textarea', hint: t('devices.approveHint') }],
      async (v) => {
        await post(`/admin/device-requests/${q.id}/approve`, v.reason ? { reason: v.reason } : {});
        toast(t('common.saved'), 'ok');
        refresh();
      },
      t('devices.approveReplacement'),
    );
  const reject = () =>
    formModal(
      `${t('devices.rejectReplacement')} · ${q.employeeName}`,
      [{ name: 'reason', label: t('common.reason'), type: 'textarea', required: true, min: 5 }],
      async (v) => {
        await post(`/admin/device-requests/${q.id}/reject`, v);
        refresh();
      },
      t('devices.rejectReplacement'),
    );
  return h(
    'div',
    { class: 'row' },
    h('button', { class: 'btn btn-small btn-primary', onclick: approve }, t('devices.approveReplacement')),
    h('button', { class: 'btn btn-small btn-secondary', onclick: reject }, t('devices.rejectReplacement')),
  );
}

function revokeButton(d, label, refresh) {
  const open = () =>
    formModal(
      `${t('devices.revokeKey')} · ${label}`,
      [{ name: 'reason', label: t('common.reason'), type: 'textarea', required: true, min: 5, hint: t('devices.revokeHint') }],
      async (v) => {
        await post(`/admin/device-keys/${d.id}/revoke`, v);
        refresh();
      },
      t('devices.revokeKey'),
    );
  return h('button', { class: 'btn btn-small btn-ghost', onclick: open }, t('devices.revokeKey'));
}

function requestItem(q, refresh) {
  const old = q.oldDevice
    ? `${deviceName(q.oldDevice)} · ${t('devices.col.lastAuth')} ${q.oldDevice.lastAuthenticatedAt ? fmtDateTime(q.oldDevice.lastAuthenticatedAt) : '—'}`
    : t('devices.noCurrentPhone');
  return h(
    'li',
    null,
    h('div', null, personLink(q.userId, q.employeeName), ` (${q.employeeNumber})`, q.departmentName ? h('span', { class: 'small muted' }, ` · ${q.departmentName}`) : null),
    h('div', { class: 'small' }, `${t('devices.currentPhone')}: ${old}`),
    h('div', { class: 'small' }, `${t('devices.newPhone')}: ${deviceName(q.newDevice)}${q.newDevice.hardwareBacked ? ` · ${t('devices.hardware')}` : ''}`),
    h('div', { class: 'small muted' }, `${t('devices.reasonGiven')}: ${q.reason} · ${fmtDateTime(q.createdAt)}`),
    replacementActions(q, refresh),
  );
}

export async function devices() {
  const requestsBox = h('div');
  const devicesBox = h('div');
  let showRemoved = false;
  const refresh = () => {
    load(requestsBox, async () => {
      const { requests } = await get('/admin/device-requests');
      return requests.length ? h('ul', { class: 'mini-list' }, requests.map((q) => requestItem(q, refresh))) : empty(t('devices.noRequests'));
    });
    load(devicesBox, async () => {
      const { devices: rows } = await get(`/admin/device-keys${qs({ status: showRemoved ? 'all' : 'active' })}`);
      return table(
        [
          { label: t('devices.col.employee'), render: (d) => personLink(d.userId, d.employeeName) },
          { label: t('devices.col.department'), render: (d) => d.departmentName || '—' },
          { label: t('devices.col.platform'), render: (d) => platformLabel(d.platform) },
          { label: t('devices.col.model'), render: (d) => d.deviceModel || '—' },
          { label: t('devices.col.registered'), render: (d) => fmtDateTime(d.registeredAt) },
          { label: t('devices.col.lastAuth'), render: (d) => (d.lastAuthenticatedAt ? fmtDateTime(d.lastAuthenticatedAt) : '—') },
          { label: t('devices.col.status'), render: (d) => statusBadge(d.status) },
          { label: t('devices.col.type'), render: (d) => (d.registrationType ? t(`devices.type.${d.registrationType}`) : '—') },
          { label: '', render: (d) => (d.status === 'approved' || d.status === 'pending' ? revokeButton(d, d.employeeName, refresh) : '') },
        ],
        rows,
      );
    });
  };
  refresh();
  const toggle = h('input', { type: 'checkbox', id: 'dev-removed' });
  toggle.addEventListener('change', () => {
    showRemoved = toggle.checked;
    refresh();
  });
  return h(
    'div',
    { class: 'stack' },
    h('h1', null, t('devices.pageTitle')),
    h('p', { class: 'muted' }, t('devices.pageHint')),
    h('section', { class: 'card' }, h('h2', null, t('devices.requests')), requestsBox),
    h('section', { class: 'card' }, h('div', { class: 'row' }, h('h2', null, t('devices.allDevices')), h('label', { class: 'small', for: 'dev-removed' }, toggle, ' ', t('devices.showRemoved'))), devicesBox),
  );
}

/** Employee profile panel: devices, replacement requests and failed device checks. */
export async function deviceHistory(userId) {
  const container = h('div', { class: 'stack' });
  const reload = async () => mount(container, await deviceHistory(userId));
  const { canManage, devices: rows, requests, failures } = await get(`/admin/device-keys/user/${userId}`);
  const deviceItem = (d) => {
    const facts = [
      d.registrationType ? t(`devices.type.${d.registrationType}`) : null,
      d.approvedBy ? t('devices.approvedBy', { name: d.approvedBy }) : null,
      `${t('devices.col.registered')} ${fmtDateTime(d.registeredAt)}`,
      d.lastAuthenticatedAt ? `${t('devices.col.lastAuth')} ${fmtDateTime(d.lastAuthenticatedAt)}` : null,
    ].filter(Boolean);
    return h(
      'li',
      null,
      h('span', null, deviceName(d)),
      statusBadge(d.status),
      h('span', { class: 'small muted' }, facts.join(' · ')),
      canManage && (d.status === 'approved' || d.status === 'pending') ? revokeButton(d, deviceName(d), reload) : null,
    );
  };
  const requestRow = (q) =>
    h(
      'li',
      null,
      h('span', null, `${deviceName(q.newDevice)} · ${q.reason}`),
      statusBadge(q.status),
      h('span', { class: 'small muted' }, fmtDateTime(q.createdAt)),
      q.decidedBy ? h('span', { class: 'small muted' }, q.decisionReason ? `${q.decidedBy}: ${q.decisionReason}` : q.decidedBy) : null,
      canManage && q.status === 'pending' ? replacementActions(q, reload) : null,
    );
  const failureRow = (f) => h('li', null, h('span', { class: 'small' }, fmtDateTime(f.at)), h('span', { class: 'small muted' }, f.failure ? errorMessage({ code: f.failure }) : f.action));
  mount(
    container,
    rows.length ? h('ul', { class: 'mini-list' }, rows.map(deviceItem)) : empty(t('devices.none')),
    requests.length ? [h('h3', null, t('devices.requests')), h('ul', { class: 'mini-list' }, requests.map(requestRow))] : null,
    failures.length ? [h('h3', null, t('devices.failures')), h('ul', { class: 'mini-list' }, failures.map(failureRow))] : null,
  );
  return container;
}
