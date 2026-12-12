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
  // ("chod/chodo/chodna" are left out: after squeezing letters they equal "chhod/chhodo/chhodna", i.e. "leave (me) alone".)
  'chut', 'lund', 'lauda', 'loda', 'chudai', 'nangi', 'nanga', 'gaand', 'gand', 'mumme',
  'randi', 'bhosdi', 'bhosda', 'pic bhejo', 'nude bhejo', 'kapde utaro',
];

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i' };
/** Lowercase, undo leetspeak, squeeze repeated letters ("seeexy" → "sexy" and "boobs" → "bobs"). */
const squeeze = (s: string) =>
  s.toLowerCase().replace(INVISIBLE_RE, '').replace(/[013457@$!]/g, (c) => LEET[c] ?? c).replace(/(\p{L})\1+/gu, '$1');

/** A test for whole words/phrases from `words`, also when spelled out ("s.e.x", "n u d e s"). */
function matcher(words: string[]): (text: string) => boolean {
  const phrases = words.map((w) => squeeze(w));
  const wordRe = new RegExp(`(?:^|[^\\p{L}])(?:${phrases.map((p) => p.replace(/ /g, '[^\\p{L}]+')).join('|')})(?=$|[^\\p{L}])`, 'u');
  // Spelled out with separators: only longer words, to avoid false positives.
  const spelledWords = phrases.filter((p) => !p.includes(' ') && p.length >= 4);
  return (text) => {
    const t = squeeze(text);
    if (wordRe.test(t)) return true;
    const spelled = t.match(/(?:\p{L}[\s.\-_*]+){3,}\p{L}/gu) ?? [];
    return spelled.some((s) => spelledWords.includes(s.replace(/[^\p{L}]/gu, '')));
  };
}

export const isExplicit = matcher(WORDS);

/*
 * Her own explicit message turns safe mode off for that chat (she wants that conversation). Only a
 * clearly sexual message counts: swearing ("fuck off", "randi") is often aimed AT a harasser, and a
 * refusal ("no nudes", "I won't send pics", "nahi bhejungi") is the opposite of wanting it.
 */
const CURSES = new Set(['fuck', 'fucking', 'fuk', 'randi', 'bhosdi', 'bhosda', 'gaand', 'gand', 'lauda', 'loda']);
const isSexual = matcher(WORDS.filter((w) => !CURSES.has(w)));
const REFUSAL = /(?:^|[^\p{L}])(?:no|not|dont|don't|won't|wont|never|stop|nope|nahi|nahin|nhi|mat|band\s+karo|bas\s+karo)(?=$|[^\p{L}])/iu;

export function wantsExplicit(text: string): boolean {
  return isSexual(text) && !REFUSAL.test(text.replace(/[’‘]/g, "'"));
}
