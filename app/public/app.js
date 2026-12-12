/* global io, turnstile */
// Anonymous Chat – client. Plain ES modules, no build step.

const $ = (id) => document.getElementById(id);
const els = {
  home: $('home'), chat: $('chat'), banned: $('banned'),
  online: $('onlineCount'), onlineBox: document.querySelector('.online'), status: $('statusText'), statusBar: document.querySelector('.chat-status'), messages: $('messages'), typing: $('typing'), typingText: $('typingText'),
  input: $('input'), send: $('sendBtn'), skip: $('skipBtn'), report: $('reportBtn'), safeBtn: $('safeBtn'), composer: $('composer'),
  note: $('noteInput'), noteCount: $('noteCount'), noteError: $('noteError'),
  genderSeg: $('genderSeg'), country: $('countrySelect'),
  plusBtn: $('plusBtn'), plusModal: $('plusModal'),
  wantSeg: $('wantSeg'), wantHint: $('wantHint'), onlyRow: $('onlyRow'), onlyCheck: $('onlyCheck'),
  tagList: $('tagList'), tagBox: $('tagBox'), interest: $('interestInput'), start: $('startBtn'),
  ageModal: $('ageModal'), ageForm: $('ageForm'), ageCheck: $('ageCheck'), ageError: $('ageError'),
  reportModal: $('reportModal'), reportForm: $('reportForm'), reportDetails: $('reportDetails'),
  feedbackModal: $('feedbackModal'), feedbackForm: $('feedbackForm'), feedbackError: $('feedbackError'), feedbackSend: $('feedbackSend'), feedbackText: $('feedbackText'), feedbackKind: $('feedbackKind'),
  banText: $('banText'), toasts: $('toasts'), sound: $('soundBtn'), theme: $('themeBtn'),
};

const ERRORS = {
  rate_limited: 'Slow down a little.',
  not_connected: 'Not delivered: the chat has ended.',
  too_long: 'Message is too long.',
  link: 'Links are blocked at the start of a chat (anti-spam). Try again in a bit.',
  duplicate: 'Please don\'t repeat the same message.',
  blocked_term: 'This message breaks the rules and was not sent.',
  safe_mode: 'Not delivered: they have safe mode on. Keep it respectful.',
  minor: 'This site is for adults (18+) only.',
  empty: 'Empty message.',
  server_error: 'Something went wrong. Please try again.',
};

// --------------------------------------------------------------------- state
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};

let config = { turnstileSiteKey: '', maxMessageLength: 1000 };
let socket = null;
let pass = null; // { token, exp }
/** 'idle' | 'searching' | 'chatting' | 'ended' */
let phase = 'idle';
let interests = store.get('interests', []);
let note = store.get('note', '');
note = note.slice(0, 40);
/** Optional "about you": gender 'f' | 'm' | 'x' | '' and an ISO country code or ''. */
let profile = { gender: '', country: '', want: '', only: false, safe: undefined, ...store.get('profile', {}) };
let soundOn = store.get('sound', true);
let skipConfirm = false;
let skipTimer = null;
let typingSent = false;
let typingStop = null;
let typingHide = null;
let unread = 0;
let reportTarget = 'current';
let canReportPrevious = false;
let resumeOnReconnect = false;
/*
 * Coming back to a chat after the connection dropped (phones freeze background tabs).
 * The server gives this tab a signed "seat" token. While chatting it is kept in sessionStorage
 * (this tab only), so the chat also survives the phone reloading the tab.
 */
let seatToken = null;
/** The connection dropped mid-chat and we are trying to get the same chat back. */
let reconnecting = false;
/** The page was reloaded mid-chat and is asking for that chat back. */
let restoring = false;
/** Newest message time we already show, and the stranger's messages shown (no duplicates on replay). */
let lastSeenTs = 0;
let seenTheirs = new Set();
/** The stranger's connection dropped and they have not come back yet. */
let partnerAway = false;
/*
 * Private room: { id } while waiting in one (kept in sessionStorage so a reload or a trip to WhatsApp
 * to share the link does not lose it). `inRoomChat` = the current or last chat came from a room.
 */
let room = null;
let inRoomChat = false;
const ROOM_RE = /^[A-Za-z0-9_-]{22}$/;
/** Set when the user confirms a skip: the next 'ended' starts a new search. */
let autoNext = false;
/** After a skip, offer "report the stranger you just skipped" on the next screen. */
let offerReportPrevious = false;
let turnstileReady = Promise.reject(new Error('turnstile not configured'));
turnstileReady.catch(() => {});

// --------------------------------------------------------------------- utils
function toast(text, ms = 3500) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  els.toasts.append(t);
  setTimeout(() => t.remove(), ms);
}

/** Online count, short enough for a 360px header: 999, then 1.2K, 12K, 1.2M. */
function fmtCount(n) {
  return n < 1000 ? n.toLocaleString() : new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function scrollDown(force = false) {
  const m = els.messages;
  const nearBottom = m.scrollHeight - m.scrollTop - m.clientHeight < 140;
  if (force || nearBottom) m.scrollTop = m.scrollHeight;
}

function addMessage(text, who, ts = Date.now()) {
  const d = document.createElement('div');
  d.className = `msg ${who}`;
  d.textContent = text; // textContent: never interpret stranger input as HTML
  const time = document.createElement('time');
  time.textContent = fmtTime(ts);
  if (who.startsWith('me')) {
    const tick = document.createElement('span');
    tick.className = 'tick';
    time.append(tick);
  }
  d.append(time);
  if (who.startsWith('me')) setTick(d, who.includes('pending') ? 'sending' : 'sent');
  els.messages.append(d);
  scrollDown(who === 'me');
  return d;
}

/** System line. `parts` may include strings and DOM nodes. */
function sys(parts, { strong = false, small = false, actions = [] } = {}) {
  const d = document.createElement('div');
  d.className = `sys${strong ? ' strong' : ''}${small ? ' small' : ''}`;
  for (const p of [].concat(parts)) d.append(p);
  if (actions.length) {
    const a = document.createElement('div');
    a.className = 'actions';
    for (const { label, cls = 'btn', onClick } of actions) {
      const b = document.createElement('button');
      b.className = cls;
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', onClick);
      a.append(b);
    }
    d.append(a);
  }
  els.messages.append(d);
  scrollDown(true);
  return d;
}

function chip(text) {
  const s = document.createElement('span');
  s.className = 'chip';
  s.textContent = text;
  return s;
}

let audioCtx;
function beep(freq = 660) {
  if (!soundOn) return;
  try {
    audioCtx ??= new AudioContext();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.08, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.18);
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.2);
  } catch { /* audio not allowed yet */ }
}

function setUnread(n) {
  unread = n;
  document.title = n ? `(${n}) New message · Anonymous Chat` : 'Anonymous Chat · Talk to strangers';
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) setUnread(0); });

// --------------------------------------------------------------------- views
// Phones: no keyboard shortcuts to advertise.
const touch = matchMedia('(hover: none) and (pointer: coarse)').matches;

