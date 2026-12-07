import { INVISIBLE_RE } from './filter.js';

/**
 * Safe mode: explicit sexual messages are not delivered to a user who turned it on
 * (on by default for women). This is a small built-in word list (English + Hinglish),
 * tuned to avoid false positives: whole words only, after undoing common disguises
 * (leetspeak, repeated letters, letters split by dots or spaces).
 */
const WORDS = [
  // English
  'sex', 'sexy', 'sext', 'sexting', 'nude', 'nudes', 'naked', 'boob', 'boobs', 'tits', 'titties', 'dick', 'dickpic',
  'cock', 'penis', 'pussy', 'vagina', 'horny', 'blowjob', 'handjob', 'bj', 'cum', 'cumming', 'orgasm', 'masturbate',
  'fuck', 'fucking', 'fuk', 'porn', 'xxx', 'nsfw', 'bang me', 'send pics', 'send nudes', 'show boobs',
  // Hinglish
  'chut', 'lund', 'lauda', 'loda', 'chudai', 'chod', 'chodo', 'chodna', 'nangi', 'nanga', 'gaand', 'gand', 'mumme',
  'randi', 'bhosdi', 'bhosda', 'pic bhejo', 'nude bhejo', 'kapde utaro',
];

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i' };
/** Lowercase, undo leetspeak, squeeze repeated letters ("seeexy" → "sexy" and "boobs" → "bobs"). */
const squeeze = (s: string) =>
  s.toLowerCase().replace(INVISIBLE_RE, '').replace(/[013457@$!]/g, (c) => LEET[c] ?? c).replace(/(\p{L})\1+/gu, '$1');

const PHRASES = WORDS.map((w) => squeeze(w));
const WORD_RE = new RegExp(`(?:^|[^\\p{L}])(?:${PHRASES.map((p) => p.replace(/ /g, '[^\\p{L}]+')).join('|')})(?=$|[^\\p{L}])`, 'u');
// Spelled out with separators: "s.e.x", "n u d e s" (only longer words, to avoid false positives).
const SPELLED = PHRASES.filter((p) => !p.includes(' ') && p.length >= 4);

export function isExplicit(text: string): boolean {
  const t = squeeze(text);
  if (WORD_RE.test(t)) return true;
  const spelled = t.match(/(?:\p{L}[\s.\-_*]+){3,}\p{L}/gu) ?? [];
  return spelled.some((s) => SPELLED.includes(s.replace(/[^\p{L}]/gu, '')));
}
