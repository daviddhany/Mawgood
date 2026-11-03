// Tiny DOM helpers. All text goes through textContent, so server data can never inject markup.
import { ApiError } from './api.js';
import { currentLocale, t } from './i18n.js';

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = !!v;
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el) {
  while (el.firstChild) el.firstChild.remove();
  return el;
}

export function mount(el, ...children) {
  clear(el);
  append(el, children);
  return el;
}

// ---------- Formatting ----------

let tz = 'UTC';
export function setTimeZone(zone) {
  tz = zone || 'UTC';
}
export function timeZone() {
  return tz;
}

function intlLocale() {
  return currentLocale() === 'ar' ? 'ar-EG' : 'en-GB';
}

export function fmtTime(ms) {
  if (ms === null || ms === undefined) return '—';
  return new Intl.DateTimeFormat(intlLocale(), { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
}

export function fmtDateTime(ms) {
  if (ms === null || ms === undefined) return '—';
  return new Intl.DateTimeFormat(intlLocale(), { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
}

export function fmtDate(dateStr) {
  if (!dateStr) return '—';
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Intl.DateTimeFormat(intlLocale(), { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(Date.UTC(y, m - 1, d)));
}

export function fmtMinutes(min) {
  const m = Math.max(0, Math.round(min || 0));
  return t('fmt.hoursMinutes', { h: Math.floor(m / 60), m: m % 60 });
}

export function todayIn(zone = tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Converts a <input type=datetime-local> value interpreted in the org time zone to epoch ms. */
export function localInputToMs(value) {
  const [date, time] = value.split('T');
  const [y, mo, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, hh, mm);
  const offset = (ms) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - ms;
  };
  let r = guess - offset(guess);
  r = guess - offset(r);
  return r;
}

export function msToLocalInput(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

// ---------- Feedback ----------

export function errorMessage(err) {
  if (err instanceof ApiError) {
    const key = `error.${err.code}`;
    const msg = t(key, err.extra);
    if (msg !== key) return msg;
    return err.message || t('error.generic');
  }
  return t('error.generic');
}

export function toast(message, kind = 'info') {
  let host = document.getElementById('toasts');
  if (!host) {
    host = h('div', { id: 'toasts', class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(host);
  }
  const el = h('div', { class: `toast toast-${kind}` }, message);
  host.append(el);
  setTimeout(() => el.remove(), 5000);
}

export function badge(text, kind = 'neutral') {
  return h('span', { class: `badge badge-${kind}` }, text);
}

const STATUS_KIND = {
  captured: 'ok',
  approved: 'ok',
  pending_review: 'warn',
  exception: 'warn',
  rejected: 'bad',
  present: 'ok',
  late: 'warn',
  absent: 'bad',
  incomplete: 'bad',
  in_progress: 'info',
  not_arrived: 'warn',
  holiday: 'neutral',
  off: 'neutral',
  upcoming: 'neutral',
  open: 'info',
  closed: 'ok',
  missed_clock_out: 'bad',
  active: 'ok',
  deactivated: 'bad',
  trusted: 'ok',
  pending: 'warn',
  revoked: 'bad',
  high: 'bad',
  medium: 'warn',
  low: 'neutral',
};

export function statusBadge(status) {
  return badge(t(`status.${status}`), STATUS_KIND[status] || 'neutral');
}

export function spinner(label) {
  return h('div', { class: 'loading', role: 'status' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), label || t('common.loading'));
}

export function empty(text) {
  return h('div', { class: 'empty' }, text);
}

export function errorBox(err, onRetry) {
  return h('div', { class: 'alert alert-bad', role: 'alert' }, h('p', null, errorMessage(err)), onRetry ? h('button', { class: 'btn btn-secondary', onclick: onRetry }, t('common.retry')) : null);
}

/** Renders async content into a container with loading / error / retry handling. */
export async function load(container, fn) {
  mount(container, spinner());
  try {
    const node = await fn();
    mount(container, node);
  } catch (e) {
    mount(container, errorBox(e, () => load(container, fn)));
  }
}

// ---------- Modal dialogs ----------

export function modal(title, body, actions = []) {
  const dialog = h('dialog', { class: 'modal', 'aria-label': title });
  const close = () => {
    dialog.close();
    dialog.remove();
  };
  mount(
    dialog,
    h('div', { class: 'modal-head' }, h('h2', null, title), h('button', { class: 'icon-btn', 'aria-label': t('common.close'), onclick: close }, '×')),
    h('div', { class: 'modal-body' }, body),
    actions.length ? h('div', { class: 'modal-actions' }, actions.map((a) => (typeof a === 'function' ? a(close) : a))) : null,
  );
  dialog.addEventListener('cancel', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, close };
}

/**
 * Generic form dialog. fields: [{name, label, type, required, options, value, hint, min}]
 * onSubmit(values) may throw an ApiError, which is shown inside the dialog.
 */
export function formModal(title, fields, onSubmit, submitLabel) {
  const errorEl = h('div', { class: 'form-error', role: 'alert' });
  const inputs = {};
  const form = h(
    'form',
    { class: 'form', novalidate: true },
    fields.map((f) => {
      let input;
      const id = `f-${f.name}-${Math.random().toString(36).slice(2, 7)}`;
      if (f.type === 'select') {
        input = h('select', { id, name: f.name, required: f.required }, f.options.map((o) => h('option', { value: o.value, selected: String(o.value) === String(f.value ?? '') }, o.label)));
      } else if (f.type === 'textarea') {
        input = h('textarea', { id, name: f.name, required: f.required, rows: 3, minlength: f.min, maxlength: f.max || 1000 });
        input.value = f.value ?? '';
      } else if (f.type === 'checkbox') {
        input = h('input', { id, name: f.name, type: 'checkbox', checked: f.value });
      } else {
        input = h('input', { id, name: f.name, type: f.type || 'text', required: f.required, value: f.value ?? '', autocomplete: f.autocomplete || 'off', step: f.step, min: f.minValue, max: f.maxValue, inputmode: f.inputmode });
      }
      inputs[f.name] = input;
      if (f.type === 'checkbox') return h('label', { class: 'check', for: id }, input, h('span', null, f.label), f.hint ? h('small', { class: 'hint' }, f.hint) : null);
      return h('div', { class: 'field' }, h('label', { for: id }, f.label, f.required ? h('span', { class: 'req', 'aria-hidden': 'true' }, ' *') : null), input, f.hint ? h('small', { class: 'hint' }, f.hint) : null);
    }),
    errorEl,
  );
  const submit = h('button', { class: 'btn btn-primary', type: 'submit' }, submitLabel || t('common.save'));
  const m = modal(title, form, [(close) => h('button', { class: 'btn btn-secondary', type: 'button', onclick: close }, t('common.cancel')), submit]);
  const handler = async (ev) => {
    ev.preventDefault();
    errorEl.textContent = '';
    const values = {};
    for (const [k, el] of Object.entries(inputs)) values[k] = el.type === 'checkbox' ? el.checked : el.value.trim();
    for (const f of fields) {
      if (f.required && f.type !== 'checkbox' && !values[f.name]) {
        errorEl.textContent = t('form.required', { field: f.label });
        inputs[f.name].focus();
        return;
      }
      if (f.min && values[f.name] && values[f.name].length < f.min) {
        errorEl.textContent = t('form.minLength', { field: f.label, n: f.min });
        inputs[f.name].focus();
        return;
      }
    }
    submit.disabled = true;
    try {
      await onSubmit(values);
      m.close();
    } catch (e) {
      errorEl.textContent = errorMessage(e);
    } finally {
      submit.disabled = false;
    }
  };
  form.addEventListener('submit', handler);
  submit.addEventListener('click', handler);
  setTimeout(() => form.querySelector('input,select,textarea')?.focus(), 30);
  return m;
}

export function confirmModal(title, text, confirmLabel, onConfirm) {
  return modal(title, h('p', null, text), [
    (close) => h('button', { class: 'btn btn-secondary', onclick: close }, t('common.cancel')),
    (close) =>
      h('button', {
        class: 'btn btn-primary',
        onclick: async () => {
          try {
            await onConfirm();
            close();
          } catch (e) {
            toast(errorMessage(e), 'bad');
          }
        },
      }, confirmLabel),
  ]);
}

export function table(columns, rows, emptyText) {
  if (!rows.length) return empty(emptyText || t('common.none'));
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      { class: 'table' },
      h('thead', null, h('tr', null, columns.map((c) => h('th', { scope: 'col' }, c.label)))),
      h('tbody', null, rows.map((r) => h('tr', null, columns.map((c) => h('td', { 'data-label': c.label }, c.render(r)))))),
    ),
  );
}

export function dateRangeControls(from, to, onChange) {
  const f = h('input', { type: 'date', value: from, 'aria-label': t('common.from') });
  const tt = h('input', { type: 'date', value: to, 'aria-label': t('common.to') });
  const apply = () => onChange(f.value, tt.value);
  return h('div', { class: 'range' }, h('label', null, t('common.from'), f), h('label', null, t('common.to'), tt), h('button', { class: 'btn btn-secondary', onclick: apply }, t('common.apply')));
}
