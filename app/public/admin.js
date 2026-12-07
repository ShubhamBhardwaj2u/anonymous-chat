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
  for (const c of children.flat()) if (c !== null && c !== undefined) e.append(c);
  return e;
};
const when = (ms) => (ms ? new Date(ms).toLocaleString() : '—');

// ------------------------------------------------------------------- helpers
const REASON_LABEL = {
  spam: 'Spam', harassment: 'Harassment', sexual: 'Sexual', hate: 'Hate', underage: 'Underage', illegal: 'Illegal', other: 'Other',
};

/** Long hashes are unreadable: show a short, labelled, colour-coded id. Hover for the full value, click to copy. */
function idChip(kind, id) {
  if (!id) return el('span', { className: 'muted', textContent: '—' });
  const label = kind === 'ip' ? 'IP' : 'Device';
  return el('button', {
    type: 'button',
    className: `id-chip ${kind === 'ip' ? 'ip' : 'device'}`,
    title: `${label} ${id}\nClick to copy`,
    onclick: () => navigator.clipboard?.writeText(id).then(() => toast(`${label} id copied`)),
  }, el('span', { className: 'id-kind', textContent: kind === 'ip' ? '🌐 IP' : '📱 Device' }), el('code', { textContent: id.slice(0, 8) }));
}

