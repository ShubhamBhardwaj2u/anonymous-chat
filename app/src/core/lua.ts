/**
 * Lua scripts run atomically inside Redis. This is what makes matchmaking
 * correct when several app instances serve users at the same time: two
 * instances can never both grab the same waiting stranger.
 *
 * Key layout (P = REDIS_PREFIX):
 *   P sess:<sid>         HASH  state, ip, dev, tags, partner, chat, since, last, searchStart,
 *                              gender, want, only, streak (matching preferences, see SEARCH),
 *                              conn, away (dropped connections), safe, note, country, room (private room it waits in)
 *   P q:all              ZSET  sockets open to random matching (score = enqueue time)
 *   P q:t:<tag>          ZSET  sockets waiting on an interest tag
 *   P blk:<devA>|<devB>  STR   these two devices must not be matched again (after a report)
 *   P chat:<id>          HASH  a, b, ipA, ipB, devA, devB, start, end, last, room (when from a private room), intros
 *   P tx:<id>            LIST  short rolling transcript, kept only so it can be reported
 *   P lastchat:<sid>     STR   chat id of the socket's previous chat (report-after-skip)
 *   P room:<id>          HASH  private room: devA (creator), waiting (seat waiting in it), chat, created,
 *                              pin (keyed hash of the PIN), fails (wrong PINs so far)
 *
 * Scripts touch keys they compute themselves, so they need a single Redis
 * node (or Redis Cluster with hash tags). That is the right trade-off until
 * well past 100k concurrent users.
 */

const COMMON = `
local P = ARGV[1]
local function isBlocked(a, b)
  if not a or not b then return false end
  if a > b then a, b = b, a end
  return redis.call('EXISTS', P .. 'blk:' .. a .. '|' .. b) == 1
end
local function split(s)
  local out = {}
  if s and s ~= '' then
    for t in string.gmatch(s, '[^,]+') do out[#out + 1] = t end
  end
  return out
end
local function dequeue(id, tagstr)
  redis.call('ZREM', P .. 'q:all', id)
  for _, t in ipairs(split(tagstr)) do redis.call('ZREM', P .. 'q:t:' .. t, id) end
end
`;

/**
 * ARGV: prefix, sid, now, mode('start'|'retry'), allowRandom, allowSameDevice, chatId, tagsCsv, strictMs, fairCap
 * Identity checks use the DEVICE, not the IP: strangers often share one IP (mobile CGNAT).
 *
 * Preferences (both sides must accept each other):
 *  - want (f/m/x or empty) is a soft preference: honoured for the first strictMs of a search, then anyone.
 *  - only = 1 never relaxes (offered to women only: "women only").
 *  - Fairness: someone matched fairCap times in a row with people who sought out their gender
 *    (and whom they did not seek) is shielded from such matches until their own search relaxes.
 * Returns: {'missing'} | {'invalid'} | {'queued'} | {'matched', partnerSid, commonTagsCsv}
 */
