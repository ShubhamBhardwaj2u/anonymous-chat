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
  }, el('span', { className: 'id-kind', textContent: kind === 'ip' ? 'IP' : 'DEV' }), el('code', { textContent: id.slice(0, 8) }));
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

const reasonPill = (r) => el('span', { className: `pill ${r.priority || ''}`, textContent: (REASON_LABEL[r.reason] || r.reason).toUpperCase() });
const SEVERE = new Set(['underage', 'illegal']);
const section = (title, ...body) => el('section', { className: 'case-section' }, el('h4', { textContent: title }), ...body);

/** Is there still a decision to make on this case? */
const caseOpen = (r) => r.status === 'open' || (r.appeals || []).some((a) => a.status === 'open');

/** One line of a queue: enough to triage, the rest is behind Open case. */
function caseRow(r, onOpen) {
  const appealed = (r.appeals || []).some((a) => a.status === 'open');
  const lastReported = [...r.transcript].reverse().find((l) => l.by === 'reported');
  // Automatic reports carry what was detected, not words from a person.
  const snippet = r.details ? (r.source === 'filter' ? `Detected: ${r.details.replace(/^Automatic: /, '')}` : `Reporter: “${r.details}”`) : lastReported ? `Said: “${lastReported.text}”` : 'No messages were exchanged.';
  return el('div', { className: `case-row ${r.priority}` },
    el('div', { className: 'case-main' },
      el('div', { className: 'pills' },
        reasonPill(r),
        appealed ? el('span', { className: 'pill appealed', textContent: '⚖️ Appealed' }) : null,
        r.distinctReporters24h > 1 ? el('span', { className: 'pill', textContent: `${r.distinctReporters24h} reporters` }) : null,
        r.history?.length ? el('span', { className: 'pill repeat', textContent: `↻ ${r.history.length} earlier report${r.history.length > 1 ? 's' : ''}` }) : null,
        r.source === 'filter' ? el('span', { className: 'pill', textContent: 'auto-filter' }) : null,
        r.privateChat ? el('span', { className: 'pill', textContent: 'private chat' }) : null),
      el('div', { className: 'case-snippet', textContent: snippet }),
      el('div', { className: 'appeal-meta muted' }, idChip('device', r.reportedDevice), el('span', { textContent: `${when(r.createdAt)} · ${r.autoAction}` }))),
    el('div', { className: 'actions' }, btn('Open case', 'btn-primary', onOpen)));
}

/**
 * The full case: what happened, what the system did, the appeal, earlier reports, and the decision.
 * `actions` = the decision bar (null for a closed case).
 */
function reportView(r, actions = null) {
  const status = r.status === 'open' ? null : el('span', { className: 'pill', textContent: `${r.status}${r.resolution ? `: ${r.resolution}` : ''}` });
  return el('article', { className: `report ${r.priority}` },
    el('header', {},
      el('div', { className: 'pills' },
        reasonPill(r),
        el('span', { className: 'pill', textContent: `${r.distinctReporters24h} reporter(s) / 24h` }),
        el('span', { className: 'pill', textContent: r.source === 'filter' ? 'auto-filter' : 'user report' }),
        r.privateChat ? el('span', { className: 'pill', textContent: 'private chat', title: 'From a private chat link, not a random match' }) : null,
        status,
        el('span', { className: 'muted', textContent: when(r.createdAt) })),
      el('div', { className: 'who-ids' },
        el('span', { className: 'muted', textContent: 'Reported ' }), idChip('device', r.reportedDevice), idChip('ip', r.reportedIp))),
    SEVERE.has(r.reason)
      ? el('div', { className: 'case-warning', textContent: '⚠️ Child-safety / illegal case. If there is sexual content involving a minor: ban permanently, do not dismiss, and follow Runbook 3.5 (preserve evidence, report to the authorities).' })
      : null,
    section('What happened',
      r.details ? el('p', { className: 'quote', textContent: r.source === 'filter' ? `Detected automatically: ${r.details.replace(/^Automatic: /, '')}` : `Reporter wrote: “${r.details}”` }) : null,
      r.reportedNote ? el('p', { className: 'quote', textContent: `Reported user's note to strangers: “${r.reportedNote}”` }) : null,
      r.reportedGender || r.reportedCountry ? el('p', { className: 'muted', textContent: `Reported user said they are: ${[{ f: 'woman', m: 'man', x: 'other' }[r.reportedGender], r.reportedCountry].filter(Boolean).join(' · ')}` }) : null,
      transcriptView(r)),
    section('What the system did',
      el('p', { className: 'muted', textContent: `${r.autoAction}${r.pairBlocked ? ' · these two are not matched again for 24h' : ''}` })),
    (r.appeals || []).length ? section('Appeal', ...r.appeals.map(appealView)) : null,
    r.history?.length
      ? section(`Earlier reports against this device (${r.history.length})`,
        el('div', { className: 'history' }, ...r.history.map((h) => el('button', {
          type: 'button', className: 'history-item', title: 'Open that case', onclick: () => openCase(h.id),
        }, reasonPill(h), el('span', { className: 'muted', textContent: `${when(h.createdAt)} · ${h.status}${h.resolution ? `: ${h.resolution}` : ''}` })))))
      : null,
    actions);
}