function remaining(until) {
  if (!until) return 'permanent';
  const m = Math.max(0, Math.round((until - Date.now()) / 60000));
  return m >= 1440 ? `${Math.round(m / 1440)}d left` : m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m left` : `${m}m left`;
}

const btn = (label, cls, fn) => el('button', { className: `btn ${cls}`, textContent: label, onclick: fn });

function transcriptView(r) {
  const tx = el('div', { className: 'transcript' });
  if (!r.transcript.length) tx.append(el('div', { className: 'muted', textContent: 'No messages were exchanged.' }));
  for (const l of r.transcript) {
    tx.append(el('div', { className: l.by }, el('span', { className: 'who', textContent: l.by === 'reported' ? 'Reported:' : 'Reporter:' }), l.text));
  }
  return tx;
}

function appealView(a) {
  return el('div', { className: `appeal ${a.status}` },
    el('div', {},
      el('b', { textContent: '⚖️ Appeal from the reported user ' }),
      el('span', { className: 'muted', textContent: `${when(a.createdAt)}${a.status !== 'open' ? ` · ${a.resolution}` : ''}` })),
    el('div', { className: 'appeal-text', textContent: `“${a.text}”` }));
}

/**
 * One report with all its context: who, why, what was said, what the system did, appeals.
 * `actions` = the moderation buttons to show under it (none in read-only views).
 */
function reportView(r, actions = null) {
  const status = r.status === 'open' ? '' : el('span', { className: 'pill', textContent: `${r.status}${r.resolution ? `: ${r.resolution}` : ''}` });
  return el('article', { className: `report ${r.priority}` },
    el('header', {},
      el('div', { className: 'pills' },
        el('span', { className: `pill ${r.priority}`, textContent: (REASON_LABEL[r.reason] || r.reason).toUpperCase() }),
        el('span', { className: 'pill', textContent: `${r.distinctReporters24h} reporter(s) / 24h` }),
        el('span', { className: 'pill', textContent: r.source === 'filter' ? 'auto-filter' : 'user report' }),
        status,
        el('span', { className: 'muted', textContent: when(r.createdAt) })),
      el('div', { className: 'who-ids' },
        el('span', { className: 'muted', textContent: 'Reported ' }), idChip('device', r.reportedDevice), idChip('ip', r.reportedIp))),
    r.details ? el('p', { textContent: `Reporter wrote: “${r.details}”` }) : '',
    el('p', { className: 'muted', textContent: `Automatic action: ${r.autoAction}${r.pairBlocked ? ' · pair still blocked' : ''}` }),
    transcriptView(r),
    ...(r.appeals || []).map(appealView),
    actions || '');
}

/** Is there still a decision to make on this case? */
const caseOpen = (r) => r.status === 'open' || (r.appeals || []).some((a) => a.status === 'open');

/** The case pop-up, used from the Appeals and Bans tabs: same card, same actions as the Reports tab. */
async function openCase(id) {
  let r;
  try { r = await api(`/reports/${id}`); } catch (e) { return toast(e.message === 'HTTP 404' ? 'That report has expired (kept 30 days).' : `Failed: ${e.message}`); }
  const dlg = $('reportDialog');
  const after = () => { dlg.close(); loaders[current](); refreshBadges(); };
  $('reportDialogBody').replaceChildren(reportView(r, caseOpen(r) ? reportActions(r, after) : null));
  dlg.showModal();
}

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
      ['Reports today', today.reports],
      ['Active bans', o.activeBans, 'bans'],
      ['Open appeals', o.openAppeals, 'appeals'],
    ].map(([label, v, tab]) => el('div', { className: `kpi${tab ? ' link' : ''}`, onclick: tab ? () => openTab(tab) : null },
      el('b', { textContent: Number(v ?? 0).toLocaleString() }), el('span', { textContent: label }))),
  );
  $('days').replaceChildren(
    ...o.days.map((d) =>
      el('tr', {}, el('td', { textContent: d.date }),
        ...['visitors', 'searches', 'matches', 'messages', 'reports', 'bans'].map((k) => el('td', { className: 'num', textContent: Number(d[k]).toLocaleString() }))),
    ),
  );
}

// ------------------------------------------------------------------- reports
async function resolve(id, action, minutes = null, includeIp = false, after = () => { loaders[current](); refreshBadges(); }) {
  const note = action === 'dismiss' ? '' : prompt('Optional note for the audit trail:') ?? '';
  await api(`/reports/${id}/resolve`, { method: 'POST', body: JSON.stringify({ action, minutes, includeIp, note }) });
  toast(action === 'ban' ? 'User banned' : action === 'unban_and_dismiss' ? 'False report undone' : 'Case closed');
  after();
}

/**
 * The one set of decisions for a case. Every way of acting on a report, an appeal or a
 * report-caused ban goes through here, so the outcome is always the same:
 *   Close           → no further action; automatic cooldown runs out; appeal answered "ban kept"
 *   False report    → lift bans + pair block + escalation count; appeal accepted
 *   Ban 24h/7d/perm → longer ban; appeal rejected
 */
function reportActions(r, after) {
  // Bans hit the device. Ticking this also bans the IP for up to an hour: use it for
  // severe cases only, since one mobile IP can be shared by thousands of people.
  const ipBox = el('input', { type: 'checkbox' });
  const withIp = () => ipBox.checked;
  const appealed = (r.appeals || []).some((a) => a.status === 'open');
  const go = (action, minutes, ip) => resolve(r.id, action, minutes, ip, after);
  return el('div', { className: 'decision' },
    el('div', { className: 'actions' },
      el('button', {
        className: 'btn',
        textContent: appealed ? 'Reject appeal & close' : 'Close, no further action',
        title: 'Any automatic cooldown runs out on its own. The report stops counting toward future cooldowns.',
        onclick: () => go('dismiss'),
      }),
      el('button', {
        className: 'btn',
        textContent: appealed ? 'Accept appeal: false report' : 'False report: undo everything',
        title: 'Lifts the bans and the pair block this report caused, and removes it from the escalation count',
        onclick: () => go('unban_and_dismiss'),
      })),
    el('div', { className: 'actions' },
      btn('Ban 24h', 'btn-danger', () => go('ban', 1440, withIp())),
      btn('Ban 7d', 'btn-danger', () => go('ban', 10080, withIp())),
      btn('Ban permanently', 'btn-danger', () => confirm('Permanent ban?') && go('ban', null, withIp())),
      el('label', { className: 'muted ipbox', title: 'IP bans are capped at 1 hour: an IP can be shared by many people' }, ipBox, ' also ban IP (max 1h)')));
}

async function loadReports() {
  const reports = await api('/reports');
  $('reportCount').textContent = reports.length || '';
  if (!reports.length) return $('reportList').replaceChildren(el('p', { className: 'muted', textContent: '🎉 No open reports.' }));
  $('reportList').replaceChildren(...reports.map((r) => reportView(r, reportActions(r))));
}

// ------------------------------------------------------------------- appeals
/** Only for bans set by hand: there is no report, so the appeal is the whole case. */
async function decideAppeal(id, action) {
  const note = prompt(action === 'accept' ? 'Lift the ban. Optional note:' : 'Keep the ban. Optional note:');
  if (note === null) return;
  await api(`/appeals/${id}/resolve`, { method: 'POST', body: JSON.stringify({ action, note }) });
  toast(action === 'accept' ? 'Appeal accepted, ban lifted' : 'Appeal rejected, ban kept');
  loadAppeals();
  refreshBadges();
}

/** A queue of appeals, one line each. Decisions are made on the case (Open case), like everywhere else. */
async function loadAppeals() {
  const appeals = await api('/appeals');
  $('appealCount').textContent = appeals.length || '';
  if (!appeals.length) return $('appealList').replaceChildren(el('p', { className: 'muted', textContent: '🎉 No open appeals.' }));
  $('appealList').replaceChildren(
    ...appeals.map((a) => el('div', { className: 'appeal-row' },
      el('div', { className: 'appeal-main' },
        el('div', { className: 'appeal-text', textContent: `⚖️ “${a.text}”` }),
        el('div', { className: 'appeal-meta muted' },
          a.report ? el('span', { className: `pill ${a.report.priority}`, textContent: (REASON_LABEL[a.report.reason] || a.report.reason).toUpperCase() }) : '',
          idChip(a.ban.kind, a.ban.id),
          el('span', { textContent: `${a.banActive ? remaining(a.ban.until) : 'ban already over'} · appealed ${when(a.createdAt)}` }))),
      el('div', { className: 'actions' },
        a.report
          ? btn('Open case', 'btn-primary', () => openCase(a.report.id))
          : a.reportId
            ? [el('span', { className: 'muted', textContent: 'report expired · ' }), btn('Lift ban', '', () => decideAppeal(a.id, 'accept')), btn('Keep ban', 'btn-danger', () => decideAppeal(a.id, 'reject'))]
            : [el('span', { className: 'muted', textContent: 'manual ban · ' }), btn('Lift ban', '', () => decideAppeal(a.id, 'accept')), btn('Keep ban', 'btn-danger', () => decideAppeal(a.id, 'reject'))]))),
  );
}

// ---------------------------------------------------------------------- bans
async function loadBans() {
  const bans = await api('/bans');
  bans.sort((a, b) => b.createdAt - a.createdAt);
  $('banList').replaceChildren(
    ...bans.map((b) =>
      el('tr', {},
        el('td', {}, idChip(b.kind, b.id)),
        el('td', { textContent: b.reason }),
        el('td', { textContent: b.source }),
        el('td', { textContent: when(b.createdAt) }),
        el('td', { title: b.until ? when(b.until) : '', textContent: remaining(b.until) }),
        // A ban caused by a report is decided on its case, so the report, appeal and ban never disagree.
        // Only bans set by hand (no report) are lifted here.
        el('td', { className: 'actions' },
          b.reportId
            ? btn('Open case', '', () => openCase(b.reportId))
            : btn('Lift ban', '', async () => {
              if (!confirm(`Lift this ${b.kind} ban?`)) return;
              await api(`/bans/${b.kind}/${b.id}`, { method: 'DELETE' });
              toast('Ban lifted');
              loadBans();
            })))),
  );
  if (!bans.length) $('banList').append(el('tr', {}, el('td', { colSpan: 6, className: 'muted', textContent: 'No active bans.' })));
}

// ------------------------------------------------------------------ feedback
async function loadFeedback() {
  const items = await api('/feedback');
  $('feedbackList').replaceChildren(
    ...(items.length ? items : [{ text: 'No feedback yet.', kind: '', ts: 0 }]).map((f) =>
      el('div', { className: 'fb' },
        el('b', { textContent: `${f.kind} ` }),
        el('span', { className: 'muted', textContent: f.ts ? when(f.ts) : '' }),
        f.kind === 'appeal' ? el('span', { className: 'muted', textContent: ' · sender was not banned when they wrote this' }) : '',
        el('div', { textContent: f.text }))),
  );
}

// ---------------------------------------------------------------------- shell
const loaders = { overview: loadOverview, reports: loadReports, appeals: loadAppeals, bans: loadBans, feedback: loadFeedback };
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
    refreshBadges();
  } catch {
    $('loginError').classList.remove('hidden');
  }
}

/** The red counters on the Reports and Appeals tabs. */
function refreshBadges() {
  api('/overview').then((o) => { $('appealCount').textContent = o.openAppeals || ''; }).catch(() => {});
  api('/reports').then((r) => { $('reportCount').textContent = r.length || ''; }).catch(() => {});
}

$('login').addEventListener('submit', (e) => { e.preventDefault(); token = $('token').value.trim(); login(); });
$('logout').addEventListener('click', logout);
document.querySelectorAll('#tabs [data-tab]').forEach((b) => b.addEventListener('click', () => openTab(b.dataset.tab)));
setInterval(() => {
  if (!token || document.hidden || $('reportDialog').open) return;
  loaders[current]().catch(() => {});
  refreshBadges();
}, 15000);
if (token) login();