export const SEARCH = `${COMMON}
local sid = ARGV[2]
local now = tonumber(ARGV[3])
local mode = ARGV[4]
local allowRandom = ARGV[5] == '1'
local sameDevice = ARGV[6] == '1'
local chatId = ARGV[7]
local tagsCsv = ARGV[8]
local tags = split(tagsCsv)
local strictMs = tonumber(ARGV[9]) or 0
local fairCap = tonumber(ARGV[10]) or 0
local skey = P .. 'sess:' .. sid

local me = redis.call('HMGET', skey, 'state', 'ip', 'last', 'dev', 'gender', 'want', 'only', 'searchStart', 'streak')
if not me[1] then return {'missing'} end
if mode == 'start' then
  if me[1] ~= 'IDLE' then return {'invalid'} end
  redis.call('HSET', skey, 'state', 'SEARCHING', 'tags', tagsCsv, 'searchStart', now)
elseif me[1] ~= 'SEARCHING' then
  return {'invalid'}
end
local myIp = me[2]
local myLast = me[3]
local myDev = me[4]
local function prof(g, w, o, st, k)
  return { g = g or '', w = w or '', o = o or '', st = tonumber(st) or now, k = tonumber(k) or 0 }
end
local myProf = prof(me[5], me[6], me[7], mode == 'start' and now or me[8], me[9])
-- Was a sought out by b (b wants a's gender, a does not want b's)?
local function chased(a, b) return b.w ~= '' and b.w == a.g and a.w ~= b.g end
local function accepts(a, b)
  local relaxed = strictMs <= 0 or (now - a.st) >= strictMs
  if a.w ~= '' and b.g ~= a.w and (a.o == '1' or not relaxed) then return false end
  if fairCap > 0 and a.k >= fairCap and chased(a, b) and not relaxed then return false end
  return true
end

local fallback = nil
local function try(qkey)
  local cands = redis.call('ZRANGE', qkey, 0, 99)
  for _, c in ipairs(cands) do
    if c ~= sid then
      local o = redis.call('HMGET', P .. 'sess:' .. c, 'state', 'dev', 'last', 'tags', 'ip', 'gender', 'want', 'only', 'searchStart', 'streak')
      local op = prof(o[6], o[7], o[8], o[9], o[10])
      if o[1] ~= 'SEARCHING' then
        redis.call('ZREM', qkey, c) -- stale entry (disconnected / already matched)
      elseif (sameDevice or o[2] ~= myDev) and not isBlocked(myDev, o[2]) and accepts(myProf, op) and accepts(op, myProf) then
        if c == myLast or o[3] == sid then
          -- Avoid instantly re-pairing the same two people, unless nobody else is around.
          if not fallback then fallback = {c, o[2], o[4], o[5], op} end
        else
          return {c, o[2], o[4], o[5], op}
        end
      end
    end
  end
  return nil
end

local found = nil
for _, t in ipairs(tags) do
  found = try(P .. 'q:t:' .. t)
  if found then break end
end
if not found and allowRandom then found = try(P .. 'q:all') end
if not found then found = fallback end

if not found then
  for _, t in ipairs(tags) do redis.call('ZADD', P .. 'q:t:' .. t, 'NX', now, sid) end
  if allowRandom then redis.call('ZADD', P .. 'q:all', 'NX', now, sid) end
  return {'queued'}
end

local partner, pDev, pTags, pIp, pProf = found[1], found[2], found[3], found[4], found[5]
dequeue(partner, pTags)
dequeue(sid, tagsCsv)

local common = {}
local mine = {}
for _, t in ipairs(tags) do mine[t] = true end
for _, t in ipairs(split(pTags)) do if mine[t] then common[#common + 1] = t end end

-- Fairness streak: how many chats in a row someone was sought out for their gender.
local myStreak = chased(myProf, pProf) and myProf.k + 1 or 0
local pStreak = chased(pProf, myProf) and pProf.k + 1 or 0
redis.call('HSET', skey, 'state', 'CONNECTED', 'partner', partner, 'chat', chatId, 'since', now, 'streak', myStreak)
redis.call('HSET', P .. 'sess:' .. partner, 'state', 'CONNECTED', 'partner', sid, 'chat', chatId, 'since', now, 'streak', pStreak)
redis.call('HSET', P .. 'chat:' .. chatId, 'a', sid, 'b', partner, 'ipA', myIp, 'ipB', pIp, 'devA', myDev, 'devB', pDev, 'start', now, 'last', now)
redis.call('EXPIRE', P .. 'chat:' .. chatId, 86400)
return {'matched', partner, table.concat(common, ',')}
`;

/**
 * Leave whatever the socket is doing (search or chat) and go IDLE.
 * ARGV: prefix, sid, now, transcriptTtlSeconds
 * Returns: {'none'} | {'idle', wasSearching(0/1), searchStart} | {'ended', partner, chatId, since}
 */
export const LEAVE = `${COMMON}
local sid = ARGV[2]
local now = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
local skey = P .. 'sess:' .. sid
local s = redis.call('HMGET', skey, 'state', 'partner', 'chat', 'tags', 'since', 'searchStart')
if not s[1] then return {'none'} end
dequeue(sid, s[4])

if s[1] == 'CONNECTED' and s[2] then
  local partner, chat = s[2], s[3]
  redis.call('HSET', skey, 'state', 'IDLE', 'last', partner)
  redis.call('HDEL', skey, 'partner', 'chat')
  redis.call('SET', P .. 'lastchat:' .. sid, chat, 'EX', ttl)
  local pkey = P .. 'sess:' .. partner
  if redis.call('HGET', pkey, 'partner') == sid then
    redis.call('HSET', pkey, 'state', 'IDLE', 'last', sid)
    redis.call('HDEL', pkey, 'partner', 'chat')
    redis.call('SET', P .. 'lastchat:' .. partner, chat, 'EX', ttl)
  end
  redis.call('HSET', P .. 'chat:' .. chat, 'end', now)
  redis.call('EXPIRE', P .. 'chat:' .. chat, ttl)
  redis.call('EXPIRE', P .. 'tx:' .. chat, ttl)
  -- A private room is good for one chat: it is gone as soon as that chat ends.
  local room = redis.call('HGET', P .. 'chat:' .. chat, 'room')
  if room then redis.call('DEL', P .. 'room:' .. room) end
  return {'ended', partner, chat, s[5] or '0'}
end

local wasSearching = s[1] == 'SEARCHING' and '1' or '0'
redis.call('HSET', skey, 'state', 'IDLE')
return {'idle', wasSearching, s[6] or '0'}
`;

