// Moderator console. Talks to /api/admin with a bearer token kept only in this tab.
const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('adminToken') || '';

function toast(t) {
  const d = document.createElement('div');
  d.className = 'toast';
  d.textContent = t;
  $('toasts').append(d);
  setTimeout(() => d.remove(), 3000);
}

async function api(path, opts = {}) {
  const res = await fetch(`/api/admin${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  if (res.status === 401 || res.status === 404) { logout(); throw new Error('unauthorized'); }
  if (res.status === 403 || res.status === 429) {
    const body = await res.json().catch(() => ({}));
    const msg = {
      weak_admin_token: 'ADMIN_TOKEN is too short to use over the internet. Set one of 32+ characters and restart.',
      locked_out: 'Too many wrong tokens from this network. Try again in an hour.',
    }[body.error] || 'Too many requests. Slow down.';
    logout(msg);
    throw new Error('unauthorized');
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  for (const c of children) e.append(c);
  return e;
};
const when = (ms) => (ms ? new Date(ms).toLocaleString() : '—');

// ------------------------------------------------------------------ overview
async function loadOverview() {
  const o = await api('/overview');
  const today = o.days[0] || {};
  $('kpis').replaceChildren(
    ...[
      ['Online now', o.online],
      ['Waiting in queue', o.queue.random],
      ['Visitors today', today.visitors],
      ['Chats today', today.matches],
      ['Messages today', today.messages],
      ['Reports today', today.reports],
    ].map(([label, v]) => el('div', { className: 'kpi' }, el('b', { textContent: Number(v ?? 0).toLocaleString() }), el('span', { textContent: label }))),
  );
  $('days').replaceChildren(
    ...o.days.map((d) =>
      el('tr', {}, el('td', { textContent: d.date }),
        ...['visitors', 'searches', 'matches', 'messages', 'reports', 'bans'].map((k) => el('td', { className: 'num', textContent: Number(d[k]).toLocaleString() }))),
    ),
  );
}

// ------------------------------------------------------------------- reports
async function resolve(id, action, minutes = null, includeIp = false) {
  const note = action === 'dismiss' ? '' : prompt('Optional note for the audit trail:') ?? '';
  await api(`/reports/${id}/resolve`, { method: 'POST', body: JSON.stringify({ action, minutes, includeIp, note }) });
  toast(action === 'ban' ? 'User banned' : 'Report closed');
  loadReports();
}

async function loadReports() {
  const reports = await api('/reports');
  $('reportCount').textContent = reports.length || '';
  if (!reports.length) return $('reportList').replaceChildren(el('p', { className: 'muted', textContent: '🎉 No open reports.' }));
  $('reportList').replaceChildren(
    ...reports.map((r) => {
      const tx = el('div', { className: 'transcript' });
      if (!r.transcript.length) tx.append(el('div', { className: 'muted', textContent: 'No messages were exchanged.' }));
      for (const l of r.transcript) {
        tx.append(el('div', { className: l.by }, el('span', { className: 'who', textContent: l.by === 'reported' ? 'Reported:' : 'Reporter:' }), l.text));
      }
      const btn = (label, cls, fn) => el('button', { className: `btn ${cls}`, textContent: label, onclick: fn });
      // Bans hit the device. Ticking this also bans the IP for up to an hour: use it for
      // severe cases only, since one mobile IP can be shared by thousands of people.
      const ipBox = el('input', { type: 'checkbox' });
      const withIp = () => ipBox.checked;
      return el('article', { className: `report ${r.priority}` },
        el('header', {},
          el('div', {},
            el('span', { className: `pill ${r.priority}`, textContent: r.reason.toUpperCase() }), ' ',
            el('span', { className: 'pill', textContent: `${r.distinctReporters24h} reporter(s) / 24h` }), ' ',
            el('span', { className: 'pill', textContent: r.source === 'filter' ? 'auto-filter' : 'user report' }), ' ',
            el('span', { className: 'muted', textContent: when(r.createdAt) })),
          el('code', { textContent: `device ${r.reportedDevice?.slice(0, 12) ?? '?'}…`, title: `Device ${r.reportedDevice}\nIP hash ${r.reportedIp}` })),
        r.details ? el('p', { textContent: `“${r.details}”` }) : '',
        el('p', { className: 'muted', textContent: `Automatic action: ${r.autoAction}` }),
        tx,
        el('div', { className: 'actions' },
          btn('Dismiss', '', () => resolve(r.id, 'dismiss')),
          btn('Dismiss + lift cooldown', '', () => resolve(r.id, 'unban_and_dismiss')),
          btn('Ban 24h', 'btn-danger', () => resolve(r.id, 'ban', 1440, withIp())),
          btn('Ban 7d', 'btn-danger', () => resolve(r.id, 'ban', 10080, withIp())),
          btn('Ban permanently', 'btn-danger', () => confirm('Permanent ban?') && resolve(r.id, 'ban', null, withIp())),
          el('label', { className: 'muted', title: 'IP bans are capped at 1 hour: an IP can be shared by many people' }, ipBox, ' also ban IP (max 1h)')));
    }),
  );
}

// ---------------------------------------------------------------------- bans
async function loadBans() {
  const bans = await api('/bans');
  $('banList').replaceChildren(
    ...bans.map((b) =>
      el('tr', {},
        el('td', { textContent: b.kind }),
        el('td', {}, el('code', { textContent: b.id })),
        el('td', { textContent: b.reason }),
        el('td', { textContent: b.source }),
        el('td', { textContent: when(b.createdAt) }),
        el('td', { textContent: b.until ? when(b.until) : 'permanent' }),
        el('td', {}, el('button', {
          className: 'btn', textContent: 'Unban',
          onclick: async () => { await api(`/bans/${b.kind}/${b.id}`, { method: 'DELETE' }); toast('Unbanned'); loadBans(); },
        })))),
  );
  if (!bans.length) $('banList').append(el('tr', {}, el('td', { colSpan: 7, className: 'muted', textContent: 'No active bans.' })));
}

// ------------------------------------------------------------------ feedback
async function loadFeedback() {
  const items = await api('/feedback');
  $('feedbackList').replaceChildren(
    ...(items.length ? items : [{ text: 'No feedback yet.', kind: '', ts: 0 }]).map((f) =>
      el('div', { className: 'fb' },
        el('b', { textContent: `${f.kind} ` }),
        el('span', { className: 'muted', textContent: f.ts ? when(f.ts) : '' }),
        el('div', { textContent: f.text }),
        // Appeals carry the sender's device and IP hash, so the right ban can be lifted from here.
        f.kind === 'appeal' && (f.dev || f.ip)
          ? el('div', { className: 'actions' },
            ...(f.dev ? [el('button', { className: 'btn', textContent: 'Lift device ban', onclick: () => unbanFrom('device', f.dev) })] : []),
            ...(f.ip ? [el('button', { className: 'btn', textContent: 'Lift IP ban', onclick: () => unbanFrom('ip', f.ip) })] : []))
          : '')),
  );
}

async function unbanFrom(kind, id) {
  const { removed } = await api(`/bans/${kind}/${id}`, { method: 'DELETE' });
  toast(removed ? `${kind === 'device' ? 'Device' : 'IP'} ban lifted` : `No active ${kind} ban`);
}

// ---------------------------------------------------------------------- shell
const loaders = { overview: loadOverview, reports: loadReports, bans: loadBans, feedback: loadFeedback };
let current = 'overview';

function openTab(name) {
  current = name;
  document.querySelectorAll('#tabs [data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== name));
  loaders[name]().catch((e) => e.message !== 'unauthorized' && toast(`Failed to load: ${e.message}`));
}

function logout(message) {
  if (typeof message === 'string') {
    $('loginError').textContent = message;
    $('loginError').classList.remove('hidden');
  }
  token = '';
  sessionStorage.removeItem('adminToken');
  $('tabs').hidden = true;
  document.querySelectorAll('.tab').forEach((t) => t.classList.add('hidden'));
  $('login').classList.remove('hidden');
}

async function login() {
  // logout(message) replaces this text for lockouts / weak tokens; plain failures say "Wrong token."
  $('loginError').textContent = 'Wrong token.';
  try {
    await api('/overview');
    sessionStorage.setItem('adminToken', token);
    $('login').classList.add('hidden');
    $('tabs').hidden = false;
    openTab('overview');
    api('/reports').then((r) => { $('reportCount').textContent = r.length || ''; }).catch(() => {});
  } catch {
    $('loginError').classList.remove('hidden');
  }
}

$('login').addEventListener('submit', (e) => { e.preventDefault(); token = $('token').value.trim(); login(); });
$('logout').addEventListener('click', logout);
document.querySelectorAll('#tabs [data-tab]').forEach((b) => b.addEventListener('click', () => openTab(b.dataset.tab)));
setInterval(() => { if (token && !document.hidden) loaders[current]().catch(() => {}); }, 15000);
if (token) login();
