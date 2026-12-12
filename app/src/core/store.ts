import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { LEAVE, ROOM_JOIN, ROOM_LEAVE, SEARCH } from './lua.js';
import type { Gender, Profile } from './profile.js';

export interface Account {
  id: string;
  created: number;
  plusUntil: number;
}

/** Plus = paid (or free during the beta, while PLUS_FREE_WITH_ACCOUNT is on). */
export function hasPlus(a: Account | null, cfg: { PLUS_FREE_WITH_ACCOUNT: boolean }): boolean {
  return Boolean(a && (cfg.PLUS_FREE_WITH_ACCOUNT || a.plusUntil > Date.now()));
}

/** What a user shows strangers at match time. */
export interface Intro extends Pick<Profile, 'gender' | 'country'> {
  note: string;
}

export type SessionState = 'IDLE' | 'SEARCHING' | 'CONNECTED';

export interface Session {
  state: SessionState;
  ip: string;
  dev: string;
  tags: string;
  partner?: string;
  chat?: string;
  since?: number;
  /** The connection currently holding this seat (socket id). */
  conn: string;
  /** When its connection dropped, while it may still come back (0 = here). */
  away: number;
}

export type SearchResult =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'queued' }
  | { kind: 'matched'; partner: string; chatId: string; common: string[] };

export type RoomJoinResult =
  | { kind: 'missing' | 'invalid' | 'gone' | 'blocked' | 'waiting' }
  | { kind: 'full'; chatId: string }
  | { kind: 'bad_pin'; triesLeft: number }
  | { kind: 'locked'; waiting: string }
  | { kind: 'matched'; partner: string; chatId: string };

/** An unused private room link stops working after this. */
export const ROOM_TTL = 24 * 3600;

export type LeaveResult =
  | { kind: 'none' }
  | { kind: 'idle'; wasSearching: boolean; searchStart: number }
  | { kind: 'ended'; partner: string; chatId: string; since: number };

/** 'device' = one browser. 'ip' = a hashed IP, which may be shared by many people. */
export type BanKind = 'device' | 'ip';
export interface BanTarget {
  kind: BanKind;
  id: string;
}

export interface Ban {
  reason: string;
  source: 'auto' | 'admin' | 'filter';
  createdAt: number;
  until: number | null;
  /** The report that caused this ban, so moderators can see why (absent for manual bans). */
  reportId?: string;
}