// iPhone Safari doesn't shrink the page when the keyboard opens: it slides the whole page up,
// pushing the header and messages off-screen. Size the chat to the part above the keyboard
// (the "visual viewport") and keep the page scrolled to the top while chatting.
if (window.visualViewport) {
  const vv = window.visualViewport;
  // Remember whether the reader was at the latest message, so the keyboard opening doesn't hide it.
  let pinned = true;
  els.messages.addEventListener('scroll', () => {
    const m = els.messages;
    pinned = m.scrollHeight - m.scrollTop - m.clientHeight < 40;
  }, { passive: true });
  const fit = () => {
    document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    if (pinned) els.messages.scrollTop = els.messages.scrollHeight;
    if (document.body.classList.contains('in-chat') && (window.scrollY || vv.offsetTop)) window.scrollTo(0, 0);
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  fit();
}
function show(view) {
  for (const v of ['home', 'chat', 'banned']) els[v].classList.toggle('hidden', v !== view);
  document.body.classList.toggle('in-chat', view === 'chat');
}

let hadChat = false;
function setPhase(p) {
  phase = p;
  // Nothing to type while waiting for a friend or on the invite: those screens carry their own buttons.
  els.composer.classList.toggle('hidden', p === 'invite' || p === 'room');
  const chatting = p === 'chatting';
  if (chatting && seatToken) sessionStorage.setItem('seat', seatToken);
  else if (!chatting) { sessionStorage.removeItem('seat'); reconnecting = false; els.input.placeholder = 'Type a message…'; }
  els.input.disabled = !chatting;
  els.send.disabled = !chatting || !els.input.value.trim();
  els.report.classList.toggle('hidden', !chatting);
  els.safeBtn.classList.toggle('hidden', !chatting || profile.gender !== 'f');
  resetSkip();
  if (!chatting) hideTyping();
  if (p === 'searching') showFinding();
  else hideFinding();
  // The search screen and the private-chat cards say it all in the middle: no second line on top.
  // "Chat ended" only after a real chat (not after a stopped search or a dead link).
  if (p === 'chatting') hadChat = true;
  else if (p === 'searching' || p === 'room' || p === 'invite') hadChat = false;
  els.statusBar.classList.toggle('hidden', p === 'searching' || p === 'room' || p === 'invite' || (p === 'ended' && !hadChat));
  if (p === 'searching') {
    els.status.textContent = searchingText(); // the pulse in the middle shows it is working
  } else if (p === 'chatting') {
    els.status.textContent = inRoomChat ? '🔒 Private chat' : 'Connected to a stranger';
  } else if (p === 'room') {
    els.status.textContent = '🔒 Private chat · waiting';
  } else if (p === 'invite') {
    els.status.textContent = '🔒 Private chat invite';
  } else if (p === 'ended') {
    els.status.textContent = 'Chat ended';
  }
}

/*
 * The searching screen: a calm pulse in the middle of the chat area while we look for someone, the
 * search in words, and a hint that changes with the wait. Motion stops for people who ask for less
 * of it (prefers-reduced-motion).
 */
const TIPS = [
  'A question is the easiest way to start.',
  'Never share your phone number, address or socials.',
  'Not a good chat? Skip any time.',
  'Report anyone who makes you uncomfortable.',
  'Add interests to meet people who like the same things.',
];
let findingTimer = null;
function pulse(cls = '') {
  const d = document.createElement('div');
  d.className = `pulse ${cls}`.trim();
  d.setAttribute('aria-hidden', 'true');
  d.innerHTML = '<i></i><i></i><i></i><b></b>';
  return d;
}
function showFinding() {
  let f = els.messages.querySelector('.finding');
  if (!f) {
    f = document.createElement('div');
    f.className = 'finding';
    f.setAttribute('role', 'status');
    const title = document.createElement('p');
    title.className = 'finding-title';
    const hint = document.createElement('p');
    hint.className = 'finding-hint';
    const tip = document.createElement('p');
    tip.className = 'finding-tip';
    f.append(pulse(), title, hint, tip);
    els.messages.append(f);
  }
  const started = Date.now();
  let n = Math.floor(Math.random() * TIPS.length);
  const tick = () => {
    updateFinding(started);
    const tip = f.querySelector('.finding-tip');
    tip.classList.remove('show');
    setTimeout(() => { tip.textContent = `💡 ${TIPS[n++ % TIPS.length]}`; tip.classList.add('show'); }, 250);
  };
  clearInterval(findingTimer);
  tick();
  findingTimer = setInterval(tick, 6000);
}
/** Title and hint of the search screen. Offline it says so, instead of pretending to look. */
let findingSince = 0;
let offlineSince = 0;
let lastOnline = null;
function updateFinding(started = findingSince) {
  const f = els.messages.querySelector('.finding');
  if (!f) return;
  findingSince = started;
  const online = Boolean(socket?.connected);
  f.classList.toggle('offline', !online);
  const secs = (Date.now() - started) / 1000;
  const offSecs = (Date.now() - offlineSince) / 1000;
  f.querySelector('.finding-title').textContent = online ? searchingText() : 'Connecting…';
  f.querySelector('.finding-hint').textContent = !online
    ? (offSecs < 5 ? 'One moment' : 'Can\'t reach the server. Check your internet, we keep trying')
    : secs < 12 ? 'This usually takes a few seconds'
    : secs < 40 ? 'Still looking… hang on' : 'Quiet right now. Keep this open, or try again later';
}
function hideFinding() {
  clearInterval(findingTimer);
  els.messages.querySelector('.finding')?.remove();
}

function resetSkip() {
  clearTimeout(skipTimer);
  skipConfirm = false;
  const b = els.skip;
  b.classList.remove('confirm', 'new');
  if (phase === 'chatting') b.innerHTML = inRoomChat ? 'Leave<kbd>Esc</kbd>' : 'Skip<kbd>Esc</kbd>';
  else if (phase === 'searching') b.innerHTML = 'Stop<kbd>Esc</kbd>';
  else if (phase === 'room') b.innerHTML = 'Cancel<kbd>Esc</kbd>';
  else if (inRoomChat) b.innerHTML = 'Home<kbd>Esc</kbd>'; // a private chat is not followed by a random one
  else { b.innerHTML = 'New<kbd>Esc</kbd>'; b.classList.add('new'); }
}

// ------------------------------------------------------------------ interests
function renderTags() {
  els.tagList.replaceChildren(...interests.map((t) => {
    const s = document.createElement('span');
    s.className = 'tag';
    s.textContent = t;
    const x = document.createElement('button');
    x.type = 'button';
    x.setAttribute('aria-label', `Remove ${t}`);
    x.textContent = '×';
    x.addEventListener('click', () => { interests = interests.filter((i) => i !== t); store.set('interests', interests); renderTags(); });
    s.append(x);
    return s;
  }));
  els.interest.placeholder = interests.length >= 5 ? 'Max 5 interests' : interests.length ? 'Add more…' : 'music, gaming, movies…';
  els.interest.disabled = interests.length >= 5;
}

function addTag(raw) {
  const t = raw.toLowerCase().replace(/[^\p{L}\p{N} -]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 24);
  if (t && !interests.includes(t) && interests.length < 5) {
    interests.push(t);
    store.set('interests', interests);
    renderTags();
  }
}

els.tagBox.addEventListener('click', () => els.interest.focus());
els.interest.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ',') {
    e.preventDefault();
    if (els.interest.value.trim()) { addTag(els.interest.value); els.interest.value = ''; }
    else if (e.key === 'Enter') startChat();
  } else if (e.key === 'Backspace' && !els.interest.value && interests.length) {
    interests.pop();
    store.set('interests', interests);
    renderTags();
  }
});
els.interest.addEventListener('blur', () => { if (els.interest.value.trim()) { addTag(els.interest.value); els.interest.value = ''; } });

// --------------------------------------------------------------- age gate/pass
let turnstileWidget = null;
let turnstileToken = '';

function passValid() {
  return pass && pass.exp - Date.now() > 60_000;
}

async function requestPass() {
  const res = await fetch('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ageConfirmed: true,
      turnstileToken: turnstileToken || undefined,
      device: store.get('device', undefined),
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 403 && body.error === 'banned') { showBanned(body); throw new Error('banned'); }
  if (!res.ok) throw new Error(body.error || 'session_failed');
  pass = { token: body.pass, exp: Date.now() + body.expiresIn };
  if (body.device) store.set('device', body.device); // one id per browser, kept across visits
  sessionStorage.setItem('pass', JSON.stringify(pass));
}

