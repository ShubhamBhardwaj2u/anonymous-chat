/**
 * Optional "about you" a user shows to strangers: gender and country.
 * Both are self-declared and may be empty ("prefer not to say").
 * Phase B uses them for matching preferences and supply/demand stats.
 */
export const GENDERS = ['f', 'm', 'x'] as const; // woman, man, other
export type Gender = (typeof GENDERS)[number] | '';

export interface Profile {
  gender: Gender;
  country: string; // ISO 3166-1 alpha-2, e.g. "IN", or ''
  /** Who they'd like to meet ('' = anyone). Soft: relaxed after PREF_STRICT_SECONDS. */
  want: Gender;
  /** Never relax the preference. Only women may set it ("women only" / "men only" safety option). */
  only: boolean;
  /** Safe mode: explicit messages from strangers are hidden. On by default for women (set by the browser). */
  safe: boolean;
}

const regionNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });

/** True for a real two-letter region code (EU, UN and other non-countries are refused). */
export function isCountry(code: string): boolean {
  if (!/^[A-Z]{2}$/.test(code) || ['EU', 'EZ', 'UN', 'QO', 'XA', 'XB', 'ZZ'].includes(code)) return false;
  return regionNames.of(code) !== undefined;
}

/** Never fails: anything invalid becomes "not said". */
export function parseProfile(raw: unknown): Profile {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { gender?: unknown; country?: unknown; want?: unknown; only?: unknown; safe?: unknown };
  const gender = asGender(r.gender);
  const want = asGender(r.want);
  const c = typeof r.country === 'string' ? r.country.trim().toUpperCase() : '';
  return { gender, country: isCountry(c) ? c : '', want, only: r.only === true && gender === 'f' && want !== '', safe: r.safe === true };
}

function asGender(v: unknown): Gender {
  return typeof v === 'string' && (GENDERS as readonly string[]).includes(v) ? (v as Gender) : '';
}