/**
 * The case screen. Opened from any tab; the decision bar is the same everywhere.
 * When opened from a queue, deciding moves straight on to the next case in it.
 */
async function openCase(id, queue = []) {
  let r;
  try { r = await api(`/reports/${id}`); } catch (e) { return toast(e.message === 'HTTP 404' ? 'That report has expired (kept 30 days).' : `Failed: ${e.message}`); }
  const dlg = $('reportDialog');
  const rest = queue.filter((q) => q !== id);
  const after = () => {
    loaders[current]();
    refreshBadges();
    if (rest.length) openCase(rest[0], rest);
    else { dlg.close(); toast('🎉 Queue done'); }
  };
  $('caseProgress').textContent = queue.length ? `${queue.length - rest.length} of ${queue.length} in this list` : '';
  $('reportDialogBody').replaceChildren(reportView(r, caseOpen(r) ? reportActions(r, after) : null));
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
}

// ------------------------------------------------------------------ overview
const SVG_NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, ...children) => {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const c of children) if (c) e.append(c);
  return e;
};
const fmt = (n) => Number(n ?? 0).toLocaleString();

/** The metrics the dashboard can chart, oldest → newest. */
const METRICS = {
  visitors: { label: 'Visitors', help: 'Different browsers that opened the site' },
  matches: { label: 'Chats', help: 'Chats started (two strangers matched)' },
  messages: { label: 'Messages', help: 'Messages sent' },
  searches: { label: 'Searches', help: 'Times someone pressed Start / New chat' },
  reports: { label: 'Reports', help: 'Reports filed (by users and the filter)' },
  bans: { label: 'Bans issued', help: 'Bans created, incl. lifted/expired (device + IP = 2)' },
};
let chartMetric = 'matches';

/** Tiny 14-day trend line for a stat tile. Single series, so no legend: the tile names it. */
function sparkline(values) {
  const w = 120, h = 32, max = Math.max(1, ...values);
  const pts = values.map((v, i) => [(i / Math.max(1, values.length - 1)) * (w - 6) + 3, h - 4 - (v / max) * (h - 10)]);
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const [lx, ly] = pts[pts.length - 1];
  return svg('svg', { viewBox: `0 0 ${w} ${h}`, class: 'spark', 'aria-hidden': 'true' },
    svg('path', { d: `${d} L${lx},${h} L3,${h} Z`, class: 'spark-area' }),
    svg('path', { d, class: 'spark-line' }),
    svg('circle', { cx: lx, cy: ly, r: 3.5, class: 'spark-dot' }));
}