/** Resolves once we hold a valid pass; shows the age gate when needed. */
function ensurePass() {
  if (passValid()) return Promise.resolve();
  const needsGate = !store.get('ageConfirmed', false) || config.turnstileSiteKey;
  if (!needsGate) return requestPass();

  return new Promise((resolve, reject) => {
    els.ageError.classList.add('hidden');
    els.ageCheck.checked = store.get('ageConfirmed', false);
    if (config.turnstileSiteKey) {
      turnstileToken = '';
      // The Turnstile script loads asynchronously: wait for it instead of silently skipping the widget.
      turnstileReady.then(() => {
        if (turnstileWidget !== null) turnstile.reset(turnstileWidget);
        else turnstileWidget = turnstile.render('#turnstile', { sitekey: config.turnstileSiteKey, callback: (t) => { turnstileToken = t; } });
      }).catch(() => {
        els.ageError.textContent = 'The "I am human" check could not load. Check your connection and reload the page.';
        els.ageError.classList.remove('hidden');
      });
    }
    const onSubmit = async (e) => {
      e.preventDefault();
      if (!els.ageCheck.checked) return;
      if (config.turnstileSiteKey && !turnstileToken) {
        els.ageError.textContent = 'Please complete the "I am human" check.';
        els.ageError.classList.remove('hidden');
        return;
      }
      try {
        store.set('ageConfirmed', true);
        await requestPass();
        cleanup();
        els.ageModal.close();
        resolve();
      } catch (err) {
        if (err.message === 'banned') { cleanup(); els.ageModal.close(); reject(err); return; }
        els.ageError.textContent = err.message === 'bot_check_failed' ? 'Human check failed. Please try again.' : 'Could not start a session. Please try again.';
        els.ageError.classList.remove('hidden');
        if (turnstileWidget !== null) { turnstile.reset(turnstileWidget); turnstileToken = ''; }
      }
    };
    const onClose = () => { cleanup(); reject(new Error('cancelled')); };
    const cleanup = () => { els.ageForm.removeEventListener('submit', onSubmit); els.ageModal.removeEventListener('close', onClose); };
    els.ageForm.addEventListener('submit', onSubmit);
    els.ageModal.addEventListener('close', onClose, { once: true });
    els.ageModal.showModal();
  });
}

// -------------------------------------------------------------------- socket
function connect() {
  if (!socket) offlineSince = Date.now();
  if (socket) { if (!socket.connected) socket.connect(); return; }
  socket = io({
    transports: ['websocket'],
    autoConnect: false,
    auth: (cb) => cb({
      pass: pass?.token,
      // Only when getting a chat back: a fresh visit never claims a seat (a duplicated tab would steal it).
      ...((reconnecting || restoring) && seatToken ? { resume: seatToken, since: restoring ? 0 : lastSeenTs } : {}),
    }),
  });

  socket.on('session', onSeat);
  // Any answer to a search or room request proves the connection is alive.
  socket.onAny((event) => { if (REPLIES.has(event)) clearTimeout(replyTimer); });
  socket.on('partner_away', ({ seconds } = {}) => {
    if (phase !== 'chatting') return;
    partnerAway = true;
    hideTyping();
    sys(`${inRoomChat ? 'The other person\'s' : 'Stranger\'s'} connection dropped. Waiting up to ${Number(seconds) || 60}s for them to come back…`, { small: true });
  });
  socket.on('partner_back', () => {
    if (phase !== 'chatting') return;
    sys(inRoomChat ? 'They\'re back.' : 'Stranger is back.', { small: true });
    // What was sent meanwhile has now been handed to them.
    partnerAway = false;
  });
  // This chat was picked up by a newer copy of this tab (e.g. a duplicated tab): stop here.
  socket.on('replaced', () => {
    seatToken = null;
    if (phase === 'chatting') {
      setPhase('ended');
      sys('This chat continued in another tab.', {
        actions: [inRoomChat ? { label: 'Back to home', cls: 'btn btn-primary', onClick: () => goHome() } : { label: 'New chat', cls: 'btn btn-primary', onClick: () => search() }],
      });
    }
  });

  socket.on('connect', () => {
    setLink(true);
    if (phase === 'room') emitRoom(); // back after sharing the link: take the waiting spot again
    else if (resumeOnReconnect || phase === 'searching') { resumeOnReconnect = false; search(); }
  });

  socket.on('connect_error', async (err) => {
    setLink(false);
    const code = err?.data?.code;
    if (code === 'banned') return showBanned(err.data);
    if (code === 'no_pass') {
      pass = null;
      sessionStorage.removeItem('pass');
      try { await ensurePass(); socket.connect(); } catch { goHome(); }
      return;
    }
    if (code === 'too_many_connections') { toast('Too many open tabs. Close some and try again.'); return goHome(); }
    // restarting / network errors: retry with backoff
    if (code) setTimeout(() => socket.connect(), 1500 + Math.random() * 1500);
  });

  socket.on('disconnect', (reason) => {
    setLink(false);
    if (phase === 'chatting' && seatToken && reason !== 'io server disconnect') {
      // Keep the chat on screen: the server holds it for a while and we ask for it back.
      reconnecting = true;
      setReconnecting(true);
      sys('Connection lost. Reconnecting…', { small: true });
    } else if (phase === 'chatting') {
      sys('Connection lost. Reconnecting…');
      setPhase('ended');
    }
    // Searching simply goes on: the search screen shows "Connecting…" and searches again once back.
    if (reason === 'io server disconnect') setTimeout(() => socket.connect(), 1000);
  });

  socket.on('online', (n) => {
    lastOnline = Math.max(1, Number(n) || 0); // you are online yourself
    els.online.textContent = fmtCount(lastOnline);
  });

  socket.on('searching', () => setPhase('searching'));

  socket.on('matched', ({ interests: common = [], note: theirNote = '', gender = '', country = '', at = Date.now(), room: fromRoom = false }) => {
    inRoomChat = fromRoom;
    room = null;
    sessionStorage.removeItem('room'); // from here on the chat itself survives drops (seat token)
    els.messages.replaceChildren();
    lastSeenTs = at;
    seenTheirs = new Set();
    partnerAway = false;
    earlyReceipts.clear();
    canReportPrevious = false;
    autoNext = false;
    setChatSafe(safeOn());
    setPhase('chatting');
    els.messages.append(introCard({ gender, country, note: theirNote, common, kicker: fromRoom ? 'Private chat with' : undefined }));
    const esc = touch ? '' : (fromRoom ? ' · Esc to leave' : ' · Esc to skip');
    sys((safeOn() ? '🛡️ Safe mode on · Don\'t share personal info' : '🛡️ Don\'t share personal info') + esc, { small: true });
    scrollDown(true);
    beep(880);
    // A short buzz on phones says "someone's here" even when you looked away (Android only; iOS ignores it).
    if (touch && !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches) navigator.vibrate?.(40);
    if (document.hidden) setUnread(unread + 1);
    if (!matchMedia('(pointer: coarse)').matches) els.input.focus();
  });

  socket.on('delivered', ({ ts } = {}) => {
    const b = els.messages.querySelector(`.msg.me[data-ts="${Number(ts)}"]`);
    if (b) setTick(b, 'delivered');
    else earlyReceipts.add(Number(ts));
  });

  socket.on('message', ({ text, ts }) => {
    hideTyping();
    socket.emit('delivered', ts);
    if (seenTheirs.has(ts)) return; // already shown by a replay
    seenTheirs.add(ts);
    lastSeenTs = Math.max(lastSeenTs, ts);
    addMessage(text, 'them', ts);
    if (document.hidden) { setUnread(unread + 1); beep(); }
  });

  socket.on('typing', (on) => (on ? showTyping() : hideTyping()));

  socket.on('ended', ({ by, reason }) => {
    const wasChatting = phase === 'chatting';
    // The stranger dropped and never came back: what they did not receive is marked "!".
    if (partnerAway) for (const b of els.messages.querySelectorAll('.msg.me[data-tick="sent"]')) setTick(b, 'undelivered');
    partnerAway = false;
    setPhase('ended');
    canReportPrevious = wasChatting && reason !== 'report';
    if (autoNext && by === 'you' && reason === 'skip') {
      autoNext = false;
      offerReportPrevious = canReportPrevious;
      search();
      return;
    }
    autoNext = false;
    const text =
      reason === 'restart' && inRoomChat ? 'The server is updating, so this private chat ended. Create a new link to talk again.'
      : reason === 'restart' ? 'Server is updating. Reconnecting you…'
      : reason === 'filter' && by === 'you' ? 'Your message broke the rules, so the chat ended.'
      : reason === 'idle' ? 'Chat closed due to inactivity.'
      : reason === 'report' && inRoomChat ? 'Reported. Thanks for keeping the community safe. This private chat is closed and our moderators will review it.'
      : reason === 'report' ? 'Reported. Thanks for keeping the community safe – you won\'t be matched again.'
      : reason === 'banned' ? 'Chat ended.'
      : reason === 'safe' && inRoomChat ? '🛡️ Safe mode ended the chat: the other person kept sending explicit messages.'
      : reason === 'safe' ? '🛡️ Safe mode ended the chat: the stranger kept sending explicit messages. You won\'t be matched with them again.'
      : by === 'you' ? 'You left the chat.'
      : inRoomChat ? 'The other person left the private chat.'
      : 'Stranger has disconnected.';
    // After an update a random chat simply looks for the next stranger; a private chat never turns into one.
    if (reason === 'restart' && !inRoomChat) { resumeOnReconnect = true; sys(text); return; }
    const actions = inRoomChat
      ? [{ label: 'Back to home', cls: 'btn btn-primary', onClick: () => goHome() }, { label: 'Chat with a stranger', cls: 'btn', onClick: () => search() }]
      : [{ label: 'New chat', cls: 'btn btn-primary', onClick: () => search() }];
    if (canReportPrevious) actions.push({ label: '⚑ Report', cls: 'btn', onClick: () => openReport('previous') });
    sys(text, { strong: by === 'stranger', actions });
    if (by === 'stranger') beep(440);
  });

  socket.on('idle', () => { if (phase === 'searching') setPhase('ended'); });

  // The server refused to start a search (e.g. skipping too fast): never leave the spinner running.
  socket.on('search_rejected', ({ code, message }) => {
    if (code === 'plus') {
      goHome();
      openPlus();
      return;
    }
    if (code === 'note') {
      // Fix the note on the home screen, where it is typed.
      goHome();
      showNoteError(message);
      return;
    }
    setPhase('ended');
    sys(message || 'Could not start a search.', { actions: [{ label: 'Try again', cls: 'btn btn-primary', onClick: () => search() }] });
  });

  socket.on('notice', ({ message }) => {
    if (phase === 'searching' || phase === 'chatting') sys(message);
    else toast(message);
  });

  // She sent an explicit message with safe mode on: it is off for this chat (her choice), with a way back.
  socket.on('safe_off', () => {
    if (phase !== 'chatting') return;
    setChatSafe(false);
    const line = sys('🛡️ Safe mode is off for this chat, because you sent an explicit message. It\'s back on in your next chat.', {
      small: true,
      actions: [{
        label: 'Keep it on', cls: 'btn', onClick: () => {
          setChatSafe(true, true);
          line.remove();
        },
      }],
    });
  });

  socket.on('banned', (b) => showBanned(b));

  socket.on('room', ({ id, pin } = {}) => {
    if (phase !== 'room' || !ROOM_RE.test(id || '')) return;
    const created = !room?.id; // we asked for a new room (not joining someone's link)
    room = { id, mine: created || room?.mine, pin: pin || room?.pin };
    sessionStorage.setItem('room', JSON.stringify(room));
    els.messages.replaceChildren(roomCard(room));
  });

  socket.on('room_error', ({ code, triesLeft, token, retryIn } = {}) => {
    if (code === 'rejoin' && token && phase === 'room') {
      // We are one of the two people in this chat, back in a new tab: take our seat back.
      room = null;
      sessionStorage.removeItem('room');
      setPhase('idle');
      seatToken = token;
      restoring = true;
      els.messages.replaceChildren();
      els.status.textContent = 'Reconnecting…';
      sys('Getting your chat back…', { small: true });
      socket.disconnect();
      socket.connect();
      return;
    }
    if (code === 'bad_pin' && phase === 'room' && room?.id && !room.mine) {
      // Back to the invite to try again (the room stays open for the person waiting).
      const id = room.id;
      room = null;
      sessionStorage.removeItem('room');
      return showInvite(id, `Wrong PIN. ${triesLeft === 1 ? '1 try' : `${Number(triesLeft) || 0} tries`} left.`);
    }
    room = null;
    sessionStorage.removeItem('room');
    if (phase !== 'room') return;
    inRoomChat = true; // a private chat attempt: the bottom button goes home, not to a random chat
    setPhase('ended');
    els.messages.replaceChildren();
    const msg = ROOM_ERRORS[code] || ROOM_ERRORS.retry;
    sys(typeof msg === 'function' ? msg(waitText(retryIn)) : msg, {
      strong: true,
      actions: [{ label: 'Back to home', cls: 'btn btn-primary', onClick: () => goHome() }, { label: 'Chat with a stranger', cls: 'btn', onClick: () => search() }],
    });
  });

  socket.connect();
}

