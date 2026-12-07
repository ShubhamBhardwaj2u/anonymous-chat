import { readFileSync } from 'node:fs';

const LINK_RE =
  /(https?:\/\/|www\.|\b[a-z0-9-]{2,}\.(com|net|org|io|gg|me|xyz|ru|ly|co|app|link|site|club|info|top|tk|live|shop|online|onion|to|cc)\b|t\.me\/|discord\.gg)/i;

// Zero-width / bidi control characters are used to dodge filters and spoof text direction.
export const INVISIBLE_RE = /[​-‏‪-‮⁠-⁤﻿]/g;

export type FilterVerdict =
  | { ok: true; text: string }
  | { ok: false; reason: 'empty' | 'too_long' | 'link' | 'duplicate' }
  | { ok: false; reason: 'blocked_term'; severe: boolean; term: string };

interface BlockedTerm {
  re: RegExp;
  severe: boolean;
}

/** `!pattern` = severe (illegal content: 1h+ cooldown, high priority). Plain `pattern` = spam. */
function parseTerm(line: string): BlockedTerm {
  const severe = line.startsWith('!');
  return { re: new RegExp(severe ? line.slice(1) : line, 'iu'), severe };
}

export class ContentFilter {
  private blocked: BlockedTerm[] = [];

  constructor(
    private readonly maxLength: number,
    blockedTermsFile = '',
  ) {
    if (blockedTermsFile) this.loadBlockedTerms(blockedTermsFile);
  }

  /** One regex per line (case-insensitive); `#` starts a comment; a leading `!` marks it severe. */
  loadBlockedTerms(file: string): void {
    this.blocked = readFileSync(file, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .map(parseTerm);
  }

  setBlockedTerms(patterns: string[]): void {
    this.blocked = patterns.map(parseTerm);
  }

  /**
   * @param secondsIntoChat used for the "no links at the start of a chat" rule (anti spam-bot)
   * @param recent the sender's last few messages, for duplicate detection
   */
  check(raw: unknown, secondsIntoChat: number, linkBlockSeconds: number, recent: string[]): FilterVerdict {
    if (typeof raw !== 'string') return { ok: false, reason: 'empty' };
    const text = raw.replace(INVISIBLE_RE, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) return { ok: false, reason: 'empty' };
    if (text.length > this.maxLength) return { ok: false, reason: 'too_long' };
    // Severe terms are checked first so they win when a message matches both kinds.
    const hit = this.blocked.find((t) => t.severe && t.re.test(text)) ?? this.blocked.find((t) => t.re.test(text));
    if (hit) return { ok: false, reason: 'blocked_term', severe: hit.severe, term: hit.re.source };
    if (secondsIntoChat < linkBlockSeconds && LINK_RE.test(text)) return { ok: false, reason: 'link' };
    const norm = text.toLowerCase();
    if (recent.length >= 2 && recent.slice(-2).every((r) => r === norm)) return { ok: false, reason: 'duplicate' };
    return { ok: true, text };
  }
}

/** Interest tags: lowercase, letters/numbers/space/-, max 5 tags of 24 chars. */
export function normaliseTags(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out = new Set<string>();
  for (const t of input) {
    if (typeof t !== 'string') continue;
    const tag = t.toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, 24);
    if (/^[\p{L}\p{N}][\p{L}\p{N} -]*$/u.test(tag)) out.add(tag);
    if (out.size >= 5) break;
  }
  return [...out];
}
