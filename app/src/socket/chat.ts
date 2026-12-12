import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { Server, Socket } from 'socket.io';
import type { Config } from '../config.js';
import { ContentFilter, normaliseTags } from '../core/filter.js';
import { clientIp, hashIp } from '../core/ip.js';
import { metrics } from '../core/metrics.js';
import { checkNote, statesMinorAge } from '../core/note.js';
import { pinHash, readAccount, readPass, readResume, signResume } from '../core/pass.js';
import { parseProfile } from '../core/profile.js';
import { isExplicit, wantsExplicit } from '../core/safe.js';
import {
  REPORT_REASONS,
  SEVERE_REASONS,
  type Ban,
  hasPlus,
  type BanTarget,
  type Intro,
  type ReportReason,
  type Store,
  type TranscriptLine,
} from '../core/store.js';

type EndReason = 'skip' | 'disconnect' | 'idle' | 'report' | 'banned' | 'filter' | 'restart' | 'safe';

interface SocketData {
  /**
   * This tab's chat seat: what the session, queue and chat records are keyed by, and the room its
   * messages go to. It is the socket id of the tab's first connection and stays the same when the
   * tab reconnects with its resume token, so a chat survives a dropped connection.
   */
  sid: string;
  /** Set when this connection took back a seat that was in a chat. */
  resumed?: boolean;
  /** The newest message time the client already has (for replaying what it missed). */
  resumeSince?: number;
  ip: string;
  dev: string;
  tags: string[];
  recent: string[];
  /** Explicit messages hidden by the partner's safe mode, in this chat. */
  safeStrikes?: { chat: string; n: number };
  msgTimes: number[];
  /** Delivery receipts sent recently (a cap, so they cannot be used to flood the partner). */
  receiptTimes: number[];
  lastTyping: number;
  lastActive: number;
  lastTouch: number;
  searchStartedAt: number;
  fallbackTimer?: NodeJS.Timeout;
  /** Resolves once the session exists in Redis. Every handler waits for it. */
  ready: Promise<void>;
}

type Ack = (res: { ok: boolean; error?: string; ts?: number }) => void;
const noAck: Ack = () => {};

/**
 * Escalating cooldown, in minutes, by how many *different* devices reported
 * the same device in the last 24h. One report alone never bans (a single angry
 * user cannot get someone banned), but the pair is never matched again.
 */
const ESCALATION_MINUTES = [0, 0, 15, 60, 360, 1440];

/** Refresh the Redis session TTL at most this often per socket. */
const TOUCH_EVERY_MS = 60_000;
/** A private room id: 128 random bits, base64url. */
/** Safe mode as a private-chat request sends it: `{ safe: true }`. */
const safeFlag = (p: unknown) => Boolean(p && typeof p === 'object' && (p as { safe?: unknown }).safe === true);
const ROOM_ID = /^[A-Za-z0-9_-]{22}$/;
/** Explicit messages a safe-mode user is spared before the chat is ended for them. */
const SAFE_STRIKES_TO_END = 3;

/** Seconds until the current fixed rate-limit window of `windowSeconds` ends. */
const windowLeft = (windowSeconds: number) => Math.ceil(windowSeconds - ((Date.now() / 1000) % windowSeconds));

const sidOf = (s: { id: string; data: unknown }): string => (s.data as Partial<SocketData> | undefined)?.sid ?? s.id;

type ChatRecord = NonNullable<Awaited<ReturnType<Store['getChat']>>>;
/** One side's intro (note, gender, country) as stored with the chat. */
function introOf(c: ChatRecord, sideA: boolean): Intro {
  return sideA
    ? { note: c.noteA, gender: c.genderA, country: c.countryA }
    : { note: c.noteB, gender: c.genderB, country: c.countryB };
}

export class ChatService {
  readonly nodeId = randomUUID();
  private sweepTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private online = 0;
  private draining = false;
  /** Seats whose connection is on this instance (seat id -> socket). */
  private readonly seats = new Map<string, Socket>();
  /** Seats that dropped mid-chat and may come back: their chat ends when the timer fires. */
  private readonly away = new Map<string, { conn: string; timer: NodeJS.Timeout }>();

  constructor(
    private readonly io: Server,
    private readonly store: Store,
    private readonly cfg: Config,
    private readonly log: Logger,
    private readonly filter: ContentFilter,
  ) {}