/**
 * A stat tile: today's value so far, yesterday's full-day value for reference, 14-day sparkline.
 * Today is still running, so no red/green "change": comparing a half day with a full day would
 * always look like a drop in the morning.
 */
function statTile({ label, value, prev, series, onClick, suffix = '', help }) {
  return el(onClick ? 'button' : 'div', { className: `tile${onClick ? ' link' : ''}`, type: onClick ? 'button' : undefined, onclick: onClick || null, title: help || '' },
    el('span', { className: 'tile-label', textContent: label }),
    el('b', { className: 'tile-value', textContent: `${fmt(value)}${suffix}` }),
    prev === undefined || prev === null ? null : el('span', { className: 'delta', textContent: `yesterday ${fmt(prev)}${suffix}` }),
    series ? sparkline(series) : null);
}

/** Column chart for one metric over 14 days, with a hover/focus tooltip on each column. */
function columnChart(days, key) {
  const W = 900, H = 240, L = 44, R = 12, T = 16, B = 28;
  const values = days.map((d) => Number(d[key] ?? 0));
  const rawMax = Math.max(1, ...values);
  const step = Math.pow(10, Math.floor(Math.log10(rawMax)));
  let max = Math.ceil(rawMax / step) * step || 1;
  if (max % 2) max += 1; // the middle grid line must be a whole number (no "1, 1" axis)
  const slot = (W - L - R) / values.length;
  const bw = Math.min(24, slot * 0.6);
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': `${METRICS[key].label}, last ${values.length} days` });
  for (const t of [0, max / 2, max]) {
    root.append(svg('line', { x1: L, x2: W - R, y1: y(t), y2: y(t), class: 'grid-line' }));
    const lab = svg('text', { x: L - 8, y: y(t) + 4, class: 'axis-label', 'text-anchor': 'end' });
    lab.textContent = t >= 10000 ? `${Math.round(t / 1000)}K` : fmt(Math.round(t));
    root.append(lab);
  }
  const tip = $('chartTip');
  values.forEach((v, i) => {
    const x = L + slot * i + (slot - bw) / 2;
    const top = y(v), h = Math.max(0, y(0) - top);
    const r = Math.min(4, h);
    // 4px rounded data-end, square at the baseline
    const d = h <= 0 ? '' : `M${x},${y(0)} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${y(0)} Z`;
    const g = svg('g', { class: 'col', tabindex: '0', 'aria-label': `${days[i].date}: ${fmt(v)} ${METRICS[key].label}` },
      svg('rect', { x: L + slot * i, y: T, width: slot, height: H - T - B, class: 'hit' }),
      d ? svg('path', { d, class: `bar${i === values.length - 1 ? ' today' : ''}` }) : null);
    const show = () => {
      tip.replaceChildren(el('b', { textContent: fmt(v) }), el('span', { textContent: ` ${METRICS[key].label}` }), el('div', { className: 'muted', textContent: i === values.length - 1 ? `${days[i].date} (today so far)` : days[i].date }));
      const box = root.getBoundingClientRect();
      const frac = (x + bw / 2) / W;
      tip.style.left = `${frac * box.width}px`;
      // keep the tooltip inside the chart at both edges
      tip.style.transform = `translate(${frac > 0.85 ? '-100%' : frac < 0.15 ? '0%' : '-50%'}, calc(-100% - 10px))`;
      tip.style.top = `${(top / H) * box.height}px`;
      tip.hidden = false;
      g.classList.add('hover');
    };
    const hide = () => { tip.hidden = true; g.classList.remove('hover'); };
    g.addEventListener('pointerenter', show); g.addEventListener('focus', show);
    g.addEventListener('pointerleave', hide); g.addEventListener('blur', hide);
    root.append(g);
    if (i % 2 === values.length % 2 || i === values.length - 1) {
      const lab = svg('text', { x: L + slot * i + slot / 2, y: H - 8, class: 'axis-label', 'text-anchor': 'middle' });
      lab.textContent = i === values.length - 1 ? 'Today' : days[i].date.slice(5);
      root.append(lab);
    }
  });
  // Direct label on today's column only (selective labelling).
  const last = values[values.length - 1];
  const tl = svg('text', { x: L + slot * (values.length - 1) + slot / 2, y: y(last) - 6, class: 'value-label', 'text-anchor': 'middle' });
  tl.textContent = fmt(last);
  root.append(tl);
  return root;
}

