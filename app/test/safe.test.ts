import { describe, expect, it } from 'vitest';
import { isExplicit, wantsExplicit } from '../src/core/safe.js';

describe('isExplicit', () => {
  it('catches explicit words, including disguised ones', () => {
    for (const t of ['send nudes', 'u r so sexy', 'SEEEXY', 's3xy', 'n u d e s', 'n.u.d.e.s', 'show boobs pls', 'pic bhejo', 'Fuuuck', 'wanna sext?', 'chudai'])
      expect(isExplicit(t), t).toBe(true);
  });
  it('leaves ordinary messages alone', () => {
    for (const t of ['hi, how are you?', 'I live in Sussex', 'peacock dance', 'Dickens is great', 'cumin in my curry', 'the analysis', 'essex', 'class 12 maths', 'bang on time', 'ghand', 'gandhi ji'])
      expect(isExplicit(t), t).toBe(false);
  });
  it('does not hide Hinglish "leave it / leave me alone" (chhodo, chhod do, chhodna)', () => {
    for (const t of ['chhodo yaar', 'chodo yaar', 'mujhe chhod do', 'mat chhodna', 'sab chod ke aaja'])
      expect(isExplicit(t), t).toBe(false);
  });
});

describe('wantsExplicit (her own message turns safe mode off)', () => {
  it('counts clearly sexual messages', () => {
    for (const t of ['send nudes', 'i am horny', 'wanna sext?', 'u r so sexy', 'pic bhejo'])
      expect(wantsExplicit(t), t).toBe(true);
  });
  it('does not count swearing at someone, or saying no', () => {
    for (const t of ['fuck off', 'fucking creep', 'randi mat bol', 'no nudes', 'I won’t send pics', 'stop asking for nudes', 'nahi bhejungi nudes', 'dont be horny', 'hi there'])
      expect(wantsExplicit(t), t).toBe(false);
  });
});
