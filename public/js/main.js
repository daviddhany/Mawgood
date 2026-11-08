import { ApiError, get, post, setCsrf } from './api.js';
import { currentLocale, initLocale, setLocale, t } from './i18n.js';
import { isAdmin, isSuper, link, navigate, state } from './state.js';
import { clear, errorMessage, h, mount, setTimeZone, spinner, toast } from './ui.js';
import * as admin from './views/admin.js';
import * as devicesView from './views/devices.js';
import * as employee from './views/employee.js';
import * as login from './views/login.js';
import * as superAdmin from './views/super.js';

const root = document.getElementById('app');

const EMPLOYEE_ROUTES = [
  [/^\/app\/?$/, employee.home],
  [/^\/app\/scan$/, employee.scan],
  [/^\/app\/history$/, employee.history],
  [/^\/app\/help$/, employee.help],
  [/^\/app\/privacy$/, employee.privacy],
  [/^\/app\/account$/, employee.account],
];
const ADMIN_ROUTES = [
  [/^\/admin\/?$/, admin.dashboard],
  [/^\/admin\/attendance$/, admin.attendanceFeed],
  [/^\/admin\/people$/, admin.people],
  [/^\/admin\/people\/([\w-]+)$/, admin.profile],
  [/^\/admin\/reviews$/, admin.reviews],
  [/^\/admin\/exceptions$/, admin.exceptions],
  [/^\/admin\/corrections$/, admin.corrections],
  [/^\/admin\/alerts$/, admin.alerts],
  [/^\/admin\/devices$/, devicesView.devices],
  // Departments, locations, working hours and holidays (kiosk screens stay Super Admin only).
  [/^\/admin\/org$/, superAdmin.org],
];
const SUPER_ROUTES = [
  [/^\/admin\/settings$/, superAdmin.settings],
  [/^\/admin\/audit$/, superAdmin.audit],
];

async function refreshMe() {
  try {
    state.me = await get('/me');
    setCsrf(state.me.csrfToken);
    setTimeZone(state.me.org.timezone);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) state.me = null;
    else throw e;
  }
}
state.refreshMe = refreshMe;

function navItems() {
  const items = [];
  if (isAdmin()) {
    items.push(['/admin', t('nav.dashboard')], ['/admin/attendance', t('nav.attendance')], ['/admin/people', t('nav.people')], ['/admin/reviews', t('nav.reviews')], ['/admin/exceptions', t('nav.exceptions')], ['/admin/corrections', t('nav.corrections')], ['/admin/alerts', t('nav.alerts')], ['/admin/devices', t('nav.devices')], ['/admin/org', t('nav.org')]);
    if (isSuper()) items.push(['/admin/settings', t('nav.settings')], ['/admin/audit', t('nav.audit')]);
    items.push(['/app', t('nav.myAttendance')]);
  } else {
    items.push(['/app', t('nav.home')], ['/app/history', t('nav.history')], ['/app/help', t('nav.help')], ['/app/account', t('nav.account')]);
  }
  return items;
}

function shell(content) {
  const path = location.pathname.replace(/\/$/, '') || '/';
  const items = navItems();
  const active = (p) => (p === '/admin' || p === '/app' ? path === p : path.startsWith(p));
  const nav = h(
    'nav',
    { class: isAdmin() ? 'sidenav' : 'tabbar', 'aria-label': t('nav.main') },
    items.map(([p, label]) => {
      const a = link(p, label, { class: active(p) ? 'active' : '' });
      if (active(p)) a.setAttribute('aria-current', 'page');
      return a;
    }),
  );
  const langBtn = h('button', { class: 'btn btn-ghost', onclick: toggleLanguage, 'aria-label': t('common.language') }, currentLocale() === 'ar' ? 'English' : 'العربية');
  const out = h(
    'button',
    {
      class: 'btn btn-ghost',
      onclick: async () => {
        await post('/auth/logout').catch(() => {});
        state.me = null;
        navigate('/login', true);
      },
    },
    t('nav.signOut'),
  );
  return h(
    'div',
    { class: `layout ${isAdmin() ? 'layout-admin' : 'layout-employee'}` },
    h('a', { class: 'skip', href: '#main' }, t('common.skipToContent')),
    h(
      'header',
      { class: 'topbar' },
      h('div', { class: 'brand' }, h('img', { class: 'logo', src: '/logo.svg', alt: '' }), h('span', null, state.me.org.name)),
      h('div', { class: 'topbar-actions' }, h('span', { class: 'who' }, state.me.user.fullName), langBtn, out),
    ),
    nav,
    h('main', { id: 'main', class: 'main', tabindex: '-1' }, content),
  );
}

async function toggleLanguage() {
  const next = currentLocale() === 'ar' ? 'en' : 'ar';
  setLocale(next);
  if (state.me) post('/me/locale', { locale: next }).catch(() => {});
  render();
}

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  state.cleanup?.();
  state.cleanup = null;
  const path = location.pathname.replace(/\/$/, '') || '/';
  if (!state.me) {
    if (path !== '/login') return navigate('/login', true);
    return mount(root, login.loginView());
  }
  const gate = state.me.gate;
  if (gate !== 'ok') return mount(root, login.gateView(gate));
  // Reception accounts only show their branch's QR code.
  if (state.me.user.role === 'reception') return location.replace('/display');
  if (path === '/' || path === '/login') return navigate(isAdmin() ? '/admin' : '/app', true);

  let match = null;
  const tables = [EMPLOYEE_ROUTES, ...(isAdmin() ? [ADMIN_ROUTES] : []), ...(isSuper() ? [SUPER_ROUTES] : [])];
  for (const routes of tables) {
    for (const [re, view] of routes) {
      const m = re.exec(path);
      if (m) {
        match = [view, m.slice(1)];
        break;
      }
    }
    if (match) break;
  }
  if (!match) return navigate(isAdmin() ? '/admin' : '/app', true);
  const container = h('div', { class: 'page' });
  mount(root, shell(container));
  try {
    const node = await match[0](...match[1]);
    if (seq !== renderSeq) return;
    if (node) mount(container, node);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      state.me = null;
      return navigate('/login', true);
    }
    mount(container, h('div', { class: 'alert alert-bad', role: 'alert' }, errorMessage(e)));
  }
  document.getElementById('main')?.focus({ preventScroll: true });
}
state.render = render;

window.addEventListener('popstate', render);
window.addEventListener('unhandledrejection', (e) => {
  if (e.reason instanceof ApiError && e.reason.status === 401) {
    state.me = null;
    navigate('/login', true);
  }
});

async function boot() {
  initLocale();
  mount(root, spinner());
  try {
    await refreshMe();
  } catch (e) {
    clear(root);
    toast(errorMessage(e), 'bad');
  }
  if (state.me?.user.locale && !localStorage.getItem('hadir.locale')) setLocale(state.me.user.locale, false);
  render();
}

boot();