export const REPORT_REASONS = ['spam', 'harassment', 'sexual', 'hate', 'underage', 'illegal', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
export const SEVERE_REASONS: ReadonlySet<ReportReason> = new Set(['underage', 'illegal']);

export interface TranscriptLine {
  by: 'reporter' | 'reported';
  text: string;
  ts: number;
}

export interface Report {
  id: string;
  createdAt: number;
  reason: ReportReason;
  details: string;
  source: 'user' | 'filter';
  priority: 'normal' | 'high';
  status: 'open' | 'dismissed' | 'actioned';
  reporterIp: string;
  reportedIp: string;
  reporterDevice: string;
  reportedDevice: string;
  chatId: string;
  distinctReporters24h: number;
  autoAction: string;
  transcript: TranscriptLine[];
  resolvedAt?: number;
  resolution?: string;
  /** The note the reported user showed strangers in that chat (their "about me" line). */
  reportedNote?: string;
  reportedGender?: Gender;
  reportedCountry?: string;
  /** The chat was a private one (a room link), not a random match. */
  privateChat?: boolean;
  /** Appeals filed by the reported user against the ban this report caused. */
  appealIds?: string[];
}

export type ReportHistoryEntry = Pick<Report, 'id' | 'createdAt' | 'reason' | 'status' | 'resolution'>;

/**
 * A banned user's request to lift their ban. It is linked automatically to the ban
 * that is in force for the sender's device/IP, and through it to the report that caused it,
 * so a moderator sees the evidence next to the appeal.
 */
export interface Appeal {
  id: string;
  createdAt: number;
  text: string;
  dev: string | null;
  ip: string;
  ban: Ban & BanTarget;
  reportId: string | null;
  status: 'open' | 'accepted' | 'rejected';
  resolvedAt?: number;
  resolution?: string;
}

const SESSION_TTL = 6 * 3600;
const TRANSCRIPT_MAX = 60;
const DAY = 86400;

export class Store {
  constructor(
    readonly redis: Redis,
    readonly prefix: string,
  ) {}

  private k(...parts: string[]): string {
    return this.prefix + parts.join(':');
  }

  // ---------------------------------------------------------------- sessions

  async createSession(sid: string, ip: string, dev: string, conn = sid): Promise<void> {
    const key = this.k('sess', sid);
    await this.redis.multi().hset(key, { state: 'IDLE', ip, dev, tags: '', conn }).hdel(key, 'away').expire(key, SESSION_TTL).exec();
  }

  /** A new connection of the same tab takes the seat back (clears "away"). */
  async takeSeat(sid: string, conn: string): Promise<void> {
    const key = this.k('sess', sid);
    await this.redis.multi().hset(key, 'conn', conn).hdel(key, 'away').expire(key, SESSION_TTL).exec();
  }

  async markAway(sid: string): Promise<void> {
    await this.redis.hset(this.k('sess', sid), 'away', Date.now());
  }

  async touchSession(sid: string): Promise<void> {
    await this.redis.expire(this.k('sess', sid), SESSION_TTL);
  }

  async getSession(sid: string): Promise<Session | null> {
    const h = await this.redis.hgetall(this.k('sess', sid));
    if (!h.state) return null;
    return {
      state: h.state as SessionState,
      ip: h.ip ?? '',
      dev: h.dev ?? '',
      tags: h.tags ?? '',
      partner: h.partner || undefined,
      chat: h.chat || undefined,
      since: h.since ? Number(h.since) : undefined,
      conn: h.conn || sid,
      away: Number(h.away || 0),
    };
  }

  /** The note this socket shows to the next stranger ('' = none). */
  async setNote(sid: string, note: string): Promise<void> {
    const key = this.k('sess', sid);
    if (note) await this.redis.hset(key, 'note', note);
    else await this.redis.hdel(key, 'note');
  }

  async getNote(sid: string): Promise<string> {
    return (await this.redis.hget(this.k('sess', sid), 'note')) ?? '';
  }

  /** Gender/country shown to the next stranger ('' = not said). */
  async setProfile(sid: string, p: Profile): Promise<void> {
    await this.redis.hset(this.k('sess', sid), 'gender', p.gender, 'country', p.country, 'want', p.want, 'only', p.only ? '1' : '', 'safe', p.safe ? '1' : '');
  }

  /** Safe mode on/off, without touching the rest of the profile (private chats, or a mid-chat change). */
  /** @param keepFor a chat in which she chose safe mode herself: her own messages no longer turn it off there */
  async setSafe(sid: string, on: boolean, keepFor = ''): Promise<void> {
    const key = this.k('sess', sid);
    if (!(await this.redis.exists(key))) return;
    await this.redis.hset(key, 'safe', on ? '1' : '', ...(keepFor ? ['safekeep', keepFor] : []));
  }

  /**
   * She sent an explicit message herself: she wants that conversation, so safe mode goes off for
   * this chat (unless she turned it back on in this chat). Returns true when it was switched off.
   */
  async safeOffByOwnMessage(sid: string, chatId: string): Promise<boolean> {
    const key = this.k('sess', sid);
    const [safe, keep] = await this.redis.hmget(key, 'safe', 'safekeep');
    if (safe !== '1' || keep === chatId) return false;
    await this.redis.hset(key, 'safe', '');
    return true;
  }

  async isSafe(sid: string): Promise<boolean> {
    return (await this.redis.hget(this.k('sess', sid), 'safe')) === '1';
  }

  /** What this socket shows to strangers: note, gender and country. */
  async getIntro(sid: string): Promise<Intro> {
    const [note, gender, country] = await this.redis.hmget(this.k('sess', sid), 'note', 'gender', 'country');
    return { note: note ?? '', gender: (gender ?? '') as Gender, country: country ?? '' };
  }

  /** Keeps both intros with the chat, so a report shows what the reported user said about themselves. */
  async setChatIntros(chatId: string, a: Intro, b: Intro): Promise<void> {
    await this.redis.hset(this.k('chat', chatId),
      'noteA', a.note, 'noteB', b.note, 'genderA', a.gender, 'genderB', b.gender, 'countryA', a.country, 'countryB', b.country);
  }

  async deleteSession(sid: string): Promise<void> {
    await this.redis.del(this.k('sess', sid));
  }

  async search(
    sid: string,
    opts: { mode: 'start' | 'retry'; allowRandom: boolean; allowSameDevice: boolean; tags: string[]; strictMs?: number; fairCap?: number },
  ): Promise<SearchResult> {
    const chatId = randomUUID();
    const res = (await this.redis.eval(
      SEARCH,
      0,
      this.prefix,
      sid,
      Date.now(),
      opts.mode,
      opts.allowRandom ? '1' : '0',
      opts.allowSameDevice ? '1' : '0',
      chatId,
      opts.tags.join(','),
      opts.strictMs ?? 0,
      opts.fairCap ?? 0,
    )) as string[];
    if (res[0] === 'matched') {
      return { kind: 'matched', partner: res[1]!, chatId, common: res[2] ? res[2].split(',') : [] };
    }
    if (res[0] === 'queued') return { kind: 'queued' };
    return res[0] === 'missing' ? { kind: 'missing' } : { kind: 'invalid' };
  }

  async leave(sid: string, transcriptTtl: number): Promise<LeaveResult> {
    const res = (await this.redis.eval(LEAVE, 0, this.prefix, sid, Date.now(), transcriptTtl)) as string[];
    if (res[0] === 'ended') {
      return { kind: 'ended', partner: res[1]!, chatId: res[2]!, since: Number(res[3]) };
    }
    if (res[0] === 'idle') {
      return { kind: 'idle', wasSearching: res[1] === '1', searchStart: Number(res[2]) };
    }
    return { kind: 'none' };
  }

  // ----------------------------------------------------------- private rooms

  /** A new private room (two seats, one chat). The id is the secret in the link: 128 random bits. */
  /** @param pin a keyed hash of the room's PIN (see pinHash) */
  async createRoom(dev: string, id: string, pin: string): Promise<void> {
    const key = this.k('room', id);
    await this.redis.multi().hset(key, { devA: dev, waiting: '', created: Date.now(), pin }).expire(key, ROOM_TTL).exec();
  }

  /** @param pin a keyed hash of the PIN the joiner typed */
  async joinRoom(sid: string, roomId: string, allowSameDevice: boolean, pin: string, pinTries: number): Promise<RoomJoinResult> {
    const chatId = randomUUID();
    const res = (await this.redis.eval(ROOM_JOIN, 0, this.prefix, sid, Date.now(), roomId, chatId, allowSameDevice ? '1' : '0', pin, pinTries)) as string[];
    if (res[0] === 'matched') return { kind: 'matched', partner: res[1]!, chatId };
    if (res[0] === 'full') return { kind: 'full', chatId: res[1] ?? '' };
    if (res[0] === 'bad_pin') return { kind: 'bad_pin', triesLeft: Number(res[1]) };
    if (res[0] === 'locked') return { kind: 'locked', waiting: res[1] ?? '' };
    return { kind: res[0] as 'missing' | 'invalid' | 'gone' | 'blocked' | 'waiting' };
  }

  /** Stop waiting in a room; `close` deletes the room for both people. Returns the room id, if any. */
  /** Leaves (or with `close`, deletes) the private room `sid` waits in; says which room and who created it. */
  async leaveRoom(sid: string, close = false): Promise<{ id: string; creator: string } | null> {
    const res = (await this.redis.eval(ROOM_LEAVE, 0, this.prefix, sid, close ? '1' : '0')) as string[];
    return res[0] === 'left' ? { id: res[1]!, creator: res[2] ?? '' } : null;
  }

  async roomExists(roomId: string): Promise<boolean> {
    return (await this.redis.exists(this.k('room', roomId))) === 1;
  }

  async isRoomChat(chatId: string): Promise<boolean> {
    return Boolean(await this.redis.hget(this.k('chat', chatId), 'room'));
  }

  // -------------------------------------------------------------- transcripts

  async appendTranscript(chatId: string, from: string, text: string, ttlSeconds: number, ts = Date.now()): Promise<void> {
    const key = this.k('tx', chatId);
    await this.redis
      .multi()
      // chat-level activity, so someone who is only reading is not treated as idle
      .hset(this.k('chat', chatId), 'last', ts)
      .rpush(key, JSON.stringify({ from, text, ts }))
      .ltrim(key, -TRANSCRIPT_MAX, -1)
      .expire(key, ttlSeconds)
      .exec();
  }

  async getChat(chatId: string): Promise<{
    a: string;
    b: string;
    ipA: string;
    ipB: string;
    devA: string;
    devB: string;
    noteA: string;
    noteB: string;
    genderA: Gender;
    genderB: Gender;
    countryA: string;
    countryB: string;
    last: number;
    /** The chat came from a private room link. */
    room: boolean;
  } | null> {
    const h = await this.redis.hgetall(this.k('chat', chatId));
    if (!h.a || !h.b) return null;
    return {
      a: h.a,
      b: h.b,
      ipA: h.ipA ?? '',
      ipB: h.ipB ?? '',
      devA: h.devA ?? '',
      devB: h.devB ?? '',
      noteA: h.noteA ?? '',
      noteB: h.noteB ?? '',
      genderA: (h.genderA ?? '') as Gender,
      genderB: (h.genderB ?? '') as Gender,
      countryA: h.countryA ?? '',
      countryB: h.countryB ?? '',
      last: Number(h.last ?? h.start ?? 0),
      room: Boolean(h.room),
    };
  }

  async getTranscript(chatId: string): Promise<{ from: string; text: string; ts: number }[]> {
    const raw = await this.redis.lrange(this.k('tx', chatId), 0, -1);
    return raw.map((r) => JSON.parse(r) as { from: string; text: string; ts: number });
  }

  async lastChat(sid: string): Promise<string | null> {
    return this.redis.get(this.k('lastchat', sid));
  }

  // -------------------------------------------------------------- rate limits

  /** Fixed-window counter. Returns true if the action is allowed. */
  async hit(bucket: string, key: string, limit: number, windowSeconds: number): Promise<boolean> {
    const window = Math.floor(Date.now() / 1000 / windowSeconds);
    const rk = this.k('rl', bucket, key, String(window));
    const res = await this.redis.multi().incr(rk).expire(rk, windowSeconds + 1).exec();
    const count = Number(res?.[0]?.[1] ?? 0);
    return count <= limit;
  }

  /** Gives back one use counted by `hit` in the current window (never below zero). */
  async unhit(bucket: string, key: string, windowSeconds: number): Promise<void> {
    const window = Math.floor(Date.now() / 1000 / windowSeconds);
    const rk = this.k('rl', bucket, key, String(window));
    if (Number((await this.redis.get(rk)) ?? 0) > 0) await this.redis.decr(rk);
  }

  /** Has this bucket already reached `limit` in the current window? (Reads without counting.) */
  async isLimited(bucket: string, key: string, limit: number, windowSeconds: number): Promise<boolean> {
    const window = Math.floor(Date.now() / 1000 / windowSeconds);
    const n = Number((await this.redis.get(this.k('rl', bucket, key, String(window)))) ?? 0);
    return n >= limit;
  }

  async incrConnections(scope: 'd' | 'i', id: string): Promise<number> {
    const key = this.k('conn', scope, id);
    const res = await this.redis.multi().incr(key).expire(key, 3600).exec();
    return Number(res?.[0]?.[1] ?? 0);
  }

  async decrConnections(scope: 'd' | 'i', id: string): Promise<void> {
    const key = this.k('conn', scope, id);
    const n = await this.redis.decr(key);
    if (n <= 0) await this.redis.del(key);
  }

  // --------------------------------------------------------------------- bans

  private banKey(t: BanTarget): string {
    return this.k('ban', t.kind === 'device' ? 'd' : 'i', t.id);
  }

  async getBan(t: BanTarget): Promise<Ban | null> {
    const raw = await this.redis.get(this.banKey(t));
    return raw ? (JSON.parse(raw) as Ban) : null;
  }

  /** The ban that applies to a connection: its device first, then its IP. */
  async activeBan(dev: string | null, ip: string): Promise<Ban | null> {
    return (await this.activeBanTarget(dev, ip))?.ban ?? null;
  }

  /** Like activeBan, but also says whether it is the device or the IP that is banned. */
  async activeBanTarget(dev: string | null, ip: string): Promise<{ target: BanTarget; ban: Ban } | null> {
    const targets: BanTarget[] = [...(dev ? [{ kind: 'device' as const, id: dev }] : []), { kind: 'ip', id: ip }];
    for (const target of targets) {
      const ban = await this.getBan(target);
      if (ban) return { target, ban };
    }
    return null;
  }

  /** Apply a ban. Never shortens an existing longer ban. `minutes = null` means permanent. */
  async ban(t: BanTarget, minutes: number | null, reason: string, source: Ban['source'], reportId?: string): Promise<Ban> {
    const existing = await this.getBan(t);
    const until = minutes === null ? null : Date.now() + minutes * 60_000;
    if (existing && (existing.until === null || (until !== null && existing.until >= until))) {
      return existing;
    }
    const ban: Ban = { reason, source, createdAt: Date.now(), until, ...(reportId ? { reportId } : {}) };
    const key = this.banKey(t);
    if (until === null) await this.redis.set(key, JSON.stringify(ban));
    else await this.redis.set(key, JSON.stringify(ban), 'PX', until - Date.now());
    return ban;
  }

  async unban(t: BanTarget): Promise<boolean> {
    return (await this.redis.del(this.banKey(t))) > 0;
  }

  async listBans(limit = 500): Promise<(Ban & BanTarget)[]> {
    const out: (Ban & BanTarget)[] = [];
    let cursor = '0';
    const base = this.k('ban', '');
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', `${base}*`, 'COUNT', 200);
      cursor = next;
      if (keys.length) {
        const vals = await this.redis.mget(...keys);
        keys.forEach((key, i) => {
          const v = vals[i];
          const [scope, id] = key.slice(base.length).split(':');
          if (v && id) out.push({ kind: scope === 'd' ? 'device' : 'ip', id, ...(JSON.parse(v) as Ban) });
        });
      }
    } while (cursor !== '0' && out.length < limit);
    return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  private pairKey(devA: string, devB: string): string {
    const [a, b] = devA < devB ? [devA, devB] : [devB, devA];
    return this.k('blk', `${a}|${b}`);
  }

  async unblockPair(devA: string, devB: string): Promise<boolean> {
    return (await this.redis.del(this.pairKey(devA, devB))) > 0;
  }

  async isPairBlocked(devA: string, devB: string): Promise<boolean> {
    return (await this.redis.exists(this.pairKey(devA, devB))) === 1;
  }

  async blockPair(devA: string, devB: string, seconds = DAY): Promise<void> {
    await this.redis.set(this.pairKey(devA, devB), '1', 'EX', seconds);
  }

  // ------------------------------------------------------------------ reports

  /** Records that device `reporter` reported device `reported`; returns distinct reporting devices in the last 24h. */
  async recordReportAgainst(reported: string, reporter: string): Promise<number> {
    const key = this.k('reported', reported);
    const now = Date.now();
    const res = await this.redis
      .multi()
      .zadd(key, now, reporter)
      .zremrangebyscore(key, 0, now - DAY * 1000)
      .expire(key, DAY)
      .zcard(key)
      .exec();
    return Number(res?.[3]?.[1] ?? 1);
  }

  /** Whether anyone reported this device in the last 24h (such a device may not open private chats). */
  async reportedRecently(dev: string): Promise<boolean> {
    return (await this.redis.zcount(this.k('reported', dev), Date.now() - DAY * 1000, '+inf')) > 0;
  }

  /** A dismissed report no longer counts toward the reported device's escalation. */
  async forgetReportAgainst(reported: string, reporter: string): Promise<void> {
    await this.redis.zrem(this.k('reported', reported), reporter);
  }

  /** One report per reporter per chat. */
  async claimReport(chatId: string, sid: string): Promise<boolean> {
    const r = await this.redis.set(this.k('repd', chatId, sid), '1', 'EX', DAY, 'NX');
    return r === 'OK';
  }

  async createReport(r: Omit<Report, 'id' | 'createdAt' | 'status'>, retentionDays: number): Promise<Report> {
    const report: Report = { ...r, id: randomUUID(), createdAt: Date.now(), status: 'open' };
    const ttl = retentionDays * DAY;
    const score = report.priority === 'high' ? report.createdAt + 10 * 365 * DAY * 1000 : report.createdAt;
    await this.redis
      .multi()
      .set(this.k('rep', report.id), JSON.stringify(report), 'EX', ttl)
      .zadd(this.k('reports', 'open'), score, report.id)
      .exec();
    await this.recordHistory(report);
    return report;
  }

  /**
   * A slim record of every report against a device (reason, date, outcome: no messages), kept
   * longer than the reports themselves (historyDays), so repeat offenders stay visible even
   * after a report expires or an appeal was accepted.
   */
  private historyDays = 180;
  setHistoryDays(days: number): void {
    this.historyDays = days;
  }

  private async recordHistory(r: Report): Promise<void> {
    const key = this.k('devhist', r.reportedDevice);
    const entry: ReportHistoryEntry = { id: r.id, createdAt: r.createdAt, reason: r.reason, status: r.status, resolution: r.resolution };
    await this.redis.multi().hset(key, r.id, JSON.stringify(entry)).expire(key, this.historyDays * DAY).exec();
  }

  /** Reports against a device within the history window, newest first. */
  async reportsAgainst(dev: string, limit = 20): Promise<ReportHistoryEntry[]> {
    const key = this.k('devhist', dev);
    const all = Object.values(await this.redis.hgetall(key)).map((v) => JSON.parse(v) as ReportHistoryEntry);
    const cutoff = Date.now() - this.historyDays * DAY * 1000;
    const old = all.filter((e) => e.createdAt < cutoff);
    if (old.length) await this.redis.hdel(key, ...old.map((e) => e.id));
    return all
      .filter((e) => e.createdAt >= cutoff)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  async getReport(id: string): Promise<Report | null> {
    const raw = await this.redis.get(this.k('rep', id));
    return raw ? (JSON.parse(raw) as Report) : null;
  }

  /** Open reports, high priority first, then newest first. */
  async listOpenReports(limit = 100): Promise<Report[]> {
    const ids = await this.redis.zrevrange(this.k('reports', 'open'), 0, limit - 1);
    if (!ids.length) return [];
    const raws = await this.redis.mget(...ids.map((id) => this.k('rep', id)));
    const expired = ids.filter((_, i) => !raws[i]);
    if (expired.length) await this.redis.zrem(this.k('reports', 'open'), ...expired);
    return raws.filter((r): r is string => !!r).map((r) => JSON.parse(r) as Report);
  }

  async resolveReport(id: string, status: 'dismissed' | 'actioned', resolution: string): Promise<Report | null> {
    const key = this.k('rep', id);
    const report = await this.getReport(id);
    if (!report) return null;
    report.status = status;
    report.resolution = resolution;
    report.resolvedAt = Date.now();
    await this.redis
      .multi()
      .set(key, JSON.stringify(report), 'KEEPTTL')
      .zrem(this.k('reports', 'open'), id)
      .exec();
    await this.recordHistory(report);
    return report;
  }

  private async saveReport(report: Report): Promise<void> {
    await this.redis.set(this.k('rep', report.id), JSON.stringify(report), 'KEEPTTL');
  }

  // ------------------------------------------------------------------ appeals

  /**
   * Files an appeal against the ban in force. Only one open appeal per ban: returns null if
   * this ban was already appealed. Linked to the ban's report when there is one.
   */
  async createAppeal(
    a: { text: string; dev: string | null; ip: string; target: BanTarget; ban: Ban },
    retentionDays: number,
  ): Promise<Appeal | null> {
    const ttl = retentionDays * DAY;
    const once = await this.redis.set(this.k('appealed', a.target.kind, a.target.id, String(a.ban.createdAt)), '1', 'EX', ttl, 'NX');
    if (once !== 'OK') return null;
    const appeal: Appeal = {
      id: randomUUID(),
      createdAt: Date.now(),
      text: a.text,
      dev: a.dev,
      ip: a.ip,
      ban: { ...a.ban, ...a.target },
      reportId: a.ban.reportId ?? null,
      status: 'open',
    };
    await this.redis
      .multi()
      .set(this.k('appeal', appeal.id), JSON.stringify(appeal), 'EX', ttl)
      .zadd(this.k('appeals', 'open'), appeal.createdAt, appeal.id)
      .exec();
    if (appeal.reportId) {
      const report = await this.getReport(appeal.reportId);
      if (report) {
        report.appealIds = [...(report.appealIds ?? []), appeal.id];
        await this.saveReport(report);
      }
    }
    return appeal;
  }

  async getAppeal(id: string): Promise<Appeal | null> {
    const raw = await this.redis.get(this.k('appeal', id));
    return raw ? (JSON.parse(raw) as Appeal) : null;
  }

  async getAppeals(ids: string[]): Promise<Appeal[]> {
    if (!ids.length) return [];
    const raws = await this.redis.mget(...ids.map((id) => this.k('appeal', id)));
    return raws.filter((r): r is string => !!r).map((r) => JSON.parse(r) as Appeal);
  }

  /** Open appeals, oldest first (first come, first served). */
  async listOpenAppeals(limit = 200): Promise<Appeal[]> {
    const ids = await this.redis.zrange(this.k('appeals', 'open'), 0, limit - 1);
    const appeals = await this.getAppeals(ids);
    const alive = new Set(appeals.map((a) => a.id));
    const expired = ids.filter((id) => !alive.has(id));
    if (expired.length) await this.redis.zrem(this.k('appeals', 'open'), ...expired);
    return appeals;
  }

  async countOpenAppeals(): Promise<number> {
    return this.redis.zcard(this.k('appeals', 'open'));
  }

  async resolveAppeal(id: string, status: 'accepted' | 'rejected', resolution: string): Promise<Appeal | null> {
    const appeal = await this.getAppeal(id);
    if (!appeal) return null;
    Object.assign(appeal, { status, resolution, resolvedAt: Date.now() });
    await this.redis
      .multi()
      .set(this.k('appeal', id), JSON.stringify(appeal), 'KEEPTTL')
      .zrem(this.k('appeals', 'open'), id)
      .exec();
    return appeal;
  }

  // ------------------------------------------------------------------- online

  async heartbeat(nodeId: string, connections: number, ttlMs: number): Promise<number> {
    const key = this.k('nodes');
    const now = Date.now();
    await this.redis.hset(key, nodeId, `${connections}:${now + ttlMs}`);
    const all = await this.redis.hgetall(key);
    let total = 0;
    const dead: string[] = [];
    for (const [id, v] of Object.entries(all)) {
      const [count, exp] = v.split(':').map(Number);
      if ((exp ?? 0) < now) dead.push(id);
      else total += count ?? 0;
    }
    if (dead.length) await this.redis.hdel(key, ...dead);
    return total;
  }

  async removeNode(nodeId: string): Promise<void> {
    await this.redis.hdel(this.k('nodes'), nodeId);
  }

  // ----------------------------------------------------------------- accounts
  // An account holds no personal data: an id derived from the sign-in provider's id, when it
  // was created, and until when it has Plus. Deleting it removes everything.

  async ensureAccount(id: string): Promise<Account> {
    const key = this.k('acct', id);
    await this.redis.hsetnx(key, 'created', Date.now());
    return (await this.getAccount(id))!;
  }

  async getAccount(id: string): Promise<Account | null> {
    const h = await this.redis.hgetall(this.k('acct', id));
    if (!h.created) return null;
    return { id, created: Number(h.created), plusUntil: Number(h.plusUntil ?? 0) };
  }

  async setPlusUntil(id: string, until: number): Promise<void> {
    await this.redis.hset(this.k('acct', id), 'plusUntil', until);
  }

  async deleteAccount(id: string): Promise<void> {
    await this.redis.del(this.k('acct', id));
  }

  // -------------------------------------------------------------------- stats

  private today(offsetDays = 0): string {
    return new Date(Date.now() - offsetDays * DAY * 1000).toISOString().slice(0, 10);
  }

  async stat(field: 'matches' | 'messages' | 'reports' | 'bans' | 'searches' | `searches_${'f' | 'm' | 'x' | 'u'}`, by = 1): Promise<void> {
    const key = this.k('stats', this.today());
    await this.redis.multi().hincrby(key, field, by).expire(key, 400 * DAY).exec();
  }

  /** Unique visitors are counted per device (a shared mobile IP would undercount). */
  async visitor(dev: string): Promise<void> {
    const key = this.k('uv', this.today());
    await this.redis.multi().pfadd(key, dev).expire(key, 400 * DAY).exec();
  }

  async dailyStats(days: number): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < days; i++) {
      const date = this.today(i);
      const [h, uv] = await Promise.all([
        this.redis.hgetall(this.k('stats', date)),
        this.redis.pfcount(this.k('uv', date)),
      ]);
      out.push({
        date,
        visitors: uv,
        searches: Number(h.searches ?? 0),
        matches: Number(h.matches ?? 0),
        messages: Number(h.messages ?? 0),
        reports: Number(h.reports ?? 0),
        bans: Number(h.bans ?? 0),
        // Searches by stated gender: women, men, other, unsaid.
        byGender: { f: Number(h.searches_f ?? 0), m: Number(h.searches_m ?? 0), x: Number(h.searches_x ?? 0), u: Number(h.searches_u ?? 0) },
      });
    }
    return out;
  }

  async queueSizes(): Promise<{ random: number }> {
    return { random: await this.redis.zcard(this.k('q', 'all')) };
  }

  // ----------------------------------------------------------------- feedback

  async addFeedback(ip: string, dev: string | null, text: string, kind: string): Promise<void> {
    const key = this.k('feedback');
    await this.redis
      .multi()
      .lpush(key, JSON.stringify({ ts: Date.now(), ip, dev, kind, text }))
      .ltrim(key, 0, 4999)
      .exec();
  }

  async listFeedback(limit = 200): Promise<unknown[]> {
    const raw = await this.redis.lrange(this.k('feedback'), 0, limit - 1);
    return raw.map((r) => JSON.parse(r));
  }
}
