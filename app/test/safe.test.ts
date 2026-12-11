import { describe, expect, it } from 'vitest';
import { isExplicit } from '../src/core/safe.js';

describe('isExplicit', () => {
  it('catches explicit words, including disguised ones', () => {
    for (const t of ['send nudes', 'u r so sexy', 'SEEEXY', 's3xy', 'n u d e s', 'n.u.d.e.s', 'show boobs pls', 'pic bhejo', 'Fuuuck', 'wanna sext?'])
      expect(isExplicit(t), t).toBe(true);
  });
  it('leaves ordinary messages alone', () => {
    for (const t of ['hi, how are you?', 'I live in Sussex', 'peacock dance', 'Dickens is great', 'cumin in my curry', 'the analysis', 'essex', 'class 12 maths', 'bang on time', 'ghand', 'gandhi ji'])
      expect(isExplicit(t), t).toBe(false);
  });
});