let lastOverview = null;
function renderTrend() {
  const o = lastOverview;
  if (!o) return;
  const days = [...o.days].reverse(); // oldest → newest
  $('metricChips').replaceChildren(...Object.entries(METRICS).map(([key, m]) => el('button', {
    type: 'button', className: `chip${chartMetric === key ? ' active' : ''}`, textContent: m.label, title: m.help,
    onclick: () => { chartMetric = key; renderTrend(); },
  })));
  const total = days.reduce((n, d) => n + Number(d[chartMetric] ?? 0), 0);
  $('trendTitle').textContent = `${METRICS[chartMetric].label} · last 14 days`;
  $('trendTotal').textContent = `${fmt(total)} total`;
  $('trendChart').replaceChildren(columnChart(days, chartMetric));
}

async function loadOverview() {
  const [o, reports] = await Promise.all([api('/overview'), api('/reports')]);
  lastOverview = o;
  const days = [...o.days].reverse();
  const today = o.days[0] || {}, yesterday = o.days[1] || {};
  const series = (k) => days.map((d) => Number(d[k] ?? 0));
  const rate = (a, b) => (Number(b) ? (Number(a) / Number(b)) * 100 : 0);

  // Live
  $('liveOnline').textContent = fmt(o.online);
  $('sysOnline').textContent = fmt(o.online);
  $('liveQueue').textContent = `${fmt(o.queue.random)} waiting for a match`;
  $('liveUpdated').textContent = `updated ${new Date().toLocaleTimeString()}`;

  // Needs attention
  const att = [
    ['Open reports', o.openReports.total, o.openReports.high ? `${o.openReports.high} high priority` : 'none high priority', 'reports', o.openReports.high > 0],
    ['Open appeals', o.openAppeals, 'waiting for a decision', 'appeals', false],
    ['Active bans', o.activeBans, 'in force right now', 'bans', false],
  ];
  $('attention').replaceChildren(...att.map(([label, n, sub, tab, urgent]) => el('button', {
    type: 'button', className: `att${urgent ? ' urgent' : ''}${n ? '' : ' zero'}`, onclick: () => openTab(tab),
  }, el('b', { textContent: fmt(n) }), el('span', { textContent: label }), el('small', { className: 'muted', textContent: sub }))));
  const top = reports.slice(0, 4);
  const queue = reports.map((r) => r.id);
  $('topCases').replaceChildren(...[].concat(top.length
    ? [...top.map((r) => caseRow(r, () => openCase(r.id, queue))),
      reports.length > top.length ? el('button', { type: 'button', className: 'link-more', textContent: `See all ${reports.length} open reports →`, onclick: () => openTab('reports') }) : null]
    : [el('p', { className: 'muted', textContent: '🎉 Nothing waiting. All reports are handled.' })]).filter(Boolean));

  // Today
  $('kpis').replaceChildren(
    statTile({ label: 'Visitors', value: today.visitors, prev: yesterday.visitors, series: series('visitors'), help: METRICS.visitors.help }),
    statTile({ label: 'Searches', value: today.searches, prev: yesterday.searches, series: series('searches'), help: METRICS.searches.help }),
    statTile({ label: 'Chats', value: today.matches, prev: yesterday.matches, series: series('matches'), help: METRICS.matches.help }),
    statTile({ label: 'Messages', value: today.messages, prev: yesterday.messages, series: series('messages'), help: METRICS.messages.help }),
    statTile({ label: 'Match rate', value: Math.round(rate(today.matches, today.searches)), prev: Math.round(rate(yesterday.matches, yesterday.searches)), suffix: '%', series: days.map((d) => rate(d.matches, d.searches)), help: 'Chats ÷ searches. Low = people wait or give up.' }),
    statTile({ label: 'Women', value: Math.round(rate(today.byGender?.f ?? 0, today.searches)), prev: Math.round(rate(yesterday.byGender?.f ?? 0, yesterday.searches)), suffix: '%', series: days.map((d) => rate(d.byGender?.f ?? 0, d.searches)), help: `Share of searches by people who said "woman". Today: ${fmt(today.byGender?.f ?? 0)} women · ${fmt(today.byGender?.m ?? 0)} men · ${fmt(today.byGender?.x ?? 0)} other · ${fmt(today.byGender?.u ?? 0)} not said` }),
    statTile({ label: 'Reports', value: today.reports, prev: yesterday.reports, series: series('reports'), onClick: () => openTab('reports'), help: 'Open the Reports tab' }),
    statTile({ label: 'Reports / 100 chats', value: Number(rate(today.reports, today.matches).toFixed(1)), prev: Number(rate(yesterday.reports, yesterday.matches).toFixed(1)), series: days.map((d) => rate(d.reports, d.matches)), help: 'Safety health. Rising = more abuse or a spam wave.' }),
  );

  renderTrend();
  $('days').replaceChildren(
    ...o.days.map((d) =>
      el('tr', {}, el('td', { textContent: d.date }),
        ...['visitors', 'searches', 'matches', 'messages', 'reports', 'bans'].map((k) => el('td', { className: 'num', textContent: fmt(d[k]) })))),
  );
}