/**
 * Enter a private room (two seats). Whoever arrives first waits; the second person starts the chat.
 * The same browser coming back (e.g. after a reload) just takes the waiting spot again.
 * ARGV: prefix, sid, now, roomId, chatId, allowSameDevice, pinHash, pinTries
 * Returns: {'missing'} | {'invalid'} | {'gone'} | {'full'} | {'blocked'} | {'waiting'} | {'matched', partnerSid}
 *   | {'full', chatId} | {'bad_pin', triesLeft} | {'locked', waitingSid} (too many wrong PINs: the room is deleted)
 */
export const ROOM_JOIN = `${COMMON}
local sid = ARGV[2]
local now = tonumber(ARGV[3])
local id = ARGV[4]
local chatId = ARGV[5]
local sameDevice = ARGV[6] == '1'
local skey = P .. 'sess:' .. sid
local rkey = P .. 'room:' .. id
local me = redis.call('HMGET', skey, 'state', 'ip', 'dev')
if not me[1] then return {'missing'} end
if me[1] ~= 'IDLE' then return {'invalid'} end
local r = redis.call('HMGET', rkey, 'devA', 'waiting', 'chat')
if not r[1] then return {'gone'} end
if r[3] and r[3] ~= '' then return {'full', r[3]} end
-- The PIN (a keyed hash of it). Too many wrong ones delete the room: guessing can't succeed.
if redis.call('HGET', rkey, 'pin') ~= ARGV[7] then
  local fails = redis.call('HINCRBY', rkey, 'fails', 1)
  local tries = tonumber(ARGV[8])
  if fails >= tries then
    redis.call('DEL', rkey)
    local wl = r[2] or ''
    if wl ~= '' then redis.call('HDEL', P .. 'sess:' .. wl, 'room') end
    return {'locked', wl}
  end
  return {'bad_pin', tostring(tries - fails)}
end
local w = r[2]
if w and w ~= '' and w ~= sid then
  local wkey = P .. 'sess:' .. w
  local o = redis.call('HMGET', wkey, 'state', 'ip', 'dev', 'room')
  if o[1] == 'IDLE' and o[4] == id and (sameDevice or o[3] ~= me[3]) then
    if isBlocked(me[3], o[3]) then return {'blocked'} end
    redis.call('HDEL', wkey, 'room')
    redis.call('HDEL', skey, 'room')
    redis.call('HSET', skey, 'state', 'CONNECTED', 'partner', w, 'chat', chatId, 'since', now)
    redis.call('HSET', wkey, 'state', 'CONNECTED', 'partner', sid, 'chat', chatId, 'since', now)
    redis.call('HSET', P .. 'chat:' .. chatId, 'a', sid, 'b', w, 'ipA', me[2], 'ipB', o[2], 'devA', me[3], 'devB', o[3],
      'start', now, 'last', now, 'room', id)
    redis.call('EXPIRE', P .. 'chat:' .. chatId, 86400)
    redis.call('HSET', rkey, 'waiting', '', 'chat', chatId)
    return {'matched', w}
  end
  -- The waiting seat is stale, or it is this same browser in another tab: take its place.
  if o[4] == id then redis.call('HDEL', wkey, 'room') end
end
redis.call('HSET', rkey, 'waiting', sid)
redis.call('HSET', skey, 'room', id)
return {'waiting'}
`;

/**
 * Stop waiting in a private room (search, cancel, disconnect). With close = '1' the room is deleted
 * (either person may end it). ARGV: prefix, sid, close
 * Returns: {'none'} | {'left', roomId}
 */
export const ROOM_LEAVE = `${COMMON}
local sid = ARGV[2]
local skey = P .. 'sess:' .. sid
local id = redis.call('HGET', skey, 'room')
if not id then return {'none'} end
redis.call('HDEL', skey, 'room')
local rkey = P .. 'room:' .. id
local creator = redis.call('HGET', rkey, 'devA') or ''
if ARGV[3] == '1' then
  redis.call('DEL', rkey)
elseif redis.call('HGET', rkey, 'waiting') == sid then
  redis.call('HSET', rkey, 'waiting', '')
end
return {'left', id, creator}
`;
