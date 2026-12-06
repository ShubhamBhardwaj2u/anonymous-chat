import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { Server, Socket } from 'socket.io';
import type { Config } from '../config.js';
import { ContentFilter, normaliseTags } from '../core/filter.js';
import { clientIp, hashIp } from '../core/ip.js';
import { metrics } from '../core/metrics.js';
import { verifyPass } from '../core/pass.js';
import {
  REPORT_REASONS,
  SEVERE_REASONS,
  type Ban,
  type ReportReason,
  type Store,
  type TranscriptLine,
} from '../core/store.js';

type EndReason = 'skip' | 'disconnect' | 'idle' | 'report' | 'banned' | 'filter' | 'restart';

interface SocketData {
  ip: string;
  tags: string[];
  recent: string[];
  msgTimes: number[];
  lastTyping: number;
  lastActive: number;
  searchStartedAt: number;
  chatStartedAt: number;
  fallbackTimer?: NodeJS.Timeout;
}

type Ack = (res: { ok: boolean; error?: string; ts?: number }) => void;
const noAck: Ack = () => {};

/**
 * Escalating cooldown, in minutes, by how many *different* people reported
 * the same user in the last 24h. One report alone never bans (a single angry
 * user cannot get someone banned), but the pair is never matched again.
 */
const ESCALATION_MINUTES = [0, 0, 15, 60, 360, 1440];

export class ChatService {
  readonly nodeId = randomUUID();
  private sweepTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private online = 0;
  private draining = false;

  constructor(
    private readonly io: Server,
    private readonly store: Store,
    private readonly cfg: Config,
    private readonly log: Logger,
    private readonly filter: ContentFilter,
  ) {}