// ------------------------------------------------------------------- reports
async function resolve(id, action, minutes = null, includeIp = false, note = '', after = () => { loaders[current](); refreshBadges(); }) {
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
  const note = el('input', { type: 'text', className: 'note', maxLength: 500, placeholder: 'Note for the record (optional): why you decided this' });
  const appealed = (r.appeals || []).some((a) => a.status === 'open');
  const go = (action, minutes = null) => resolve(r.id, action, minutes, ipBox.checked, note.value.trim(), after);
  return el('div', { className: 'decision-wrap' },
    el('h4', { textContent: 'Decision' }),
    note,
    el('div', { className: 'decision' },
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
        btn('Ban 24h', 'btn-danger', () => go('ban', 1440)),
        btn('Ban 7d', 'btn-danger', () => go('ban', 10080)),
        btn('Ban permanently', 'btn-danger', () => confirm('Permanent ban?') && go('ban', null)),
        el('label', { className: 'muted ipbox', title: 'IP bans are capped at 1 hour: an IP can be shared by many people' }, ipBox, ' also ban IP (max 1h)'))));
}

let reportFilter = 'all';
const REPORT_FILTERS = {
  all: ['All', () => true],
  high: ['High priority', (r) => r.priority === 'high'],
  appealed: ['Appealed', (r) => (r.appeals || []).some((a) => a.status === 'open')],
  repeat: ['Repeat offenders', (r) => (r.history || []).length > 0],
};

async function loadReports() {
  const reports = await api('/reports');
  $('reportCount').textContent = reports.length || '';
  $('reportFilters').replaceChildren(...Object.entries(REPORT_FILTERS).map(([key, [label, fn]]) => el('button', {
    type: 'button',
    className: `chip${reportFilter === key ? ' active' : ''}`,
    textContent: `${label} (${reports.filter(fn).length})`,
    onclick: () => { reportFilter = key; loadReports(); },
  })));
  const shown = reports.filter(REPORT_FILTERS[reportFilter][1]);
  if (!shown.length) {
    return $('reportList').replaceChildren(el('p', { className: 'muted', textContent: reports.length ? 'Nothing in this filter.' : '🎉 No open reports.' }));
  }
  const queue = shown.map((r) => r.id);
  $('reportList').replaceChildren(...shown.map((r) => caseRow(r, () => openCase(r.id, queue))));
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
          ? btn('Open case', 'btn-primary', () => openCase(a.report.id, appeals.filter((x) => x.report).map((x) => x.report.id)))
          : a.reportId
            ? [el('span', { className: 'muted', textContent: 'report expired · ' }), btn('Lift ban', '', () => decideAppeal(a.id, 'accept')), btn('Keep ban', 'btn-danger', () => decideAppeal(a.id, 'reject'))]
            : [el('span', { className: 'muted', textContent: 'manual ban · ' }), btn('Lift ban', '', () => decideAppeal(a.id, 'accept')), btn('Keep ban', 'btn-danger', () => decideAppeal(a.id, 'reject'))]))),
  );
}