/*
 * Ticks on my messages: sending (clock) -> sent ✓ (the server has it) -> delivered ✓✓ (the
 * stranger's browser received it). Never "read". 'undelivered' (!) = the stranger left before it got there.
 */
const TICKS = {
  sending: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/><path d="M8 5v3.2l2 1.3"/></svg>',
  sent: '<svg viewBox="0 0 16 16"><path d="M3 8.5l3 3 7-7"/></svg>',
  delivered: '<svg viewBox="0 0 20 16"><path d="M1 8.5l3 3 7-7M8.5 10.5l1 1 7-7"/></svg>',
  undelivered: '<b>!</b>',
};
const TICK_LABEL = { sending: 'Sending', sent: 'Sent', delivered: 'Delivered', undelivered: 'Not delivered: they left' };
function setTick(bubble, state) {
  const tick = bubble.querySelector('.tick');
  if (!tick || bubble.dataset.tick === 'delivered') return; // never go back from delivered
  bubble.dataset.tick = state;
  tick.innerHTML = TICKS[state]; // static markup only
  tick.setAttribute('aria-label', TICK_LABEL[state]);
  tick.title = TICK_LABEL[state];
}
/** Receipts that arrive before our own send ack (they can race). */
const earlyReceipts = new Set();

/** While reconnecting, the chat stays on screen but nothing can be sent. */
function setReconnecting(on) {
  els.input.disabled = on || phase !== 'chatting';
  els.send.disabled = on || phase !== 'chatting' || !els.input.value.trim();
  els.input.placeholder = on ? 'Reconnecting…' : 'Type a message…';
  els.status.textContent = on ? 'Reconnecting…' : phase === 'chatting' ? (inRoomChat ? '🔒 Private chat' : 'Connected to a stranger') : els.status.textContent;
}

/** The server tells this tab which seat it holds, and (when we asked) where our chat stands. */
function onSeat({ token, resumed, chat } = {}) {
  const asked = reconnecting || restoring;
  const wasRestoring = restoring;
  seatToken = token || null;
  reconnecting = false;
  restoring = false;
  if (!asked) return;
  if (resumed && chat) {
    if (wasRestoring) {
      // The page was reloaded: rebuild the chat from what the server kept.
      show('chat');
      inRoomChat = Boolean(chat.room); // a private chat stays private after a reload
      els.messages.replaceChildren(introCard({ gender: chat.gender, country: chat.country, note: chat.note, common: [], kicker: inRoomChat ? 'Private chat with' : undefined }));
      seenTheirs = new Set();
    }
    setChatSafe(chat.safe === true); // as the server has it for this chat (she may have changed it)
    setPhase('chatting');
    setReconnecting(false);
    for (const l of chat.lines || []) {
      if (l.mine) { if (wasRestoring) addMessage(l.text, 'me', l.ts).dataset.ts = String(l.ts); }
      else {
        socket.emit('delivered', l.ts);
        if (!seenTheirs.has(l.ts)) { seenTheirs.add(l.ts); addMessage(l.text, 'them', l.ts); }
      }
      lastSeenTs = Math.max(lastSeenTs, l.ts);
    }
    sys(wasRestoring ? 'Chat restored.' : 'Reconnected.', { small: true });
    scrollDown(true);
    return;
  }
  // Too late, or the stranger left meanwhile.
  if (wasRestoring) show('chat');
  setPhase('ended');
  sys(wasRestoring ? 'Your last chat has ended.' : 'The chat ended while you were offline.', {
    strong: true,
    actions: inRoomChat
      ? [{ label: 'Back to home', cls: 'btn btn-primary', onClick: () => goHome() }]
      : [{ label: 'New chat', cls: 'btn btn-primary', onClick: () => search() }],
  });
}

