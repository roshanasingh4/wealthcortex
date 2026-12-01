// Deterministic pseudo-random numbers for the seeder. Nothing here reads the clock.

/** mulberry32: a small 32-bit generator. Returns a function giving floats in [0, 1). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a hash of a string, used to derive independent streams from a label. */
export function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * A random stream with helpers. `child(label)` gives a stream that depends only on the seed and
 * the label, so adding draws in one part of the seeder does not shift the data of another.
 */
export function makeRng(seed) {
  const next = mulberry32(seed);
  const rng = {
    seed,
    next,
    /** Float in [a, b). */
    range: (a, b) => a + (b - a) * next(),
    /** Integer in [a, b], both included. */
    int: (a, b) => a + Math.floor(next() * (b - a + 1)),
    chance: (p) => next() < p,
    pick: (list) => list[Math.floor(next() * list.length)],
    /** Standard normal (Box-Muller). */
    normal: () => {
      const u = 1 - next();
      const v = next();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    },
    shuffle: (list) => {
      const out = [...list];
      for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(next() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
    /** `n` distinct items (or all of them when the list is shorter). */
    sample: (list, n) => rng.shuffle(list).slice(0, n),
    child: (label) => makeRng(hash(`${seed}:${label}`)),
  };
  return rng;
}
