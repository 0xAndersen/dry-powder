// A small, fast, fully deterministic PRNG so every result is reproducible from its seed. No crypto, no Math.random.
//
// splitmix64 seeds a xoshiro256** stream; the float generators (normal, Student-t, exponential) are standard
// transforms on it. The same seed always yields the same path, so a result in results.json can be regenerated.

const MASK64 = (1n << 64n) - 1n;

function splitmix64(seed) {
  let s = BigInt.asUintN(64, seed);
  return () => {
    s = (s + 0x9e3779b97f4a7c15n) & MASK64;
    let z = s;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
    return z ^ (z >> 31n);
  };
}

const rotl = (x, k) => ((x << k) | (x >> (64n - k))) & MASK64;

/** FNV-1a-style hash of a string to a 64-bit bigint, so a label can seed a stream. */
function hashString(s) {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < s.length; i += 1) {
    h ^= BigInt(s.charCodeAt(i));
    h = (h * 0x100000001b3n) & MASK64;
  }
  return h;
}

/** A seeded PRNG. `seed` is any integer (number or bigint) or a string label; the same seed gives the same stream. */
export function makeRng(seed) {
  const seedInt = typeof seed === "string" ? hashString(seed) : BigInt(seed);
  const sm = splitmix64(seedInt ^ 0xd1b54a32d192ed03n);
  let s0 = sm(), s1 = sm(), s2 = sm(), s3 = sm();
  function next() {
    const result = (rotl((s1 * 5n) & MASK64, 7n) * 9n) & MASK64;
    const t = (s1 << 17n) & MASK64;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl(s3, 45n);
    return result;
  }
  // 53-bit uniform in [0, 1).
  const uniform = () => Number(next() >> 11n) / 2 ** 53;
  let spare = null;
  function normal() {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return v;
    }
    // Box-Muller; guard against log(0).
    let u1 = uniform();
    const u2 = uniform();
    if (u1 < 1e-300) u1 = 1e-300;
    const r = Math.sqrt(-2 * Math.log(u1));
    spare = r * Math.sin(2 * Math.PI * u2);
    return r * Math.cos(2 * Math.PI * u2);
  }
  return {
    uniform,
    normal,
    /** Standard normal scaled to mean 0, unit variance. */
    /** Exponential(1). */
    exponential: () => {
      let u = uniform();
      if (u < 1e-300) u = 1e-300;
      return -Math.log(u);
    },
    /** Chi-squared with k degrees of freedom (sum of k squared normals; k small here). */
    chi2(k) {
      let s = 0;
      for (let i = 0; i < k; i += 1) {
        const n = normal();
        s += n * n;
      }
      return s;
    },
    /**
     * Student-t with `nu` degrees of freedom, standardised to unit variance (so it is a drop-in for a normal
     * shock but with heavy tails). For nu > 2 the raw t has variance nu/(nu-2); dividing by its sd gives unit
     * variance. nu is drawn with the Bailey polar method via a normal over sqrt(chi2/nu).
     */
    studentT(nu) {
      const z = normal();
      const c = this.chi2(nu) / nu;
      const t = z / Math.sqrt(c);
      return nu > 2 ? t / Math.sqrt(nu / (nu - 2)) : t;
    },
    /** A fresh independent sub-stream, for a venue's own noise or a bot's own choices. */
    fork: (salt) => makeRng((seedInt ^ (BigInt(salt) * 0x100000001b3n)) & MASK64),
    /** Uniform integer in [0, n). */
    int: (n) => Math.floor(uniform() * n),
    pick(list) {
      return list[Math.floor(uniform() * list.length)];
    },
  };
}