// On a computer, closing or leaving the page is a real goodbye: end the chat now rather than making
// the stranger wait out the grace period. Not on phones: mobile browsers can fire this when the user
// only switches tabs or apps, which is exactly when the chat should survive.
addEventListener('pagehide', (e) => {
  if (!touch && !e.persisted && phase === 'chatting' && socket?.connected) socket.emit('leave');
});

// ------------------------------------------------------------ private rooms
const ROOM_ERRORS = {
  gone: 'This private chat link has ended or expired. Each link works for one chat.',
  full: 'This private chat already has two people in it.',
  blocked: 'You can\'t join this private chat.',
  slow_down: (wait) => `You've made the most private chats allowed for now (this keeps them from being misused). You can make a new one ${wait}. Cancelled ones don't count.`,
  pin_slow: (wait) => `Too many wrong PINs from this device. You can try again ${wait}.`,
  locked: 'Someone tried the wrong PIN too many times, so we closed this private chat to keep it safe. You can create a new one.',
  too_many: 'Too many wrong PINs, so this private chat is now closed. Ask the person who invited you for a new link and PIN.',
  not_now: 'Private chats are paused on this browser for a day after a report. You can still chat with strangers.',
  retry: 'Something went wrong. Please try again.',
};
/** "in about 23 min" / "in about 5 hours" / "later" */
function waitText(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return 'later';
  if (s < 90) return 'in a minute';
  if (s < 3600) return `in about ${Math.ceil(s / 60)} min`;
  const h = Math.round(s / 3600);
  return `in about ${h} hour${h === 1 ? '' : 's'}`;
}
const roomLink = (id) => `${location.origin}/#room=${id}`;

/** Create a private room (no id) or join one from a link. */
async function startRoom(joinId = null, pin = '') {
  try { await ensurePass(); } catch { return; }
  room = joinId ? { id: joinId, mine: false, pin } : null;
  show('chat');
  els.messages.replaceChildren();
  setPhase('room');
  sys(joinId ? 'Joining the private chat…' : 'Creating your private chat…', { small: true });
  if (socket?.connected) emitRoom(); else connect(); // 'connect' sends it
}

/*
 * A phone that comes back from the background often holds a dead connection that still looks open:
 * what is sent then is lost and the screen waits forever ("Creating your private chat…" with 0 online).
 * So a search or room request that gets no answer in time reconnects, and the 'connect' handler sends
 * it again. Coming back to the page also checks the connection is really alive.
 */
const REPLIES = new Set(['searching', 'matched', 'idle', 'search_rejected', 'banned', 'room', 'room_error']);
const REPLY_TIMEOUT_MS = 8000;
let replyTimer = null;
function expectReply() {
  clearTimeout(replyTimer);
  replyTimer = setTimeout(() => {
    if (socket && (phase === 'room' || phase === 'searching')) reconnectNow();
  }, REPLY_TIMEOUT_MS);
}
/** The online count is only true while connected: offline it shows a dash and a grey dot. */
function setLink(up) {
  els.onlineBox.classList.toggle('offline', !up);
  if (!up) {
    if (!els.onlineBox.dataset.down) offlineSince = Date.now();
    els.onlineBox.dataset.down = '1';
    els.online.textContent = '–';
  } else {
    delete els.onlineBox.dataset.down;
    // Until the fresh count arrives (a second), show the last one, and never less than you.
    const shown = Math.max(1, lastOnline ?? 0);
    els.online.textContent = fmtCount(shown);
  }
  updateFinding();
}
function reconnectNow() {
  socket.disconnect();
  socket.connect();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !socket?.connected) return;
  socket.timeout(4000).emit('alive', (err) => { if (err && socket.connected) reconnectNow(); });
});

function emitRoom() {
  // Safe mode goes along: private chats skip 'search', which is where it is normally sent.
  if (room?.id) socket.emit('room_join', { id: room.id, pin: room.pin, safe: safeOn() });
  else socket.emit('room_create', { safe: safeOn() });
  expectReply();
}

function cancelRoom() {
  if (socket?.connected) socket.emit('room_cancel');
  room = null;
  sessionStorage.removeItem('room');
  setPhase('idle');
  show('home');
  toast('Private chat cancelled. The link no longer works.');
}

/** The waiting screen: the link to share (for the creator), and who we are waiting for. */
function roomCard({ id, mine, pin }) {
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  const card = mk('div', 'room-card');
  const icon = mk('div', 'room-icon');
  icon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
  card.append(icon, mk('h2', '', mine ? 'Your private chat' : 'Private chat'));
  if (mine) {
    card.append(mk('p', 'muted', 'Send both to one person, ideally in different ways (say the PIN on a call). The link works for one chat.'));
    const link = mk('input', 'room-link');
    link.readOnly = true;
    link.value = roomLink(id);
    link.setAttribute('aria-label', 'Private chat link');
    link.addEventListener('focus', () => link.select());
    const copy = mk('button', 'btn btn-primary', 'Copy link');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(link.value); copy.textContent = 'Copied ✓'; setTimeout(() => { copy.textContent = 'Copy link'; }, 2000); }
      catch { link.focus(); link.select(); }
    });
    const row = mk('div', 'room-actions');
    row.append(copy);
    if (navigator.share) {
      const share = mk('button', 'btn', 'Share…');
      share.type = 'button';
      share.addEventListener('click', () => navigator.share({ title: 'Private chat', text: 'Chat with me privately (18+):', url: link.value }).catch(() => {}));
      row.append(share);
    }
    card.append(link, row);
    if (pin) {
      const box = mk('div', 'room-pin');
      box.id = 'roomPinShow';
      box.append(mk('span', 'room-pin-label', 'PIN'), mk('span', 'room-pin-code', `${pin.slice(0, 3)} ${pin.slice(3)}`));
      const copyPin = mk('button', 'btn btn-quiet', 'Copy PIN');
      copyPin.type = 'button';
      copyPin.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(pin); copyPin.textContent = 'Copied ✓'; setTimeout(() => { copyPin.textContent = 'Copy PIN'; }, 2000); }
        catch { /* the PIN is on screen to read out */ }
      });
      box.append(copyPin);
      card.append(box);
    }
  }
  const wait = mk('div', 'room-wait');
  wait.append(pulse('small'), mk('span', '', mine ? 'Waiting for your friend to open it…' : 'Waiting for the person who invited you…'));
  card.append(wait, mk('p', 'tiny muted', 'You can leave to share them. The chat starts when they join.'), safetyLine());
  const cancel = mk('button', 'btn btn-quiet', 'Cancel');
  cancel.type = 'button';
  cancel.id = 'roomCancelBtn';
  cancel.addEventListener('click', () => cancelRoom());
  card.append(cancel);
  return card;
}

/** Someone opened a private chat link: say what it is before joining (the 18+ check comes with Join). */
function showInvite(id, error = '') {
  show('chat');
  setPhase('invite');
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  const card = mk('form', 'room-card');
  card.noValidate = true;
  const icon = mk('div', 'room-icon');
  icon.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
  const pin = mk('input', 'room-pin-input');
  Object.assign(pin, { id: 'roomPin', inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 6, placeholder: '••••••', required: true });
  pin.setAttribute('aria-label', 'PIN');
  pin.setAttribute('pattern', '[0-9]{6}');
  const msg = mk('p', 'room-pin-error', error);
  msg.id = 'roomPinError';
  msg.setAttribute('role', 'alert');
  const join = mk('button', 'btn btn-primary', 'Join private chat');
  join.type = 'submit';
  join.id = 'roomJoinBtn';
  join.disabled = true;
  pin.addEventListener('input', () => {
    pin.value = pin.value.replace(/\D/g, '').slice(0, 6);
    join.disabled = pin.value.length !== 6;
    msg.textContent = '';
  });
  card.addEventListener('submit', (e) => {
    e.preventDefault();
    if (pin.value.length === 6) startRoom(id, pin.value);
  });
  const no = mk('button', 'btn', 'Not now');
  no.type = 'button';
  no.addEventListener('click', () => goHome());
  const row = mk('div', 'room-actions');
  row.append(join, no);
  card.append(icon, mk('h2', '', 'You\'re invited to a private chat'),
    mk('p', 'muted', 'A one-on-one chat with the person who sent you this link. Enter the PIN they gave you. 18+ only.'),
    pin, msg, row, safetyLine());
  els.messages.replaceChildren(card);
  if (!touch) pin.focus();
}

