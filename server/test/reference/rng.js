// Seeded random numbers for the differential tests. Deterministic: the same seed always gives the
// same scenarios, so a failure can be replayed from the seed printed in the assertion message.
// mulberry32 (public domain, Tommy Ettinger).

export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const api = {
    /** Float in [0, 1). */
    next,
    /** Integer in [min, max], both included. */
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    /** True with probability p. */
    chance: (p = 0.5) => next() < p,
    /** One element of a list. */
    pick: (list) => list[Math.floor(next() * list.length)],
    /** Decimal string in [min, max] with `dp` places (built from integers, so no float artefacts). */
    decimal: (min, max, dp = 2) => {
      const scale = 10 ** dp;
      const n = api.int(Math.round(min * scale), Math.round(max * scale));
      const sign = n < 0 ? '-' : '';
      const abs = Math.abs(n);
      const whole = Math.floor(abs / scale);
      const frac = String(abs % scale).padStart(dp, '0');
      return dp ? `${sign}${whole}.${frac}` : `${sign}${whole}`;
    },
    /** 'YYYY-MM-DD' between two dates, both included. */
    date: (from, to) => {
      const a0 = Date.parse(`${from}T00:00:00Z`) / 86400000;
      const b0 = Date.parse(`${to}T00:00:00Z`) / 86400000;
      return new Date(api.int(a0, b0) * 86400000).toISOString().slice(0, 10);
    },
  };
  return api;
}

/** Run `fn(r, seed)` for `count` consecutive seeds. */
export function scenarios(count, fn, firstSeed = 1) {
  for (let seed = firstSeed; seed < firstSeed + count; seed += 1) fn(rng(seed), seed);
}
