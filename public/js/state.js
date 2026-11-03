// Shared app state and navigation, kept separate to avoid circular imports between views.
export const state = {
  me: null,
  render: null,
};

export function navigate(path, replace = false) {
  if (replace) history.replaceState(null, '', path);
  else history.pushState(null, '', path);
  state.render?.();
}

export function link(path, label, attrs = {}) {
  const a = document.createElement('a');
  a.href = path;
  a.textContent = label;
  for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
  a.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(path);
  });
  return a;
}

export function isAdmin() {
  return state.me && (state.me.user.role === 'admin' || state.me.user.role === 'super_admin');
}

export function isSuper() {
  return state.me && state.me.user.role === 'super_admin';
}
