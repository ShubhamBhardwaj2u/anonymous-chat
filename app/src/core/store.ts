import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { LEAVE, SEARCH } from './lua.js';

export type SessionState = 'IDLE' | 'SEARCHING' | 'CONNECTED';

export interface Session {
  state: SessionState;
  ip: string;
  tags: string;
  partner?: string;
  chat?: string;
  since?: number;
}

export type SearchResult =
  | { kind: 'invalid' }
  | { kind: 'queued' }
  | { kind: 'matched'; partner: string; chatId: string; common: string[] };

export type LeaveResult =
  | { kind: 'none' }
  | { kind: 'idle'; wasSearching: boolean; searchStart: number }
  | { kind: 'ended'; partner: string; chatId: string; since: number };

export interface Ban {
  reason: string;
  source: 'auto' | 'admin' | 'filter';
  createdAt: number;
  until: number | null;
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
  chatId: string;
  distinctReporters24h: number;
  autoAction: string;
  transcript: TranscriptLine[];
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

  async createSession(sid: string, ip: string): Promise<void> {
    const key = this.k('sess', sid);
    await this.redis.multi().hset(key, { state: 'IDLE', ip, tags: '' }).expire(key, SESSION_TTL).exec();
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
      tags: h.tags ?? '',
      partner: h.partner || undefined,
      chat: h.chat || undefined,
      since: h.since ? Number(h.since) : undefined,
    };
  }

  async deleteSession(sid: string): Promise<void> {
    await this.redis.del(this.k('sess', sid));
  }

  async search(
    sid: string,
    opts: { mode: 'start' | 'retry'; allowRandom: boolean; allowSameIp: boolean; tags: string[] },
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
      opts.allowSameIp ? '1' : '0',
      chatId,
      opts.tags.join(','),
    )) as string[];
    if (res[0] === 'matched') {
      return { kind: 'matched', partner: res[1]!, chatId, common: res[2] ? res[2].split(',') : [] };
    }
    return res[0] === 'queued' ? { kind: 'queued' } : { kind: 'invalid' };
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

  // -------------------------------------------------------------- transcripts

  async appendTranscript(chatId: string, from: string, text: string, ttlSeconds: number): Promise<void> {
    const key = this.k('tx', chatId);
    await this.redis
      .multi()
      .rpush(key, JSON.stringify({ from, text, ts: Date.now() }))
      .ltrim(key, -TRANSCRIPT_MAX, -1)
      .expire(key, ttlSeconds)
      .exec();
  }

  async getChat(chatId: string): Promise<{ a: string; b: string; ipA: string; ipB: string } | null> {
    const h = await this.redis.hgetall(this.k('chat', chatId));
    if (!h.a || !h.b) return null;
    return { a: h.a, b: h.b, ipA: h.ipA ?? '', ipB: h.ipB ?? '' };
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

  async incrConnections(ip: string): Promise<number> {
    const key = this.k('conn', ip);
    const res = await this.redis.multi().incr(key).expire(key, 3600).exec();
    return Number(res?.[0]?.[1] ?? 0);
  }

  async decrConnections(ip: string): Promise<void> {
    const key = this.k('conn', ip);
    const n = await this.redis.decr(key);
    if (n <= 0) await this.redis.del(key);
  }

  // --------------------------------------------------------------------- bans

  async getBan(ip: string): Promise<Ban | null> {
    const raw = await this.redis.get(this.k('ban', ip));
    return raw ? (JSON.parse(raw) as Ban) : null;
  }

  /** Apply a ban. Never shortens an existing longer ban. `minutes = null` means permanent. */
  async ban(ip: string, minutes: number | null, reason: string, source: Ban['source']): Promise<Ban> {
    const existing = await this.getBan(ip);
    const until = minutes === null ? null : Date.now() + minutes * 60_000;
    if (existing && (existing.until === null || (until !== null && existing.until >= until))) {
      return existing;
    }
    const ban: Ban = { reason, source, createdAt: Date.now(), until };
    const key = this.k('ban', ip);
    if (until === null) await this.redis.set(key, JSON.stringify(ban));
    else await this.redis.set(key, JSON.stringify(ban), 'PX', until - Date.now());
    return ban;
  }

  async unban(ip: string): Promise<boolean> {
    return (await this.redis.del(this.k('ban', ip))) > 0;
  }

  async listBans(limit = 500): Promise<(Ban & { ip: string })[]> {
    const out: (Ban & { ip: string })[] = [];
    let cursor = '0';
    const match = this.k('ban', '*');
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', match, 'COUNT', 200);
      cursor = next;
      if (keys.length) {
        const vals = await this.redis.mget(...keys);
        keys.forEach((key, i) => {
          const v = vals[i];
          if (v) out.push({ ip: key.slice(this.k('ban', '').length), ...(JSON.parse(v) as Ban) });
        });
      }
    } while (cursor !== '0' && out.length < limit);
    return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  async blockPair(ipA: string, ipB: string, seconds = DAY): Promise<void> {
    const [a, b] = ipA < ipB ? [ipA, ipB] : [ipB, ipA];
    await this.redis.set(this.k('blk', `${a}|${b}`), '1', 'EX', seconds);
  }

  // ------------------------------------------------------------------ reports

  /** Records that `reporter` reported `reported`; returns distinct reporters in the last 24h. */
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
    return report;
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
    return report;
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

  // -------------------------------------------------------------------- stats

  private today(offsetDays = 0): string {
    return new Date(Date.now() - offsetDays * DAY * 1000).toISOString().slice(0, 10);
  }

  async stat(field: 'matches' | 'messages' | 'reports' | 'bans' | 'searches', by = 1): Promise<void> {
    const key = this.k('stats', this.today());
    await this.redis.multi().hincrby(key, field, by).expire(key, 400 * DAY).exec();
  }

  async visitor(ip: string): Promise<void> {
    const key = this.k('uv', this.today());
    await this.redis.multi().pfadd(key, ip).expire(key, 400 * DAY).exec();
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
      });
    }
    return out;
  }

  async queueSizes(): Promise<{ random: number }> {
    return { random: await this.redis.zcard(this.k('q', 'all')) };
  }

  // ----------------------------------------------------------------- feedback

  async addFeedback(ip: string, text: string, kind: string): Promise<void> {
    const key = this.k('feedback');
    await this.redis
      .multi()
      .lpush(key, JSON.stringify({ ts: Date.now(), ip, kind, text }))
      .ltrim(key, 0, 4999)
      .exec();
  }

  async listFeedback(limit = 200): Promise<unknown[]> {
    const raw = await this.redis.lrange(this.k('feedback'), 0, limit - 1);
    return raw.map((r) => JSON.parse(r));
  }
}
