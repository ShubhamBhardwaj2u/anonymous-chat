import { describe, expect, it } from 'vitest';
import { readResume, signResume } from '../src/core/pass.js';

const SECRET = 'test-secret-0123456789abcdef0123456789';
const DEV = 'a'.repeat(32);

describe('resume token', () => {
  it('round-trips the seat and device', () => {
    expect(readResume(signResume('Ab_-12xyz', DEV, SECRET), SECRET)).toEqual({ sid: 'Ab_-12xyz', dev: DEV });
  });

  it('refuses tampering, another secret and junk', () => {
    const t = signResume('seat1', DEV, SECRET);
    expect(readResume(t.replace('seat1', 'seat2'), SECRET)).toBeNull();
    expect(readResume(t, `${SECRET}x`)).toBeNull();
    for (const junk of [undefined, null, 42, '', 'x', 'a.b', `${'x'.repeat(300)}.sig`]) expect(readResume(junk, SECRET)).toBeNull();
  });

  it('refuses a signed token with a malformed seat or device', () => {
    expect(readResume(signResume('bad seat!', DEV, SECRET), SECRET)).toBeNull();
    expect(readResume(signResume('seat', 'not-a-device', SECRET), SECRET)).toBeNull();
    expect(readResume(signResume('a~b', DEV, SECRET), SECRET)).toBeNull();
  });
});