  start(): void {
    this.io.use((socket, next) => void this.authenticate(socket, next));
    this.io.on('connection', (socket) => this.onConnection(socket));
    this.sweepTimer = setInterval(
      () => void this.sweep().catch((e) => this.log.error(e, 'sweep failed')),
      this.cfg.SWEEP_INTERVAL_MS,
    );
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), 5_000);
    void this.heartbeat();
  }

  // ------------------------------------------------------------- handshake

  private ipOf(socket: Socket): string {
    const raw = clientIp(socket.handshake.headers, socket.conn.remoteAddress, this.cfg.TRUST_PROXY_HOPS);
    return hashIp(raw, this.cfg.IP_HASH_SECRET);
  }

  private async authenticate(socket: Socket, next: (err?: Error) => void): Promise<void> {
    const fail = (code: string, extra: Record<string, unknown> = {}) => {
      const err = new Error(code) as Error & { data?: unknown };
      err.data = { code, ...extra };
      metrics.rejected.inc({ reason: `handshake_${code}` });
      next(err);
    };
    try {
      if (this.draining) return fail('restarting');
      const ip = this.ipOf(socket);
      const pass = readPass(socket.handshake.auth?.pass, this.cfg.SESSION_SECRET, ip);
      if (!pass) return fail('no_pass');
      const ban = await this.store.activeBan(pass.dev, ip);
      if (ban) return fail('banned', { until: ban.until, reason: ban.reason });

      const perDevice = await this.store.incrConnections('d', pass.dev);
      const perIp = await this.store.incrConnections('i', ip);
      if (perDevice > this.cfg.MAX_CONNECTIONS_PER_DEVICE || perIp > this.cfg.MAX_CONNECTIONS_PER_IP) {
        await this.store.decrConnections('d', pass.dev);
        await this.store.decrConnections('i', ip);
        return fail('too_many_connections');
      }
      // Coming back to a chat after a dropped connection? Only for this device, and only while
      // that chat is still going: anything else gets a fresh seat.
      let sid = socket.id;
      let resumed = false;
      const resume = readResume(socket.handshake.auth?.resume, this.cfg.SESSION_SECRET);
      if (resume && resume.dev === pass.dev && this.cfg.RECONNECT_GRACE_SECONDS > 0) {
        const sess = await this.store.getSession(resume.sid);
        if (sess?.dev === pass.dev && sess.state === 'CONNECTED') {
          sid = resume.sid;
          resumed = true;
        }
      }
      const since = Number(socket.handshake.auth?.since);
      (socket.data as Partial<SocketData>) = {
        sid,
        resumed,
        resumeSince: Number.isFinite(since) && since > 0 ? since : 0,
        ip,
        dev: pass.dev,
        tags: [],
        recent: [],
        msgTimes: [],
        receiptTimes: [],
        lastTyping: 0,
        lastActive: Date.now(),
        lastTouch: Date.now(),
        searchStartedAt: 0,
      };
      next();
    } catch (err) {
      this.log.error({ err }, 'handshake error');
      fail('server_error');
    }
  }

  // ------------------------------------------------------------ connection

  /**
   * Handlers are registered synchronously, before any await. Socket.IO does not
   * buffer events for listeners that do not exist yet, so registering them after
   * the Redis setup used to drop a 'search' sent the instant the socket connected.
   */
  private onConnection(socket: Socket): void {
    const data = socket.data as SocketData;
    metrics.connections.inc();
    this.online++;
    const sid = data.sid;
    this.seats.set(sid, socket);
    data.ready = (async () => {
      if (data.resumed) await this.takeSeatBack(socket);
      await socket.join([sid, `dev:${data.dev}`, `ip:${data.ip}`]);
      if (data.resumed) await this.restoreChat(socket);
      else {
        await this.store.createSession(sid, data.ip, data.dev);
        socket.emit('session', { token: signResume(sid, data.dev, this.cfg.SESSION_SECRET), resumed: false });
      }
      void this.store.visitor(data.dev);
      this.heartbeatSoon();
    })();
    data.ready.catch((err) => {
      this.log.error({ err }, 'session setup failed');
      socket.disconnect(true);
    });

    // Every handler is wrapped: a malformed payload must never crash the server.
    const on = (event: string, fn: (...args: any[]) => Promise<void>) => {
      socket.on(event, (...args: unknown[]) => {
        data.lastActive = Date.now();
        data.ready
          .then(() => {
            if (Date.now() - data.lastTouch > TOUCH_EVERY_MS) {
              data.lastTouch = Date.now();
              void this.store.touchSession(sidOf(socket));
            }
            return fn(...args);
          })
          .catch((err: unknown) => {
            this.log.error({ err, event }, 'handler error');
            const ack = args.find((a) => typeof a === 'function') as Ack | undefined;
            ack?.({ ok: false, error: 'server_error' });
          });
      });
    };

    // The page came back to the foreground and checks its connection is really alive.
    on('alive', async (ack: unknown) => { if (typeof ack === 'function') (ack as Ack)({ ok: true }); });
    on('search', (payload: unknown) => this.onSearch(socket, payload));
    // Safe mode switched on or off mid-chat: it counts from the next message.
    on('safe', async (on: unknown) => {
      // Turned on during a chat = her choice for this chat: her own messages won't switch it off again.
      const sess = on === true ? await this.store.getSession(sidOf(socket)) : null;
      await this.store.setSafe(sidOf(socket), on === true, sess?.state === 'CONNECTED' ? sess.chat ?? '' : '');
    });
    on('cancel', () => this.onCancel(socket));
    on('leave', () => this.endChat(sidOf(socket), 'skip'));
    on('message', (text: unknown, ack: unknown) => this.onMessage(socket, text, typeof ack === 'function' ? (ack as Ack) : noAck));
    on('typing', (isTyping: unknown) => this.onTyping(socket, isTyping === true));
    on('delivered', (ts: unknown) => this.onDelivered(socket, ts));
    on('room_create', (p: unknown) => this.onRoomCreate(socket, p));
    on('room_join', (id: unknown) => this.onRoomJoin(socket, id));
    on('room_cancel', () => this.onRoomCancel(socket));
    on('report', (payload: unknown, ack: unknown) =>
      this.onReport(socket, payload, typeof ack === 'function' ? (ack as Ack) : noAck),
    );

    socket.on('disconnect', () => {
      metrics.connections.dec();
      this.online--;
      this.heartbeatSoon();
      clearTimeout(data.fallbackTimer);
      if (this.seats.get(sid) === socket) this.seats.delete(sid);
      void (async () => {
        await data.ready.catch(() => {}); // never clean up before the session exists
        await this.store.decrConnections('d', data.dev);
        await this.store.decrConnections('i', data.ip);
        const sess = await this.store.getSession(sid);
        if (sess && sess.conn !== socket.id) return; // the same tab is already back on a newer connection
        // Mid-chat: phones drop the connection when a tab or app goes to the background. Keep the chat
        // for a while so the same tab can come back; the partner is told and their messages wait.
        const grace = this.cfg.RECONNECT_GRACE_SECONDS * 1000;
        if (sess?.state === 'CONNECTED' && sess.partner && grace > 0 && !this.draining) {
          await this.store.markAway(sid);
          this.io.to(sess.partner).emit('partner_away', { seconds: this.cfg.RECONNECT_GRACE_SECONDS });
          const timer = setTimeout(() => void this.expireAway(sid, socket.id).catch((err) => this.log.error({ err }, 'away expiry failed')), grace);
          timer.unref();
          this.away.set(sid, { conn: socket.id, timer });
          return;
        }
        await this.store.leaveRoom(sid); // the room stays; this tab rejoins it when it comes back
        await this.endChat(sid, 'disconnect');
        await this.store.deleteSession(sid);
      })().catch((err) => this.log.error({ err }, 'disconnect cleanup failed'));
    });
  }

  // ---------------------------------------------------------------- resume

  /**
   * The same tab came back on a new connection. An older connection may still look alive here
   * (a frozen phone tab is only noticed after the ping timeout): it hands the seat over and is closed.
   * The old connection's id can be the seat id itself, and the new socket joins that room, so the
   * new socket is always excluded (the Redis adapter may apply this after the join).
   */
  private async takeSeatBack(socket: Socket): Promise<void> {
    const sid = (socket.data as SocketData).sid;
    const pending = this.away.get(sid);
    if (pending) {
      clearTimeout(pending.timer);
      this.away.delete(sid);
    }
    const before = await this.store.getSession(sid);
    await this.store.takeSeat(sid, socket.id);
    if (before && before.conn !== socket.id) {
      this.io.to(before.conn).except(socket.id).emit('replaced');
      this.io.in(before.conn).except(socket.id).disconnectSockets(true);
    }
  }

  /** Tell the returning tab where its chat stands, and give it the messages it missed. */
  private async restoreChat(socket: Socket): Promise<void> {
    const data = socket.data as SocketData;
    const sid = data.sid;
    const token = signResume(sid, data.dev, this.cfg.SESSION_SECRET);
    const sess = await this.store.getSession(sid);
    const chat = sess?.state === 'CONNECTED' && sess.chat ? await this.store.getChat(sess.chat) : null;
    if (!sess || !chat || !sess.partner || !sess.chat) {
      // The chat ended while this tab was away (the stranger left).
      if (!sess) await this.store.createSession(sid, data.ip, data.dev, socket.id);
      socket.emit('session', { token, resumed: false });
      return;
    }
    const lines = (await this.store.getTranscript(sess.chat))
      .filter((l) => l.ts > (data.resumeSince ?? 0))
      .map((l) => ({ mine: l.from === sid, text: l.text, ts: l.ts }));
    // introOf(chat, true) is side A's intro: the stranger is side A when this tab is side B.
    socket.emit('session', { token, resumed: true, chat: { ...introOf(chat, chat.b === sid), room: chat.room, safe: await this.store.isSafe(sid), lines } });
    this.io.to(sess.partner).emit('partner_back');
    metrics.drops.inc({ outcome: 'back' });
    this.log.debug('chat resumed after a dropped connection');
  }

  /** The grace period ran out and the tab did not come back: end the chat as a disconnect. */
  private async expireAway(sid: string, conn: string): Promise<void> {
    if (this.away.get(sid)?.conn === conn) this.away.delete(sid);
    const sess = await this.store.getSession(sid);
    if (!sess || sess.conn !== conn) return; // it came back (possibly on another instance)
    if (sess.state === 'CONNECTED') metrics.drops.inc({ outcome: 'expired' });
    await this.endChat(sid, 'disconnect');
    await this.store.deleteSession(sid);
  }

  // ---------------------------------------------------------------- search

  /** The client is waiting on a spinner: every search must end in an answer. */
  private rejectSearch(socket: Socket, code: string, message: string): void {
    metrics.rejected.inc({ reason: `search_${code}` });
    socket.emit('search_rejected', { code, message });
  }

  private async onSearch(socket: Socket, payload: unknown): Promise<void> {
    const data = socket.data as SocketData;
    const ban = await this.store.activeBan(data.dev, data.ip);
    if (ban) return this.notifyBanned(sidOf(socket), ban);
    const note = checkNote((payload as { note?: unknown } | undefined)?.note, this.filter);
    if (!note.ok) {
      metrics.rejected.inc({ reason: `note_${note.code}` });
      return void socket.emit('search_rejected', { code: 'note', reason: note.code, message: note.message });
    }
    const okDevice = await this.store.hit('search:d', data.dev, this.cfg.SEARCHES_PER_MINUTE_PER_DEVICE, 60);
    const okIp = await this.store.hit('search:i', data.ip, this.cfg.SEARCHES_PER_MINUTE_PER_IP, 60);
    if (!okDevice || !okIp) {
      return this.rejectSearch(socket, 'slow_down', 'You are skipping too fast. Take a breath and try again in a moment.');
    }
    const tags = normaliseTags((payload as { interests?: unknown } | undefined)?.interests);
    data.tags = tags;
    data.searchStartedAt = Date.now();
    clearTimeout(data.fallbackTimer);

    const opts = {
      mode: 'start' as const,
      tags,
      allowRandom: tags.length === 0 || this.cfg.INTEREST_FALLBACK_SECONDS === 0,
      allowSameDevice: this.cfg.ALLOW_SAME_DEVICE_MATCH,
      strictMs: this.cfg.PREF_STRICT_SECONDS * 1000,
      fairCap: this.cfg.FAIR_STREAK_CAP,
    };
    const profile = parseProfile((payload as { profile?: unknown } | undefined)?.profile);
    // "Meet women" is a Plus feature (women are the scarce side), free for women themselves. "Meet men" is free.
    if (this.cfg.PREFERENCE_NEEDS_PLUS && profile.want === 'f' && profile.gender !== 'f') {
      const id = readAccount((payload as { account?: unknown } | undefined)?.account, this.cfg.SESSION_SECRET);
      if (!hasPlus(id ? await this.store.getAccount(id) : null, this.cfg)) {
        metrics.rejected.inc({ reason: 'plus_required' });
        return void socket.emit('search_rejected', { code: 'plus', message: 'Meeting women first is a Plus feature.' });
      }
    }
    await this.store.leaveRoom(sidOf(socket)); // searching means no longer waiting in a private room
    const saveIntro = () => Promise.all([this.store.setNote(sidOf(socket), note.note), this.store.setProfile(sidOf(socket), profile)]);
    await saveIntro();
    let res = await this.store.search(sidOf(socket), opts);
    if (res.kind === 'missing') {
      // The Redis session expired (or Redis was restored): rebuild it and retry once.
      await this.store.createSession(sidOf(socket), data.ip, data.dev);
      await saveIntro();
      res = await this.store.search(sidOf(socket), opts);
    }
    if (res.kind === 'invalid' || res.kind === 'missing') {
      const sess = await this.store.getSession(sidOf(socket));
      if (sess?.state === 'SEARCHING') socket.emit('searching', { interests: tags }); // double click: still searching
      else if (sess?.state !== 'CONNECTED') this.rejectSearch(socket, 'retry', 'Could not start a search. Please try again.');
      return;
    }
    void this.store.stat('searches');
    void this.store.stat(`searches_${profile.gender || 'u'}`);
    socket.emit('searching', { interests: tags });

    if (res.kind === 'matched') return this.onMatched(sidOf(socket), res.partner, res.common);

    // Search again later: interests fall back to anyone, and a gender preference relaxes after its strict window
    // (a waiting user is only looked at when someone else searches, so the retry is what relaxes it).
    const relaxAt = data.searchStartedAt + opts.strictMs + 250;
    const retryIn = (ms: number, notice: boolean) => {
      data.fallbackTimer = setTimeout(() => {
        void (async () => {
          const retry = await this.store.search(sidOf(socket), { ...opts, mode: 'retry', allowRandom: true });
          if (retry.kind === 'matched') return this.onMatched(sidOf(socket), retry.partner, retry.common);
          if (retry.kind !== 'queued') return;
          if (notice) socket.emit('notice', { code: 'fallback', message: 'No one with your interests right now. Looking for anyone…' });
          if (relaxAt > Date.now()) retryIn(relaxAt - Date.now(), false);
        })().catch((err) => this.log.error({ err }, 'fallback search failed'));
      }, ms);
    };
    if (tags.length && this.cfg.INTEREST_FALLBACK_SECONDS > 0) retryIn(this.cfg.INTEREST_FALLBACK_SECONDS * 1000, true);
    else if (opts.strictMs > 0) retryIn(relaxAt - Date.now(), false);
  }

  private async onMatched(sid: string, partner: string, common: string[], room = false): Promise<void> {
    const local = this.seats.get(sid);
    if (local) {
      const d = local.data as SocketData;
      clearTimeout(d.fallbackTimer);
      metrics.matchWait.observe((Date.now() - d.searchStartedAt) / 1000);
    }
    metrics.matches.inc({ kind: common.length ? 'interest' : 'random' });
    void this.store.stat('matches');
    // The partner may be connected to a different instance: the Redis adapter routes it.
    // Each side sees the other's note, gender and country. `sid` ran the search, so it is side A of the chat.
    const [a, b, sess] = await Promise.all([this.store.getIntro(sid), this.store.getIntro(partner), this.store.getSession(sid)]);
    if (sess?.chat) await this.store.setChatIntros(sess.chat, a, b);
    const at = Date.now();
    this.io.to(sid).emit('matched', { interests: common, at, room, ...b });
    this.io.to(partner).emit('matched', { interests: common, at, room, ...a });
    this.log.debug({ interest: common.length > 0 }, 'matched');
  }

  // ---------------------------------------------------------- private rooms

  /**
   * A private room: a secret link for one chat with one person (see ROOM_JOIN). The creator waits in it
   * straight away. Same 18+ pass, bans, filters and reports as random chat; it is deleted when the chat ends.
   */
  private async onRoomCreate(socket: Socket, raw: unknown): Promise<void> {
    const data = socket.data as SocketData;
    const ban = await this.store.activeBan(data.dev, data.ip);
    if (ban) return this.notifyBanned(data.sid, ban);
    // Someone reported in the last day can still chat at random, but not open private chats.
    if (await this.store.reportedRecently(data.dev)) {
      metrics.rejected.inc({ reason: 'room_reported' });
      return void socket.emit('room_error', { code: 'not_now' });
    }
    // Counted per hour and per day (fixed windows). The answer says when the next one is possible.
    for (const [bucket, limit, window] of [
      ['room:d', this.cfg.ROOMS_PER_HOUR_PER_DEVICE, 3600],
      ['roomday:d', this.cfg.ROOMS_PER_DAY_PER_DEVICE, 86400],
    ] as const) {
      if (!(await this.store.hit(bucket, data.dev, limit, window))) {
        if (bucket === 'roomday:d') await this.store.unhit('room:d', data.dev, 3600); // not made after all
        metrics.rejected.inc({ reason: 'room_rate' });
        return void socket.emit('room_error', { code: 'slow_down', retryIn: windowLeft(window) });
      }
    }
    const id = randomBytes(16).toString('base64url');
    const pin = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.store.createRoom(data.dev, id, pinHash(id, pin, this.cfg.SESSION_SECRET));
    metrics.rooms.inc({ event: 'created' });
    await this.enterRoom(socket, id, pin, safeFlag(raw), true);
  }

  private async onRoomJoin(socket: Socket, raw: unknown): Promise<void> {
    const { id, pin } = (raw && typeof raw === 'object' ? raw : {}) as { id?: unknown; pin?: unknown };
    if (typeof id !== 'string' || !ROOM_ID.test(id)) return void socket.emit('room_error', { code: 'gone' });
    const data = socket.data as SocketData;
    const ban = await this.store.activeBan(data.dev, data.ip);
    if (ban) return this.notifyBanned(data.sid, ban);
    if (await this.store.isLimited('badpin:d', data.dev, this.cfg.ROOM_BAD_PINS_PER_HOUR_PER_DEVICE, 3600)) {
      metrics.rejected.inc({ reason: 'room_pin_rate' });
      return void socket.emit('room_error', { code: 'pin_slow', retryIn: windowLeft(3600) });
    }
    await this.enterRoom(socket, id, typeof pin === 'string' && /^\d{6}$/.test(pin) ? pin : '', safeFlag(raw));
  }

  private async enterRoom(socket: Socket, id: string, pin: string, safe: boolean, created = false): Promise<void> {
    const data = socket.data as SocketData;
    clearTimeout(data.fallbackTimer);
    await this.endChat(data.sid, 'skip'); // stop a search (or chat) this tab was in
    await this.store.leaveRoom(data.sid);
    const hash = pinHash(id, pin, this.cfg.SESSION_SECRET);
    const join = () => this.store.joinRoom(data.sid, id, this.cfg.ALLOW_SAME_DEVICE_MATCH, hash, this.cfg.ROOM_PIN_TRIES);
    let res = await join();
    if (res.kind === 'missing') {
      await this.store.createSession(data.sid, data.ip, data.dev, socket.id);
      res = await join();
    }
    // Safe mode protects private chats too. (Random chats send it with 'search'; rooms skip that step.)
    if (res.kind === 'waiting' || res.kind === 'matched') await this.store.setSafe(data.sid, safe);
    // Only the creator is told the PIN (once, when the room is made); they pass it on themselves.
    const info = created ? { id, pin } : { id };
    if (res.kind === 'waiting') return void socket.emit('room', info);
    if (res.kind === 'matched') {
      metrics.rooms.inc({ event: 'chat' });
      return this.onMatched(data.sid, res.partner, [], true); // straight into the chat: no waiting screen
    }
    if (res.kind === 'full') {
      // One of the two people, back in a new tab (e.g. tapped the link again after the connection
      // dropped): hand them a resume token for their own seat instead of turning them away.
      const chat = res.chatId ? await this.store.getChat(res.chatId) : null;
      const mine = chat && (chat.devA === data.dev ? chat.a : chat.devB === data.dev ? chat.b : null);
      if (mine) {
        metrics.rooms.inc({ event: 'rejoin' });
        return void socket.emit('room_error', { code: 'rejoin', token: signResume(mine, data.dev, this.cfg.SESSION_SECRET) });
      }
      return void socket.emit('room_error', { code: 'full' });
    }
    if (res.kind === 'bad_pin') {
      metrics.rooms.inc({ event: 'bad_pin' });
      await this.store.hit('badpin:d', data.dev, this.cfg.ROOM_BAD_PINS_PER_HOUR_PER_DEVICE, 3600);
      return void socket.emit('room_error', { code: 'bad_pin', triesLeft: res.triesLeft });
    }
    if (res.kind === 'locked') {
      metrics.rooms.inc({ event: 'locked' });
      // The person waiting learns why the room closed; the guesser is told they used up their tries.
      if (res.waiting && res.waiting !== data.sid) this.io.to(res.waiting).emit('room_error', { code: 'locked' });
      return void socket.emit('room_error', { code: 'too_many' });
    }
    socket.emit('room_error', { code: res.kind === 'missing' || res.kind === 'invalid' ? 'retry' : res.kind });
  }

  /** Either person may end a room before the chat starts: the link stops working for both. */
  private async onRoomCancel(socket: Socket): Promise<void> {
    const data = socket.data as SocketData;
    const left = await this.store.leaveRoom(sidOf(socket), true);
    // Cancelled by its creator before anyone joined: no chat happened, so it does not count.
    if (left && left.creator === data.dev) {
      await this.store.unhit('room:d', data.dev, 3600);
      await this.store.unhit('roomday:d', data.dev, 86400);
    }
  }

  private async onCancel(socket: Socket): Promise<void> {
    const data = socket.data as SocketData;
    clearTimeout(data.fallbackTimer);
    const res = await this.store.leave(sidOf(socket), this.cfg.TRANSCRIPT_TTL_SECONDS);
    if (res.kind === 'ended') return this.announceEnd(sidOf(socket), res, 'skip');
    socket.emit('idle');
  }

  /** End whatever `sid` is doing and tell both sides why. */
  async endChat(sid: string, reason: EndReason): Promise<void> {
    const local = this.seats.get(sid);
    if (local) clearTimeout((local.data as SocketData).fallbackTimer);
    const res = await this.store.leave(sid, this.cfg.TRANSCRIPT_TTL_SECONDS);
    if (res.kind === 'ended') this.announceEnd(sid, res, reason);
    else if (res.kind === 'idle' && res.wasSearching && reason !== 'disconnect') this.io.to(sid).emit('idle');
  }

  private announceEnd(sid: string, res: { partner: string; since: number }, reason: EndReason): void {
    metrics.chatDuration.observe((Date.now() - res.since) / 1000);
    this.io.to(sid).emit('ended', { by: 'you', reason });
    // Never tell the reported person they were reported: it invites retaliation.
    const partnerReason = reason === 'report' || reason === 'filter' || reason === 'banned' || reason === 'safe' ? 'skip' : reason;
    this.io.to(res.partner).emit('ended', { by: 'stranger', reason: partnerReason });
  }

  // -------------------------------------------------------------- messages

  private allowMessageRate(data: SocketData): boolean {
    const now = Date.now();
    data.msgTimes = data.msgTimes.filter((t) => now - t < this.cfg.MESSAGE_RATE_WINDOW_MS);
    if (data.msgTimes.length >= this.cfg.MESSAGE_RATE_LIMIT) return false;
    data.msgTimes.push(now);
    return true;
  }

  private async onMessage(socket: Socket, raw: unknown, ack: Ack): Promise<void> {
    const data = socket.data as SocketData;
    if (!this.allowMessageRate(data)) {
      metrics.rejected.inc({ reason: 'message_rate' });
      return ack({ ok: false, error: 'rate_limited' });
    }
    const sess = await this.store.getSession(sidOf(socket));
    if (!sess || sess.state !== 'CONNECTED' || !sess.partner || !sess.chat) {
      return ack({ ok: false, error: 'not_connected' });
    }
    const secondsIn = (Date.now() - (sess.since ?? Date.now())) / 1000;
    const verdict = this.filter.check(raw, secondsIn, this.cfg.LINK_BLOCK_SECONDS, data.recent);
    if (!verdict.ok) {
      metrics.rejected.inc({ reason: verdict.reason });
      if (verdict.reason === 'blocked_term') {
        await this.autoFlag(socket, sess.chat, typeof raw === 'string' ? raw : '', verdict.severe, verdict.term);
      }
      return ack({ ok: false, error: verdict.reason });
    }
    // Child safety first: someone saying they are under 18 is not delivered, the chat ends, and a
    // high-priority report goes to moderators (with the usual cooldown on that browser).
    if (statesMinorAge(verdict.text)) {
      metrics.rejected.inc({ reason: 'minor_age' });
      ack({ ok: false, error: 'minor' });
      return this.autoFlag(socket, sess.chat, verdict.text, true, 'stated age under 18', 'underage');
    }
    data.recent = [...data.recent.slice(-4), verdict.text.toLowerCase()];
    const explicit = isExplicit(verdict.text);
    // Safe mode protects her from what she did not ask for. If she writes explicitly herself, she wants
    // that conversation: safe mode goes off for this chat and she is told (with a way to keep it on).
    // The stranger is never told.
    if (explicit && wantsExplicit(verdict.text) && (await this.store.safeOffByOwnMessage(sidOf(socket), sess.chat))) socket.emit('safe_off');
    // Safe mode (on by default for women): explicit messages are not delivered. The word check runs
    // first, so ordinary messages cost no extra Redis call.
    if (explicit && (await this.store.isSafe(sess.partner))) {
      metrics.rejected.inc({ reason: 'safe_mode' });
      const strikes = data.safeStrikes?.chat === sess.chat ? data.safeStrikes.n + 1 : 1;
      data.safeStrikes = { chat: sess.chat, n: strikes };
      if (strikes >= SAFE_STRIKES_TO_END) {
        // Keeps doing it: end the chat for her, and never pair these two again.
        const chat = await this.store.getChat(sess.chat);
        if (chat) await this.store.blockPair(chat.devA, chat.devB);
        await this.endChat(sess.partner, 'safe');
      } else {
        this.io.to(sess.partner).emit('notice', { code: 'safe_hidden', message: '🛡️ Safe mode hid an explicit message.' });
      }
      return ack({ ok: false, error: 'safe_mode' });
    }
    const ts = Date.now();
    await this.store.appendTranscript(sess.chat, sidOf(socket), verdict.text, this.cfg.CHAT_IDLE_TIMEOUT_SECONDS * 2, ts);
    this.io.to(sess.partner).emit('message', { text: verdict.text, ts });
    metrics.messages.inc();
    void this.store.stat('messages');
    ack({ ok: true, ts });
  }

  /**
   * The browser received a message (live, or replayed after coming back): the sender's ✓ becomes ✓✓.
   * Only "received", never "read". The message is named by its server timestamp.
   */
  private async onDelivered(socket: Socket, ts: unknown): Promise<void> {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return;
    const data = socket.data as SocketData;
    const now = Date.now();
    data.receiptTimes = data.receiptTimes.filter((t) => now - t < 10_000);
    if (data.receiptTimes.length >= 60) return;
    data.receiptTimes.push(now);
    const sess = await this.store.getSession(data.sid);
    if (sess?.state === 'CONNECTED' && sess.partner) this.io.to(sess.partner).emit('delivered', { ts });
  }

  private async onTyping(socket: Socket, isTyping: boolean): Promise<void> {
    const data = socket.data as SocketData;
    const now = Date.now();
    if (isTyping && now - data.lastTyping < 800) return;
    data.lastTyping = now;
    const sess = await this.store.getSession(sidOf(socket));
    if (sess?.state === 'CONNECTED' && sess.partner) this.io.to(sess.partner).emit('typing', isTyping);
  }

  // --------------------------------------------------------------- reports

  private async onReport(socket: Socket, payload: unknown, ack: Ack): Promise<void> {
    const data = socket.data as SocketData;
    const p = (payload ?? {}) as { reason?: unknown; details?: unknown; target?: unknown };
    const reason: ReportReason = REPORT_REASONS.includes(p.reason as ReportReason) ? (p.reason as ReportReason) : 'other';
    const details = typeof p.details === 'string' ? p.details.slice(0, 500) : '';

    const okDevice = await this.store.hit('report:d', data.dev, this.cfg.REPORTS_PER_HOUR_PER_DEVICE, 3600);
    const okIp = await this.store.hit('report:i', data.ip, this.cfg.REPORTS_PER_HOUR_PER_IP, 3600);
    if (!okDevice || !okIp) {
      metrics.rejected.inc({ reason: 'report_rate' });
      return ack({ ok: false, error: 'rate_limited' });
    }
    const sess = await this.store.getSession(sidOf(socket));
    // 'previous' = the chat that just ended (reporting after the stranger left / after skipping).
    const current = p.target !== 'previous' && sess?.state === 'CONNECTED' && sess.chat ? sess.chat : null;
    const chatId = current ?? (await this.store.lastChat(sidOf(socket)));
    if (!chatId) return ack({ ok: false, error: 'no_chat' });
    const chat = await this.store.getChat(chatId);
    if (!chat || (chat.a !== sidOf(socket) && chat.b !== sidOf(socket))) return ack({ ok: false, error: 'no_chat' });
    if (!(await this.store.claimReport(chatId, sidOf(socket)))) return ack({ ok: false, error: 'already_reported' });

    const iAmA = chat.a === sidOf(socket);

    // End the chat first so the reporter is safe immediately.
    if (sess?.state === 'CONNECTED' && sess.chat === chatId) await this.endChat(sidOf(socket), 'report');

    await this.store.blockPair(data.dev, iAmA ? chat.devB : chat.devA);
    await this.fileReport({
      reporterIp: data.ip,
      reporterDevice: data.dev,
      reporterSid: sidOf(socket),
      reportedIp: iAmA ? chat.ipB : chat.ipA,
      reportedDevice: iAmA ? chat.devB : chat.devA,
      reported: introOf(chat, !iAmA),
      reporterGender: introOf(chat, iAmA).gender,
      chatId,
      reason,
      details,
      source: 'user',
    });
    ack({ ok: true });
  }

  /** A blocked term was sent: treat it as a high-priority report against the sender. */
  private async autoFlag(socket: Socket, chatId: string, raw: string, severe: boolean, term: string, reason?: ReportReason): Promise<void> {
    const data = socket.data as SocketData;
    const chat = await this.store.getChat(chatId);
    if (!chat) return;
    const iAmA = chat.a === sidOf(socket);
    await this.endChat(sidOf(socket), 'filter');
    if (!(await this.store.claimReport(chatId, 'filter'))) return;
    await this.fileReport({
      reporterIp: iAmA ? chat.ipB : chat.ipA,
      reporterDevice: iAmA ? chat.devB : chat.devA,
      reporterSid: iAmA ? chat.b : chat.a,
      reportedIp: data.ip,
      reportedDevice: data.dev,
      reported: introOf(chat, iAmA),
      chatId,
      reason: reason ?? (severe ? 'illegal' : 'spam'),
      details: reason ? `Automatic: ${term}: ${raw.slice(0, 300)}` : `Automatic: matched /${term}/ in message: ${raw.slice(0, 300)}`,
      source: 'filter',
    });
  }

  private async fileReport(r: {
    reporterIp: string;
    reporterDevice: string;
    reporterSid: string;
    reportedIp: string;
    reportedDevice: string;
    reported: Intro;
    reporterGender?: string;
    chatId: string;
    reason: ReportReason;
    details: string;
    source: 'user' | 'filter';
  }): Promise<void> {
    const severe = SEVERE_REASONS.has(r.reason);
    const privateChat = await this.store.isRoomChat(r.chatId);
    const distinct = await this.store.recordReportAgainst(r.reportedDevice, r.reporterDevice);
    let minutes = ESCALATION_MINUTES[Math.min(distinct, ESCALATION_MINUTES.length - 1)] ?? 0;
    if (severe) minutes = Math.max(minutes, 60);

    const transcript: TranscriptLine[] = (await this.store.getTranscript(r.chatId)).map((l) => ({
      by: l.from === r.reporterSid ? 'reporter' : 'reported',
      text: l.text,
      ts: l.ts,
    }));

    // Severe cases also hit the IP (so clearing browser data doesn't help), but only briefly:
    // one IP can be thousands of innocent people on a mobile network.
    // Not for automatic flags: anyone could type a flagged phrase on purpose to get a shared IP blocked.
    const ipMinutes = minutes > 0 && severe && r.source === 'user' ? Math.min(minutes, this.cfg.IP_BAN_MAX_MINUTES) : 0;
    let autoAction = 'pair blocked 24h';
    if (minutes > 0) autoAction = `device cooldown ${minutes}m${ipMinutes ? ` + IP ${ipMinutes}m` : ''}`;

    // The report is stored first so the bans can point at it (moderators see why someone is banned).
    const report = await this.store.createReport(
      {
        reason: r.reason,
        details: r.details,
        source: r.source,
        // Reports from women are reviewed first (safe mode promise), and so are private chats: people
        // could use them to plan harm out of sight, so moderators look at those reports early.
        priority: severe || privateChat || distinct >= 4 || r.source === 'filter' || r.reporterGender === 'f' ? 'high' : 'normal',
        ...(privateChat ? { privateChat } : {}),
        reporterIp: r.reporterIp,
        reportedIp: r.reportedIp,
        reporterDevice: r.reporterDevice,
        reportedDevice: r.reportedDevice,
        ...(r.reported.note ? { reportedNote: r.reported.note } : {}),
        ...(r.reported.gender ? { reportedGender: r.reported.gender } : {}),
        ...(r.reported.country ? { reportedCountry: r.reported.country } : {}),
        chatId: r.chatId,
        distinctReporters24h: distinct,
        autoAction,
        transcript,
      },
      this.cfg.REPORT_RETENTION_DAYS,
    );
    if (minutes > 0) {
      const reason = `Reported (${r.reason})`;
      await this.applyBan({ kind: 'device', id: r.reportedDevice }, minutes, reason, 'auto', report.id);
      if (ipMinutes) await this.applyBan({ kind: 'ip', id: r.reportedIp }, ipMinutes, reason, 'auto', report.id);
    }
    metrics.reports.inc({ reason: r.reason });
    void this.store.stat('reports');
    this.log.info({ reason: r.reason, distinct, autoAction, source: r.source }, 'report filed');
  }

  // ------------------------------------------------------------------ bans

  /** Ban a device or IP and kick every socket it has open, on every instance. */
  async applyBan(target: BanTarget, minutes: number | null, reason: string, source: Ban['source'], reportId?: string): Promise<Ban> {
    const ban = await this.store.ban(target, minutes, reason, source, reportId);
    metrics.bans.inc({ source });
    void this.store.stat('bans');
    const room = target.kind === 'device' ? `dev:${target.id}` : `ip:${target.id}`;
    const sockets = await this.io.in(room).fetchSockets();
    for (const s of sockets) {
      await this.store.leaveRoom(sidOf(s), true); // a private chat link they were waiting on stops working
      await this.endChat(sidOf(s), 'banned');
      this.notifyBanned(sidOf(s), ban);
    }
    return ban;
  }

  private notifyBanned(sid: string, ban: Ban): void {
    this.io.to(sid).emit('banned', { until: ban.until, reason: ban.reason });
  }

  // ---------------------------------------------------------- maintenance

  private lastOnlineTotal = 0;

  private heartbeatPending?: NodeJS.Timeout;
  /** Coalesce connect/disconnect bursts into at most one counter refresh per second. */
  private heartbeatSoon(): void {
    if (this.draining) return;
    this.heartbeatPending ??= setTimeout(() => {
      this.heartbeatPending = undefined;
      void this.heartbeat();
    }, 1000);
  }

  private async heartbeat(): Promise<void> {
    try {
      this.lastOnlineTotal = await this.store.heartbeat(this.nodeId, this.online, 20_000);
      this.io.local.emit('online', this.lastOnlineTotal);
    } catch (err) {
      this.log.warn({ err }, 'heartbeat failed');
    }
  }

  /** Close idle chats and stale searches for sockets on this instance. */
  private async sweep(): Promise<void> {
    const now = Date.now();
    const chatIdle = this.cfg.CHAT_IDLE_TIMEOUT_SECONDS * 1000;
    const searchIdle = this.cfg.SEARCH_TIMEOUT_SECONDS * 1000;
    for (const socket of this.io.sockets.sockets.values()) {
      const data = socket.data as SocketData;
      const idleFor = now - data.lastActive;
      if (idleFor < Math.min(chatIdle, searchIdle)) continue;
      const sess = await this.store.getSession(sidOf(socket));
      if (sess?.state === 'CONNECTED' && idleFor >= chatIdle) {
        // Someone who is only reading is not idle: count the partner's messages too.
        const chat = sess.chat ? await this.store.getChat(sess.chat) : null;
        if (chat && now - chat.last < chatIdle) continue;
        await this.endChat(sidOf(socket), 'idle');
      } else if (sess?.state === 'SEARCHING' && idleFor >= searchIdle) {
        await this.endChat(sidOf(socket), 'idle');
        socket.emit('notice', { code: 'search_timeout', message: 'Search stopped after a while with no match. Press New chat to try again.' });
      }
    }
  }

  get onlineTotal(): number {
    return this.lastOnlineTotal;
  }

  get localConnections(): number {
    return this.online;
  }

  /** Graceful shutdown: end local chats cleanly so partners are told, then disconnect. */
  async drain(): Promise<void> {
    this.draining = true;
    clearInterval(this.sweepTimer);
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.heartbeatPending);
    const sockets = [...this.io.sockets.sockets.values()];
    await Promise.allSettled(sockets.map((s) => this.endChat(sidOf(s), 'restart')));
    // Seats waiting for their tab to come back would never be closed once this instance is gone.
    await Promise.allSettled([...this.away].map(([sid, { conn, timer }]) => {
      clearTimeout(timer);
      return this.expireAway(sid, conn);
    }));
    this.io.local.emit('notice', { code: 'restart', message: 'Server update in progress. Reconnecting…' });
    await this.store.removeNode(this.nodeId);
  }
}