/** Private is not unmoderated: said on every private chat screen. */
function safetyLine() {
  const p = document.createElement('p');
  p.className = 'tiny muted room-safety';
  p.textContent = '🛡️ Same rules, filters and Report button as every chat. Illegal activity is reported to the authorities.';
  return p;
}

// ------------------------------------------------------------------- actions
async function startChat() {
  try {
    await ensurePass();
  } catch {
    return;
  }
  show('chat');
  els.messages.replaceChildren();
  setPhase('searching');
  if (socket?.connected) search();
  else connect(); // 'connect' handler starts the search
}

function search() {
  inRoomChat = false;
  els.messages.replaceChildren(); // old notices ("Search stopped.") never pile up
  setPhase('searching');
  if (!socket?.connected) return connect(); // the 'connect' handler searches
  if (offerReportPrevious) {
    // The server keeps the skipped chat reportable for a few minutes.
    offerReportPrevious = false;
    sys('Skipped. Was that stranger breaking the rules?', {
      actions: [{ label: '⚑ Report them', cls: 'btn', onClick: (e) => { e.target.closest('.sys')?.remove(); openReport('previous'); } }],
    });
  }
  socket.emit('search', { interests, note, profile: { ...profile, safe: safeOn() }, account: account?.token });
  expectReply();
}

function goHome() {
  if (phase === 'room') return cancelRoom();
  if (socket?.connected && (phase === 'searching' || phase === 'chatting')) socket.emit('cancel');
  setPhase('idle');
  show('home');
}

function skipAction() {
  if (phase === 'room') { cancelRoom(); return; }
  if (phase === 'invite' || (phase === 'ended' && inRoomChat)) { goHome(); return; }
  if (phase === 'searching') {
    socket?.emit('cancel');
    setPhase('ended');
    sys('Search stopped.', { actions: [{ label: 'New chat', cls: 'btn btn-primary', onClick: () => search() }] });
    return;
  }
  if (phase === 'ended' || phase === 'idle') return search();
  if (phase === 'chatting') {
    if (!skipConfirm) {
      skipConfirm = true;
      els.skip.classList.add('confirm');
      els.skip.innerHTML = 'Sure?<kbd>Esc</kbd>';
      skipTimer = setTimeout(resetSkip, 3000);
      return;
    }
    // The server answers with 'ended'; the 'ended' handler then starts the next search
    // (not after a private chat: that one simply ends).
    autoNext = !inRoomChat;
    socket.emit('leave');
  }
}

function sendMessage() {
  const text = els.input.value.trim();
  if (!text || phase !== 'chatting') return;
  if (text.length > config.maxMessageLength) return toast(ERRORS.too_long);
  const bubble = addMessage(text, 'me pending');
  els.input.value = '';
  autosize();
  els.send.disabled = true;
  stopTyping();
  socket.timeout(8000).emit('message', text, (err, res) => {
    if (!err && res?.ok) {
      bubble.classList.remove('pending');
      lastSeenTs = Math.max(lastSeenTs, res.ts || 0);
      bubble.dataset.ts = String(res.ts);
      setTick(bubble, earlyReceipts.delete(res.ts) ? 'delivered' : 'sent');
      return;
    }
    bubble.classList.remove('pending');
    bubble.querySelector('.tick')?.remove();
    bubble.classList.add('failed');
    const r = document.createElement('span');
    r.className = 'fail-reason';
    r.textContent = err ? 'Not delivered (timeout)' : (ERRORS[res?.error] || 'Not delivered');
    bubble.append(r);
  });
}

function showTyping() {
  els.typingText.textContent = inRoomChat ? 'Typing…' : 'Stranger is typing';
  els.typing.classList.remove('hidden');
  clearTimeout(typingHide);
  typingHide = setTimeout(hideTyping, 6000);
  scrollDown();
}
function hideTyping() { els.typing.classList.add('hidden'); }

function stopTyping() {
  clearTimeout(typingStop);
  if (typingSent) { typingSent = false; socket?.emit('typing', false); }
}