// ---------------------------------------------------------------------- bans
/** Lift a ban set by hand (bans from a report are decided on their case). */
async function liftBan(b) {
  if (!confirm(`Lift this ${b.kind} ban?`)) return;
  await api(`/bans/${b.kind}/${b.id}`, { method: 'DELETE' });
  toast('Ban lifted');
  loadBans();
}

async function loadBans() {
  const bans = await api('/bans');
  // One row per case: a severe report bans the device AND the IP, which is one decision.
  const rows = [];
  const byReport = new Map();
  for (const b of bans.sort((x, y) => y.createdAt - x.createdAt)) {
    if (!b.reportId) { rows.push([b]); continue; }
    if (!byReport.has(b.reportId)) { byReport.set(b.reportId, []); rows.push(byReport.get(b.reportId)); }
    byReport.get(b.reportId).push(b);
  }
  const order = (x) => (x.kind === 'device' ? 0 : 1);
  rows.forEach((g) => g.sort((x, y) => order(x) - order(y)));
  $('banList').replaceChildren(
    ...rows.map((g) => {
      const b = g[0];
      const ends = g.map((x) => (g.length > 1 ? `${x.kind === 'ip' ? 'IP' : 'device'}: ` : '') + remaining(x.until)).join(' · ');
      return el('tr', {},
        el('td', {}, el('div', { className: 'who-ids' }, ...g.map((x) => idChip(x.kind, x.id)))),
        el('td', { textContent: b.reason }),
        el('td', { textContent: b.source === 'auto' ? 'automatic' : b.source === 'admin' ? 'moderator' : b.source }),
        el('td', { textContent: when(b.createdAt) }),
        el('td', { title: g.map((x) => when(x.until)).join(' / '), textContent: ends }),
        el('td', { className: 'actions' },
          b.reportId ? btn('Open case', 'btn-primary', () => openCase(b.reportId)) : btn('Lift ban', '', () => liftBan(b))));
    }),
  );
  if (!rows.length) $('banList').append(el('tr', {}, el('td', { colSpan: 6, className: 'muted', textContent: 'No active bans.' })));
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
  document.body.classList.remove('authed');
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
    document.body.classList.add('authed');
    openTab('overview');
    refreshBadges();
  } catch {
    $('loginError').classList.remove('hidden');
  }
}

/** The red counters on the Reports and Appeals tabs. */
function refreshBadges() {
  api('/overview').then((o) => { $('appealCount').textContent = o.openAppeals || ''; $('sysOnline').textContent = fmt(o.online); }).catch(() => {});
  api('/reports').then((r) => { $('reportCount').textContent = r.length || ''; }).catch(() => {});
}

$('login').addEventListener('submit', (e) => { e.preventDefault(); token = $('token').value.trim(); login(); });
$('logout').addEventListener('click', logout);
$('themeBtn').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('theme', JSON.stringify(next)); } catch { /* private mode */ }
});
document.querySelectorAll('#tabs [data-tab]').forEach((b) => b.addEventListener('click', () => openTab(b.dataset.tab)));
setInterval(() => {
  if (!token || document.hidden || $('reportDialog').open) return;
  loaders[current]().catch(() => {});
  refreshBadges();
}, 15000);
if (token) login();
