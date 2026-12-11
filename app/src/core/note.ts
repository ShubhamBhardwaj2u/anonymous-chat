import { INVISIBLE_RE, type ContentFilter } from './filter.js';

/**
 * The optional one-line note a user shows the stranger at the start of a chat
 * ("Here to talk cricket", "Looking for a woman to chat with").
 *
 * Free text shown to strangers is the easiest place for abuse, so a note is refused when it:
 *  - mentions an age under 18 (this is an adults-only site; an age line is how minors get targeted)
 *  - carries a link, @handle, phone number or "add me on Insta/Snap/…" (spam and scams move people off-site)
 *  - matches the blocked-terms list
 */
export const NOTE_MAX_LENGTH = 40;

export type NoteVerdict =
  | { ok: true; note: string }
  | { ok: false; code: 'too_long' | 'minor' | 'contact' | 'link' | 'blocked'; message: string };

const MINOR_AGE = [
  // "I am 16", "im 15", "age 14", "aged 17", "my age is 13"
  /\b(?:i\s*am|i'?m|im|age|aged|my\s+age\s+is)\s*[:=-]?\s*(?:1[0-7]|[1-9])\b(?!\s*(?:k|cm|kg|ft|\+|th))/i,
  // "16 yo", "15 y/o", "17yrs", "14 years", "16 saal"
  /\b(?:1[0-7]|[1-9])\s*(?:yo|y\/o|yrs?|years?(?:\s*old)?|yr\s*old|saal)\b/i,
  // "16 f", "15/m", "f 16", "girl 17", "boy, 15"
  /\b(?:1[0-7])\s*[/,-]?\s*(?:m|f|male|female|boy|girl)\b/i,
  /\b(?:m|f|male|female|boy|girl)\s*[/,-]?\s*(?:1[0-7])\b/i,
  // school years: "class 10", "std 9", "10th class", "9th grade"
  /\b(?:class|std|grade|standard)\s*(?:[1-9]|1[0-2])(?:th|st|nd|rd)?\b/i,
  /\b(?:[1-9]|1[0-2])(?:th|st|nd|rd)\s*(?:class|std|grade|standard)\b/i,
];

/**
 * A chat message where the sender says they are under 18 ("i am 15", "im 16 f", "main 15 saal ki hu",
 * "my age is 14", or an "asl" line like "16 f delhi"). Stricter than the note check, because messages are
 * free conversation: "i am 15 minutes away" or "my son is 15 years old" must not match.
 */
const MESSAGE_MINOR_AGE = [
  // "i am 15 ...", unless the number is clearly something else ("i am 15 minutes away", "main 15 min me").
  /\b(?:i\s*am|i'?m|im|main|mai)\s+(?:only\s+|just\s+)?1[0-7](?!\d|[.:]\d|%|\+)(?!\s*(?:min|mins|minutes?|mint|secs?|seconds?|hours?|hrs?|days?|weeks?|months?|km|kms|kgs?|cm|ft|feet|th|st|nd|rd|of|out|percent|points?|pts|rs|rupees|steps|floors?|baje|bje|tak|ghante|din)\b)/i,
  /\b(?:my\s+age\s+(?:is\s+)?|meri\s+(?:age|umr|umar)\s+(?:hai\s+)?)1[0-7]\b(?!\s*(?:k|cm|kg|ft|%|\+))/i,
  /^\s*1[0-7]\s*[/,-]?\s*(?:m|f|male|female|boy|girl)\b/i,
  /^\s*(?:m|f|male|female|boy|girl)\s*[/,-]?\s*1[0-7]\b/i,
];

export function statesMinorAge(text: string): boolean {
  const t = text.normalize('NFKC').replace(INVISIBLE_RE, '').replace(/\s+/g, ' ');
  return MESSAGE_MINOR_AGE.some((re) => re.test(t));
}

const CONTACT = [
  /(?:^|\s)@[a-z0-9_.]{3,}/i, // @handle
  /(?:\d[\s.-]?){7,}/, // phone number
  /\b(?:insta(?:gram)?|snap(?:chat)?|telegram|whats\s?app|kik|discord|onlyfans|paytm|upi|gpay)\b/i,
  /\b(?:add|dm|msg|message|text|ping|follow)\s+me\b/i,
];

export function checkNote(raw: unknown, filter: ContentFilter): NoteVerdict {
  if (typeof raw !== 'string') return { ok: true, note: '' };
  const note = raw.normalize('NFKC').replace(INVISIBLE_RE, '').replace(/\s+/g, ' ').trim();
  if (!note) return { ok: true, note: '' };
  if (note.length > NOTE_MAX_LENGTH) {
    return { ok: false, code: 'too_long', message: `Keep your note under ${NOTE_MAX_LENGTH} characters.` };
  }
  if (MINOR_AGE.some((re) => re.test(note))) {
    return { ok: false, code: 'minor', message: 'This site is for adults (18+) only. Your note can\'t mention an age under 18.' };
  }
  if (CONTACT.some((re) => re.test(note))) {
    return { ok: false, code: 'contact', message: 'Notes can\'t include usernames, phone numbers or other apps. Stay anonymous!' };
  }
  // Blocked terms and links: the same rules as messages, with links always refused.
  const v = filter.check(note, 0, 1, []);
  if (!v.ok && v.reason === 'link') return { ok: false, code: 'link', message: 'Notes can\'t include links.' };
  if (!v.ok && v.reason === 'blocked_term') return { ok: false, code: 'blocked', message: 'Your note contains words that aren\'t allowed here.' };
  return { ok: true, note };
}