function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 140)}px`;
}

function showBanned(b = {}) {
  setPhase('idle');
  show('banned');
  const until = b.until ? new Date(b.until) : null;
  const minor = /underage/.test(b.reason || '');
  els.banText.textContent = minor
    ? 'This site is for adults (18+) only. Your access is paused while a moderator reviews this.'
    : until
      ? `Your access is paused for breaking the rules. You can chat again on ${until.toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}.`
      : 'Your access has been permanently restricted for breaking the rules.';
}

function openReport(target) {
  reportTarget = target;
  els.reportForm.reset();
  els.reportModal.showModal();
}

// ------------------------------------------------------------------- wiring
function showNoteError(message) {
  els.noteError.textContent = message;
  els.noteError.classList.toggle('hidden', !message);
  if (message) { $('moreBox').open = true; els.note.focus(); }
}
els.note.value = note;
els.noteCount.textContent = `${note.length}/40`;
els.note.addEventListener('input', () => {
  note = els.note.value;
  store.set('note', note);
  els.noteCount.textContent = `${note.length}/40`;
  showNoteError('');
});
els.note.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); startChat(); } });

els.start.addEventListener('click', startChat);
$('roomBtn').addEventListener('click', () => startRoom());
els.skip.addEventListener('click', skipAction);
els.report.addEventListener('click', () => openReport('current'));

els.composer.addEventListener('submit', (e) => { e.preventDefault(); sendMessage(); });
// Enter sends, on computers and phones alike (the keyboard's key says "Send": enterkeyhint).
// Shift+Enter makes a new line on a computer. Keyboards still composing a word (Hindi IMEs) are left alone.
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendMessage();
  }
});
// Some phone keyboards (Android with word suggestions) don't send a usable Enter key press: they ask
// the page to insert a line break instead. Treat that as "send" too.
els.input.addEventListener('beforeinput', (e) => {
  if ((e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') && !keyShift) {
    e.preventDefault();
    sendMessage();
  }
});
let keyShift = false;
addEventListener('keydown', (e) => { keyShift = e.shiftKey; });
addEventListener('keyup', (e) => { keyShift = e.shiftKey; });
els.input.addEventListener('input', () => {
  autosize();
  els.send.disabled = phase !== 'chatting' || !els.input.value.trim();
  if (phase !== 'chatting') return;
  if (!typingSent && els.input.value) { typingSent = true; socket.emit('typing', true); }
  clearTimeout(typingStop);
  typingStop = setTimeout(stopTyping, 2500);
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
  if (!els.chat.classList.contains('hidden')) { e.preventDefault(); skipAction(); }
});

els.reportForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const reason = new FormData(els.reportForm).get('reason');
  if (!reason) return;
  els.reportModal.close();
  socket?.timeout(8000).emit('report', { reason, details: els.reportDetails.value, target: reportTarget }, (err, res) => {
    if (err) return toast('Report failed. Please try again.');
    if (res?.ok) { canReportPrevious = false; if (reportTarget === 'previous') toast('Reported. Thank you.'); }
    else if (res?.error === 'already_reported') toast('You already reported this chat.');
    else if (res?.error === 'rate_limited') toast('You\'ve sent many reports recently. Please try later.');
    else toast('That chat can no longer be reported.');
  });
});

document.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => {
  const m = $(b.dataset.open);
  if (b.dataset.kind) els.feedbackKind.value = b.dataset.kind;
  m.showModal();
}));
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

els.feedbackForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  // Errors are shown inside the dialog: a toast would sit behind its backdrop, unseen.
  const error = (text) => { els.feedbackError.textContent = text; els.feedbackError.classList.remove('hidden'); };
  els.feedbackError.classList.add('hidden');
  els.feedbackSend.disabled = true;
  try {
    const res = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-device-token': store.get('device', '') },
      body: JSON.stringify({ text: els.feedbackText.value, kind: els.feedbackKind.value }),
    }).catch(() => null);
    const body = res ? await res.json().catch(() => ({})) : {};
    if (res?.ok) {
      els.feedbackModal.close();
      els.feedbackForm.reset();
      toast(body.appeal ? 'Appeal sent. A moderator will review it together with the report.' : 'Thanks! We read every message.');
    } else if (res?.status === 409) error('You already appealed this ban. A moderator will review it.');
    else if (res?.status === 429) error(els.feedbackKind.value === 'appeal' ? 'Too many appeals today. Please try again tomorrow.' : 'You\'ve sent a lot of feedback today. Try again tomorrow.');
    else if (res?.status === 400) error('Please write at least a few words.');
    else error('Could not send. Check your connection and try again.');
  } finally {
    els.feedbackSend.disabled = false;
  }
});
els.feedbackModal.addEventListener('close', () => els.feedbackError.classList.add('hidden'));

els.sound.classList.toggle('off', !soundOn);
els.sound.addEventListener('click', () => { soundOn = !soundOn; store.set('sound', soundOn); els.sound.classList.toggle('off', !soundOn); });
els.theme.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  store.set('theme', next);
});

// --------------------------------------------------------------------- boot
(async function boot() {
  renderTags();
  try { pass = JSON.parse(sessionStorage.getItem('pass')); } catch { pass = null; }
  try {
    config = { ...config, ...(await (await fetch('/api/config')).json()) };
  } catch { /* use defaults */ }
  els.input.maxLength = config.maxMessageLength;
  if (config.turnstileSiteKey) {
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
    turnstileReady = new Promise((resolve, reject) => { s.onload = resolve; s.onerror = reject; });
    turnstileReady.catch(() => {});
    s.async = true;
    document.head.append(s);
  }
  initAccount();
  // Test builds (dev sign-in on) say so, for people a test link is shared with.
  $('testBadge').classList.toggle('hidden', !config.devLogin);
  // A private chat link (#room=<id>). The id is taken out of the address bar so it is not left in history.
  const linked = /^#room=([A-Za-z0-9_-]{22})$/.exec(location.hash)?.[1];
  if (linked) history.replaceState(null, '', location.pathname + location.search);
  // A link opened in a tab that is already on the site only changes the hash: no reload.
  addEventListener('hashchange', () => {
    const id = /^#room=([A-Za-z0-9_-]{22})$/.exec(location.hash)?.[1];
    if (!id) return;
    history.replaceState(null, '', location.pathname + location.search);
    if (phase === 'room' && room?.id === id) return;
    if (phase === 'chatting' || phase === 'searching') {
      sys('Leave this chat first, then open the private chat link again.', { small: true });
      return;
    }
    if (phase === 'room') cancelRoom();
    showInvite(id);
  });
  let waitingRoom = null;
  try { waitingRoom = JSON.parse(sessionStorage.getItem('room')); } catch { /* none */ }
  // The phone reloaded this tab mid-chat: ask for that chat back.
  const seat = sessionStorage.getItem('seat');
  // A tab left for many hours has an expired pass: renew it quietly (18+ was already confirmed) rather
  // than losing the chat or the waiting room. With the human check on, the age gate shows as usual.
  if ((seat || waitingRoom) && !passValid() && store.get('ageConfirmed', false) && !config.turnstileSiteKey) {
    await requestPass().catch(() => {});
  }
  if (seat && passValid()) {
    seatToken = seat;
    restoring = true;
    show('chat');
    els.messages.replaceChildren();
    els.status.textContent = 'Reconnecting…';
    sys('Getting your chat back…', { small: true });
  } else if (linked && linked !== waitingRoom?.id) {
    showInvite(linked);
  } else if (waitingRoom?.id && ROOM_RE.test(waitingRoom.id) && passValid()) {
    // Back from sharing the link (the tab was reloaded): wait in the room again.
    room = waitingRoom;
    show('chat');
    setPhase('room');
    els.messages.replaceChildren(roomCard(room));
  }
  // Connect early (when we already hold a pass) so the online counter is live on the home page.
  if (passValid()) connect();
  else {
    // No socket yet (first visit): keep the counter fresh over HTTP until one connects.
    const poll = () => {
      if (socket?.connected || document.hidden) return;
      fetch('/api/online').then((r) => r.json()).then(({ online }) => {
        if (!socket?.connected) { lastOnline = Number(online) || 0; els.online.textContent = fmtCount(lastOnline); } // a live socket's count wins
      }).catch(() => {});
    };
    poll();
    setInterval(poll, 15_000);
  }
})();

// ---------------------------------------------------------------- about you

const regionNames = (() => { try { return new Intl.DisplayNames([navigator.language || 'en'], { type: 'region' }); } catch { return null; } })();
// Windows has no flag emoji (it shows the letters "IN"), so flags are left out there.
const hasFlags = !/Windows/.test(navigator.userAgent);
const flag = (cc) => (hasFlags ? String.fromCodePoint(...[...cc].map((c) => 0x1f1a5 + c.charCodeAt(0))) : '');
const countryName = (cc) => { try { return regionNames?.of(cc) || cc; } catch { return cc; } };

function searchingText() {
  const who = { f: 'a woman', m: 'a man' }[profile.want];
  const base = who ? `Looking for ${who}${profile.only ? '' : ' first'}` : 'Looking for someone';
  return interests.length ? `${base} who likes ${interests.join(', ')}…` : `${base}…`;
}

const GICON = {
  f: '<circle cx="12" cy="9" r="5"/><path d="M12 14v7M9 18h6"/>',
  m: '<circle cx="10" cy="14" r="5"/><path d="M14 10l6-6M15 4h5v5"/>',
  x: '<circle cx="12" cy="12" r="5"/><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/>',
  u: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
};

/** The card at the top of a new chat: who the stranger says they are, their note, shared interests. */
function introCard({ gender, country, note: theirNote, common, kicker = 'You\'re chatting with' }) {
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  const card = mk('div', 'intro');
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', 'New chat');
  const avatar = mk('div', `intro-avatar g-${gender || 'u'}`);
  // Same line icons as the "I am" tiles (static markup, no user text).
  avatar.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${GICON[gender] || GICON.u}</svg>`;
  avatar.setAttribute('aria-hidden', 'true');
  const body = mk('div', 'intro-body');
  const who = [{ f: 'Woman', m: 'Man', x: 'Other' }[gender], /^[A-Z]{2}$/.test(country) ? `${flag(country)} ${countryName(country)}` : '']
    .filter(Boolean).join(' · ');
  body.append(mk('div', 'intro-kicker', kicker), mk('div', 'intro-who', who || (kicker === 'You\'re chatting with' ? 'A stranger' : 'Your friend')));
  if (theirNote) body.append(mk('p', 'intro-note', `“${theirNote}”`));
  if (common.length) {
    const row = mk('div', 'intro-tags', 'You both like');
    row.append(...common.map(chip));
    body.append(row);
  }
  if (!theirNote && !common.length) body.append(mk('p', 'intro-hint', 'Say hi 👋'));
  card.append(avatar, body);
  return card;
}

function fillCountries() {
  const codes = [];
  for (let a = 65; a <= 90; a++) {
    for (let b = 65; b <= 90; b++) {
      const cc = String.fromCharCode(a, b);
      const name = countryName(cc);
      if (name && name !== cc && !['EU', 'EZ', 'UN', 'QO', 'XA', 'XB', 'ZZ'].includes(cc)) codes.push([cc, name]);
    }
  }
  codes.sort((x, y) => x[1].localeCompare(y[1]));
  // The country the browser suggests goes first, but nothing is chosen for the user.
  const guess = (navigator.language || '').split('-')[1]?.toUpperCase();
  const top = codes.find(([cc]) => cc === guess);
  const opt = ([cc, name]) => new Option(`${flag(cc)} ${name}`.trim(), cc);
  if (top) els.country.add(opt(top));
  for (const c of codes) if (c !== top) els.country.add(opt(c));
}