  start(): void {
    this.io.use((socket, next) => void this.authenticate(socket, next));
    this.io.on('connection', (socket) => void this.onConnection(socket));
    this.sweepTimer = setInterval(() => void this.sweep().catch((e) => this.log.error(e, 'sweep failed')), 15_000);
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
      if (!verifyPass(socket.handshake.auth?.pass, this.cfg.IP_HASH_SECRET, ip)) return fail('no_pass');
      const ban = await this.store.getBan(ip);
      if (ban) return fail('banned', { until: ban.until, reason: ban.reason });
      const n = await this.store.incrConnections(ip);
      if (n > this.cfg.MAX_CONNECTIONS_PER_IP) {
        await this.store.decrConnections(ip);
        return fail('too_many_connections');
      }
      (socket.data as SocketData) = {
        ip,
        tags: [],
        recent: [],
        msgTimes: [],
        lastTyping: 0,
        lastActive: Date.now(),
        searchStartedAt: 0,
        chatStartedAt: 0,
      };
      next();
    } catch (err) {
      this.log.error({ err }, 'handshake error');
      fail('server_error');
    }
  }

  // ------------------------------------------------------------ connection

  private async onConnection(socket: Socket): Promise<void> {
    const data = socket.data as SocketData;
    metrics.connections.inc();
    this.online++;
    await socket.join(`ip:${data.ip}`);
    await this.store.createSession(socket.id, data.ip);
    void this.store.visitor(data.ip);
    this.heartbeatSoon();

    // Every handler is wrapped: a malformed payload must never crash the server.
    const on = (event: string, fn: (...args: any[]) => Promise<void>) => {
      socket.on(event, (...args: unknown[]) => {
        data.lastActive = Date.now();
        fn(...args).catch((err: unknown) => {
          this.log.error({ err, event }, 'handler error');
          const ack = args.find((a) => typeof a === 'function') as Ack | undefined;
          ack?.({ ok: false, error: 'server_error' });
        });
      });
    };

    on('search', (payload: unknown) => this.onSearch(socket, payload));
    on('cancel', () => this.onCancel(socket));
    on('leave', () => this.endChat(socket.id, 'skip'));
    on('message', (text: unknown, ack: unknown) => this.onMessage(socket, text, typeof ack === 'function' ? (ack as Ack) : noAck));
    on('typing', (isTyping: unknown) => this.onTyping(socket, isTyping === true));
    on('report', (payload: unknown, ack: unknown) =>
      this.onReport(socket, payload, typeof ack === 'function' ? (ack as Ack) : noAck),
    );

    socket.on('disconnect', () => {
      metrics.connections.dec();
      this.online--;
      this.heartbeatSoon();
      clearTimeout(data.fallbackTimer);
      void (async () => {
        await this.endChat(socket.id, 'disconnect');
        await this.store.deleteSession(socket.id);
        await this.store.decrConnections(data.ip);
      })().catch((err) => this.log.error({ err }, 'disconnect cleanup failed'));
    });
  }

  // ---------------------------------------------------------------- search

  private async onSearch(socket: Socket, payload: unknown): Promise<void> {
    const data = socket.data as SocketData;
    const ban = await this.store.getBan(data.ip);
    if (ban) return this.notifyBanned(socket.id, ban);
    if (!(await this.store.hit('search', data.ip, this.cfg.SEARCHES_PER_MINUTE_PER_IP, 60))) {
      metrics.rejected.inc({ reason: 'search_rate' });
      socket.emit('notice', { code: 'slow_down', message: 'You are skipping too fast. Take a breath and try again in a moment.' });
      return;
    }
    const tags = normaliseTags((payload as { interests?: unknown } | undefined)?.interests);
    data.tags = tags;
    data.searchStartedAt = Date.now();
    clearTimeout(data.fallbackTimer);

    const res = await this.store.search(socket.id, {
      mode: 'start',
      tags,
      allowRandom: tags.length === 0 || this.cfg.INTEREST_FALLBACK_SECONDS === 0,
      allowSameIp: this.cfg.ALLOW_SAME_IP_MATCH,
    });
    if (res.kind === 'invalid') return; // already searching / chatting: ignore double clicks
    void this.store.stat('searches');
    socket.emit('searching', { interests: tags });

    if (res.kind === 'matched') return this.onMatched(socket.id, res.partner, res.common);

    if (tags.length && this.cfg.INTEREST_FALLBACK_SECONDS > 0) {
      data.fallbackTimer = setTimeout(() => {
        void (async () => {
          const retry = await this.store.search(socket.id, {
            mode: 'retry',
            tags,
            allowRandom: true,
            allowSameIp: this.cfg.ALLOW_SAME_IP_MATCH,
          });
          if (retry.kind === 'matched') await this.onMatched(socket.id, retry.partner, retry.common);
          else if (retry.kind === 'queued') socket.emit('notice', { code: 'fallback', message: 'No one with your interests right now. Looking for anyone…' });
        })().catch((err) => this.log.error({ err }, 'fallback search failed'));
      }, this.cfg.INTEREST_FALLBACK_SECONDS * 1000);
    }
  }

  private async onMatched(sid: string, partner: string, common: string[]): Promise<void> {
    const local = this.io.sockets.sockets.get(sid);
    if (local) {
      const d = local.data as SocketData;
      clearTimeout(d.fallbackTimer);
      metrics.matchWait.observe((Date.now() - d.searchStartedAt) / 1000);
    }
    metrics.matches.inc({ kind: common.length ? 'interest' : 'random' });
    void this.store.stat('matches');
    // The partner may be connected to a different instance: the Redis adapter routes it.
    const payload = { interests: common, at: Date.now() };
    this.io.to(sid).emit('matched', payload);
    this.io.to(partner).emit('matched', payload);
    this.log.debug({ sid, partner, interest: common.length > 0 }, 'matched');
  }

  private async onCancel(socket: Socket): Promise<void> {
    const data = socket.data as SocketData;
    clearTimeout(data.fallbackTimer);
    const res = await this.store.leave(socket.id, this.cfg.TRANSCRIPT_TTL_SECONDS);
    if (res.kind === 'ended') return this.announceEnd(socket.id, res, 'skip');
    socket.emit('idle');
  }

  /** End whatever `sid` is doing and tell both sides why. */
  async endChat(sid: string, reason: EndReason): Promise<void> {
    const local = this.io.sockets.sockets.get(sid);
    if (local) clearTimeout((local.data as SocketData).fallbackTimer);
    const res = await this.store.leave(sid, this.cfg.TRANSCRIPT_TTL_SECONDS);
    if (res.kind === 'ended') this.announceEnd(sid, res, reason);
    else if (res.kind === 'idle' && res.wasSearching && reason !== 'disconnect') this.io.to(sid).emit('idle');
  }

  private announceEnd(sid: string, res: { partner: string; since: number }, reason: EndReason): void {
    metrics.chatDuration.observe((Date.now() - res.since) / 1000);
    this.io.to(sid).emit('ended', { by: 'you', reason });
    // Never tell the reported person they were reported: it invites retaliation.
    const partnerReason = reason === 'report' || reason === 'filter' || reason === 'banned' ? 'skip' : reason;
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
    const sess = await this.store.getSession(socket.id);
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
    data.recent = [...data.recent.slice(-4), verdict.text.toLowerCase()];
    const ts = Date.now();
    await this.store.appendTranscript(sess.chat, socket.id, verdict.text, this.cfg.CHAT_IDLE_TIMEOUT_SECONDS * 2);
    this.io.to(sess.partner).emit('message', { text: verdict.text, ts });
    metrics.messages.inc();
    void this.store.stat('messages');
    void this.store.touchSession(socket.id);
    ack({ ok: true, ts });
  }

  private async onTyping(socket: Socket, isTyping: boolean): Promise<void> {
    const data = socket.data as SocketData;
    const now = Date.now();
    if (isTyping && now - data.lastTyping < 800) return;
    data.lastTyping = now;
    const sess = await this.store.getSession(socket.id);
    if (sess?.state === 'CONNECTED' && sess.partner) this.io.to(sess.partner).emit('typing', isTyping);
  }

  // --------------------------------------------------------------- reports

  private async onReport(socket: Socket, payload: unknown, ack: Ack): Promise<void> {
    const data = socket.data as SocketData;
    const p = (payload ?? {}) as { reason?: unknown; details?: unknown; target?: unknown };
    const reason: ReportReason = REPORT_REASONS.includes(p.reason as ReportReason) ? (p.reason as ReportReason) : 'other';
    const details = typeof p.details === 'string' ? p.details.slice(0, 500) : '';

    if (!(await this.store.hit('report', data.ip, this.cfg.REPORTS_PER_HOUR_PER_IP, 3600))) {
      metrics.rejected.inc({ reason: 'report_rate' });
      return ack({ ok: false, error: 'rate_limited' });
    }
    const sess = await this.store.getSession(socket.id);
    // 'previous' = the chat that just ended (reporting after the stranger left / after skipping).
    const current = p.target !== 'previous' && sess?.state === 'CONNECTED' && sess.chat ? sess.chat : null;
    const chatId = current ?? (await this.store.lastChat(socket.id));
    if (!chatId) return ack({ ok: false, error: 'no_chat' });
    const chat = await this.store.getChat(chatId);
    if (!chat || (chat.a !== socket.id && chat.b !== socket.id)) return ack({ ok: false, error: 'no_chat' });
    if (!(await this.store.claimReport(chatId, socket.id))) return ack({ ok: false, error: 'already_reported' });

    const reportedSid = chat.a === socket.id ? chat.b : chat.a;
    const reportedIp = chat.a === socket.id ? chat.ipB : chat.ipA;

    // End the chat first so the reporter is safe immediately.
    if (sess?.state === 'CONNECTED' && sess.chat === chatId) await this.endChat(socket.id, 'report');

    await this.store.blockPair(data.ip, reportedIp);
    await this.fileReport({
      reporterIp: data.ip,
      reporterSid: socket.id,
      reportedIp,
      reportedSid,
      chatId,
      reason,
      details,
      source: 'user',
    });
    ack({ ok: true });
  }

  /** A blocked term was sent: treat it as a high-priority report against the sender. */
  private async autoFlag(socket: Socket, chatId: string, raw: string, severe: boolean, term: string): Promise<void> {
    const data = socket.data as SocketData;
    const chat = await this.store.getChat(chatId);
    if (!chat) return;
    const otherSid = chat.a === socket.id ? chat.b : chat.a;
    const otherIp = chat.a === socket.id ? chat.ipB : chat.ipA;
    await this.endChat(socket.id, 'filter');
    if (!(await this.store.claimReport(chatId, 'filter'))) return;
    await this.fileReport({
      reporterIp: otherIp,
      reporterSid: otherSid,
      reportedIp: data.ip,
      reportedSid: socket.id,
      chatId,
      reason: severe ? 'illegal' : 'spam',
      details: `Automatic: matched /${term}/ in message: ${raw.slice(0, 300)}`,
      source: 'filter',
    });
  }

  private async fileReport(r: {
    reporterIp: string;
    reporterSid: string;
    reportedIp: string;
    reportedSid: string;
    chatId: string;
    reason: ReportReason;
    details: string;
    source: 'user' | 'filter';
  }): Promise<void> {
    const severe = SEVERE_REASONS.has(r.reason);
    // Filter hits are certain (not one user's opinion), so they count as a confirmed report.
    const distinct = await this.store.recordReportAgainst(r.reportedIp, r.reporterIp);
    let minutes = ESCALATION_MINUTES[Math.min(distinct, ESCALATION_MINUTES.length - 1)] ?? 0;
    if (severe) minutes = Math.max(minutes, 60);

    const transcript: TranscriptLine[] = (await this.store.getTranscript(r.chatId)).map((l) => ({
      by: l.from === r.reporterSid ? 'reporter' : 'reported',
      text: l.text,
      ts: l.ts,
    }));

    let autoAction = 'pair blocked 24h';
    if (minutes > 0) {
      await this.applyBan(r.reportedIp, minutes, `Reported (${r.reason})`, 'auto');
      autoAction = `cooldown ${minutes}m`;
    }
    await this.store.createReport(
      {
        reason: r.reason,
        details: r.details,
        source: r.source,
        priority: severe || distinct >= 4 || r.source === 'filter' ? 'high' : 'normal',
        reporterIp: r.reporterIp,
        reportedIp: r.reportedIp,
        chatId: r.chatId,
        distinctReporters24h: distinct,
        autoAction,
        transcript,
      },
      this.cfg.REPORT_RETENTION_DAYS,
    );
    metrics.reports.inc({ reason: r.reason });
    void this.store.stat('reports');
    this.log.info({ reason: r.reason, distinct, autoAction, source: r.source }, 'report filed');
  }

  // ------------------------------------------------------------------ bans

  /** Ban an IP hash and kick every socket it has open, on every instance. */
  async applyBan(ip: string, minutes: number | null, reason: string, source: Ban['source']): Promise<Ban> {
    const ban = await this.store.ban(ip, minutes, reason, source);
    metrics.bans.inc({ source });
    void this.store.stat('bans');
    const sockets = await this.io.in(`ip:${ip}`).fetchSockets();
    for (const s of sockets) {
      await this.endChat(s.id, 'banned');
      this.notifyBanned(s.id, ban);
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
    for (const socket of this.io.sockets.sockets.values()) {
      const data = socket.data as SocketData;
      const idleFor = (now - data.lastActive) / 1000;
      if (idleFor < Math.min(this.cfg.CHAT_IDLE_TIMEOUT_SECONDS, this.cfg.SEARCH_TIMEOUT_SECONDS)) continue;
      const sess = await this.store.getSession(socket.id);
      if (sess?.state === 'CONNECTED' && idleFor >= this.cfg.CHAT_IDLE_TIMEOUT_SECONDS) {
        await this.endChat(socket.id, 'idle');
      } else if (sess?.state === 'SEARCHING' && idleFor >= this.cfg.SEARCH_TIMEOUT_SECONDS) {
        await this.endChat(socket.id, 'idle');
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
    await Promise.allSettled(sockets.map((s) => this.endChat(s.id, 'restart')));
    this.io.local.emit('notice', { code: 'restart', message: 'Server update in progress. Reconnecting…' });
    await this.store.removeNode(this.nodeId);
  }
}
