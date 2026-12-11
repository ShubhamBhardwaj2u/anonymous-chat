import { describe, expect, it } from 'vitest';
import { ContentFilter } from '../src/core/filter.js';
import { checkNote, statesMinorAge } from '../src/core/note.js';

const filter = new ContentFilter(1000, '');
filter.setBlockedTerms(['!badword']);
const code = (text: string) => {
  const v = checkNote(text, filter);
  return v.ok ? 'ok' : v.code;
};

describe('stranger notes', () => {
  it('allows ordinary notes, including adult ages and preferences', () => {
    for (const t of [
      'Looking for female 24',
      'Here to talk cricket 🏏',
      'm 25, bored at work',
      'Need someone to practice English with',
      'JEE dropper, 19, want a study buddy',
      'I am 30 and new here',
      'Love 90s music',
      'Can talk for 2 hours',
      '',
    ]) expect(code(t), t).toBe('ok');
  });

  it('refuses notes that mention an age under 18', () => {
    for (const t of ['I am 16', "i'm 15 lol", 'age 14', '16 f', 'girl 17', 'f/15', '15 yo', '16 years old', 'class 10 student', '9th grade', 'boy 13']) {
      expect(code(t), t).toBe('minor');
    }
  });

  it('refuses contact details, other apps and links', () => {
    for (const t of ['add me @cool_guy99', 'call 98765 43210', 'my insta is cool.guy', 'telegram only', 'dm me', 'whatsapp me']) {
      expect(code(t), t).toBe('contact');
    }
    expect(code('see mysite.com')).toBe('link');
  });

  it('applies the blocked-terms list and the length cap, and cleans whitespace', () => {
    expect(code('this has badword in it')).toBe('blocked');
    expect(code('x'.repeat(41))).toBe('too_long');
    expect(checkNote('  hi​   there \n ', filter)).toEqual({ ok: true, note: 'hi there' });
  });
});

describe('parseProfile', () => {
  it('keeps valid values and turns anything else into "not said"', async () => {
    const { parseProfile } = await import('../src/core/profile.js');
    const none = { gender: '', country: '', want: '', only: false, safe: false };
    expect(parseProfile({ gender: 'm', country: ' gb ', want: 'f' })).toEqual({ gender: 'm', country: 'GB', want: 'f', only: false, safe: false });
    expect(parseProfile({ gender: 'x', country: 'EU' })).toEqual({ ...none, gender: 'x' });
    expect(parseProfile({ gender: 'female', country: 'QQ', want: 'women' })).toEqual(none);
    expect(parseProfile(undefined)).toEqual(none);
    expect(parseProfile('f')).toEqual(none);
  });

  it('lets only women make a preference strict', async () => {
    const { parseProfile } = await import('../src/core/profile.js');
    expect(parseProfile({ gender: 'f', want: 'f', only: true }).only).toBe(true);
    expect(parseProfile({ gender: 'm', want: 'f', only: true }).only).toBe(false);
    expect(parseProfile({ gender: '', want: 'f', only: true }).only).toBe(false);
    expect(parseProfile({ gender: 'f', want: '', only: true }).only).toBe(false);
  });
});

describe('a message stating an age under 18', () => {
  it('catches people saying they are a minor', () => {
    for (const t of ['i am 15', 'im 16 f', "I'm 17 years old", 'main 15 saal ki hu', 'my age is 14', 'meri age 16 hai', '16 f delhi', 'f 17', 'i am only 15.', 'hey, im 13!', 'i am 15 btw', "I'm 16 and bored"])
      expect(statesMinorAge(t), t).toBe(true);
  });
  it('leaves ordinary messages alone', () => {
    for (const t of ['i am 15 minutes away', 'my son is 15 years old', 'i am 25', 'im 18', 'at age 15 i moved to delhi', 'i have 16 cats', 'i am 1 of 3', 'main 5 baje aaunga', 'room 16 floor 2', 'i am 19 f', 'main 15 min me aata hu', 'i am 15 km from you', 'im 12th in the queue'])
      expect(statesMinorAge(t), t).toBe(false);
  });
});