if (els.genderSeg && els.country && els.wantSeg) {
  fillCountries();
  if (![...els.country.options].some((o) => o.value === profile.country)) profile.country = '';
  els.country.value = profile.country;
  const checked = els.genderSeg.querySelector(`input[value="${['f', 'm', 'x'].includes(profile.gender) ? profile.gender : ''}"]`);
  if (checked) checked.checked = true;
  const wantChecked = els.wantSeg.querySelector(`input[value="${['f', 'm'].includes(profile.want) ? profile.want : ''}"]`);
  if (wantChecked) wantChecked.checked = true;
  els.onlyCheck.checked = Boolean(profile.only);
  // "Only" is a safety option for women; for everyone else a preference always relaxes to anyone.
  els.safeCheck = $('safeCheck');
  els.safeCheck.addEventListener('change', () => {
    profile = { ...profile, safe: els.safeCheck.checked };
    store.set('profile', profile);
    if (socket?.connected) socket.emit('safe', safeOn()); // applies to the chat already open, too
  });
  const syncWant = () => {
    // Safe mode: offered to women, on unless they switched it off.
    $('safeRow').classList.toggle('hidden', profile.gender !== 'f');
    els.safeCheck.checked = safeOn();
    const canOnly = profile.gender === 'f' && profile.want !== '';
    els.onlyRow.classList.toggle('hidden', !canOnly);
    if (!canOnly) profile.only = false;
    els.wantHint.classList.toggle('hidden', !profile.want || profile.only);
    store.set('profile', profile);
  };
  syncWant();
  const setGender = (g) => {
    profile = { ...profile, gender: g };
    els.genderSeg.querySelector(`input[value="${g}"]`).checked = true;
    document.dispatchEvent(new Event('plus-changed'));
  };
  els.genderSeg.addEventListener('click', (e) => {
    const input = e.target.closest('label')?.querySelector('input');
    if (!input) return;
    e.preventDefault(); // tap the chosen one again to clear it
    setGender(profile.gender === input.value ? '' : input.value);
  });
  els.wantSeg.addEventListener('change', (e) => {
    if (e.target.value === 'f' && plusLocked()) {
      // Locked: explain Plus instead of silently choosing.
      els.wantSeg.querySelector('input[value=""]').checked = true;
      openPlus();
      return;
    }
    profile = { ...profile, want: e.target.value };
    syncWant();
  });
  document.querySelector('.plus-go').addEventListener('click', () => {
    if (plusLocked()) return;
    profile = { ...profile, want: 'f' };
    els.wantSeg.querySelector('input[value="f"]').checked = true;
    syncWant();
  });
  document.addEventListener('plus-changed', () => {
    if (profile.want === 'f' && plusLocked()) {
      profile = { ...profile, want: '' };
      els.wantSeg.querySelector('input[value=""]').checked = true;
    }
    $('plusTag').classList.toggle('hidden', !plusLocked());
    syncWant();
  });
  els.onlyCheck.addEventListener('change', () => { profile = { ...profile, only: els.onlyCheck.checked }; syncWant(); });
  els.country.addEventListener('change', () => { profile = { ...profile, country: els.country.value }; store.set('profile', profile); });
}

// ---------------------------------------------------------------- account / Plus
// Signing in is only needed for Plus. The server keeps no name or email, only a random id.

/** { token, plus } or null */
let account = store.get('account', null);
/** Safe mode is on by default for women; they can switch it off. */
/*
 * Safe mode for the chat that is open. Starts as her setting on the home screen; the 🛡️ switch on top
 * (women only) changes it for this chat only. Her home setting stays as it is for the next chat.
 */
let chatSafe = false;
function setChatSafe(on, tell = false) {
  chatSafe = on;
  els.safeBtn.textContent = on ? '🛡️ Safe on' : '🛡️ Safe off';
  els.safeBtn.setAttribute('aria-pressed', String(on));
  els.safeBtn.classList.toggle('off', !on);
  if (!tell) return;
  socket?.emit('safe', on);
  toast(on ? 'Safe mode is on for this chat.' : 'Safe mode is off for this chat. Explicit messages will be shown.');
}
els.safeBtn.addEventListener('click', () => setChatSafe(!chatSafe, true));

function safeOn() {
  return profile.gender === 'f' && profile.safe !== false;
}

/** Only "meet women" is Plus, and it is free for women. */
const plusLocked = () => Boolean(config.preferenceNeedsPlus) && profile.gender !== 'f' && !account?.plus;

function setAccount(a) {
  account = a;
  store.set('account', a);
  renderPlus();
  document.dispatchEvent(new Event('plus-changed'));
}

function renderPlus() {
  const signedIn = Boolean(account);
  $('plusSignedOut').classList.toggle('hidden', signedIn);
  $('plusSignedIn').classList.toggle('hidden', !signedIn);
  $('plusStatus').textContent = account?.plus ? '✅ Plus is on. Choose “Women” under Meet.' : 'Signed in. Plus is not active on this account yet.';
  els.plusBtn.innerHTML = `<span class="plus-star">⭐ </span>Plus${account?.plus ? ' ✓' : ''}`; // the star hides on narrow phones
}

function plusError(msg) {
  $('plusError').textContent = msg;
  $('plusError').classList.toggle('hidden', !msg);
}

async function signInWith(path, body) {
  plusError('');
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(r.status === 429 ? 'Too many tries. Please wait a few minutes.' : 'Sign-in failed. Please try again.');
    const { account: token, plus } = await r.json();
    setAccount({ token, plus });
  } catch (err) {
    plusError(err.message);
  }
}

let googleLoaded = null;
function loadGoogle() {
  // Google's script is only loaded when someone opens this dialog, never on the normal chat page.
  googleLoaded ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = resolve;
    s.onerror = reject;
    document.head.append(s);
  }).then(() => {
    /* global google */
    google.accounts.id.initialize({ client_id: config.googleClientId, callback: ({ credential }) => signInWith('/api/auth/google', { credential }) });
    google.accounts.id.renderButton($('googleBtn'), { theme: 'outline', size: 'large', text: 'continue_with', shape: 'pill' });
  });
  googleLoaded.catch(() => plusError('Could not load Google sign-in. Check your connection.'));
  return googleLoaded;
}

function openPlus() {
  renderPlus();
  plusError('');
  if (!account && config.googleClientId) loadGoogle();
  if (!account && !config.googleClientId && !config.devLogin) plusError('Sign-in is not available yet.');
  els.plusModal.showModal();
}

function initAccount() {
  const enabled = config.preferenceNeedsPlus && (config.googleClientId || config.devLogin);
  els.plusBtn.classList.toggle('hidden', !enabled && !account);
  $('plusBeta').classList.toggle('hidden', !config.plusFreeWithAccount);
  $('devLoginBtn').classList.toggle('hidden', !config.devLogin);
  $('googleBtn').classList.toggle('hidden', !config.googleClientId);
  renderPlus();
  document.dispatchEvent(new Event('plus-changed'));
  if (account) {
    // Refresh Plus status; a deleted or forged account signs out quietly.
    fetch('/api/me', { headers: { 'x-account': account.token } })
      .then((r) => (r.status === 401 ? setAccount(null) : r.ok && r.json().then(({ plus }) => setAccount({ ...account, plus }))))
      .catch(() => {});
  }
}

els.plusBtn.addEventListener('click', openPlus);
$('devLoginBtn').addEventListener('click', () => {
  const name = prompt('Test account name (any word):', 'tester');
  if (name) signInWith('/api/auth/dev', { name });
});
$('signOutBtn').addEventListener('click', () => {
  setAccount(null);
  els.plusModal.close();
  if (window.google?.accounts?.id) google.accounts.id.disableAutoSelect();
  toast('Signed out');
});
$('deleteAcctBtn').addEventListener('click', async () => {
  if (!confirm('Delete your account? Plus will be removed. This cannot be undone.')) return;
  await fetch('/api/me', { method: 'DELETE', headers: { 'x-account': account.token } }).catch(() => {});
  setAccount(null);
  els.plusModal.close();
  toast('Account deleted');
});

// Summary on the collapsed "Interests, country & note" row, so people see what is set.
function updateMoreSummary() {
  const parts = [];
  if (interests.length) parts.push(interests.join(', '));
  if (profile.country) parts.push(countryName(profile.country));
  if (note) parts.push(`“${note}”`);
  $('moreSummary').textContent = parts.join(' · ') || 'Optional';
}
for (const ev of ['input', 'change']) document.getElementById('moreBox').addEventListener(ev, () => setTimeout(updateMoreSummary));
document.getElementById('tagList').addEventListener('click', () => setTimeout(updateMoreSummary));
updateMoreSummary();
