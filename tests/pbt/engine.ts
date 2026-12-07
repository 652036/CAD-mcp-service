/**
 * Lightweight deterministic, shrinkable Property-Based Testing (PBT) engine.
 * Zero external dependencies; deterministic Mulberry32 PRNG + shrinking to minimal counterexamples.
 */

export interface Rng {
  next(): number; // [0, 1)
  int(min: number, max: number): number;
  double(min: number, max: number): number;
  bool(): boolean;
  pick<T>(items: readonly T[]): T;
}

export function createRng(seed: number): Rng {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    double: (min, max) => min + next() * (max - min),
    bool: () => next() < 0.5,
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)],
  };
}

export interface Arbitrary<T> {
  generate(rng: Rng): T;
  shrink?(value: T): Iterable<T>;
}

export const arb = {
  constant<T>(value: T): Arbitrary<T> {
    return { generate: () => value };
  },

  constantFrom<T>(...values: T[]): Arbitrary<T> {
    return { generate: (rng) => rng.pick(values) };
  },

  bool(): Arbitrary<boolean> {
    return {
      generate: (rng) => rng.bool(),
      *shrink(v) {
        if (v) yield false;
      },
    };
  },

  integer(min = -1000, max = 1000): Arbitrary<number> {
    return {
      generate: (rng) => rng.int(min, max),
      *shrink(v) {
        const target = min <= 0 && max >= 0 ? 0 : min;
        if (v === target) return;
        yield target;
        let cur = v;
        while (Math.abs(cur - target) > 1) {
          cur = target + Math.trunc((cur - target) / 2);
          yield cur;
        }
      },
    };
  },

  double(min = -1000, max = 1000): Arbitrary<number> {
    return {
      generate: (rng) => rng.double(min, max),
      *shrink(v) {
        const target = min <= 0 && max >= 0 ? 0 : min;
        if (Math.abs(v - target) < 1e-9) return;
        yield target;
        yield target + (v - target) * 0.5;
        const rounded = Math.round(v);
        if (rounded >= min && rounded <= max && rounded !== v) yield rounded;
      },
    };
  },

  string(minLen = 0, maxLen = 16, alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_- "): Arbitrary<string> {
    return {
      generate: (rng) => {
        const len = rng.int(minLen, maxLen);
        let out = "";
        for (let i = 0; i < len; i++) out += alphabet[rng.int(0, alphabet.length - 1)];
        return out;
      },
      *shrink(s) {
        if (s.length > minLen) {
          yield s.slice(0, minLen);
          yield s.slice(0, Math.max(minLen, Math.floor(s.length / 2)));
        }
      },
    };
  },

  unicodeString(minLen = 1, maxLen = 12): Arbitrary<string> {
    const chars = [
      ..."abcXYZ0123_- &<>\"'",
      "测", "试", "点", "甲", "乙", "图", "层", "主", "轴", "剖", "面", "α", "β", "Ø",
    ];
    return {
      generate: (rng) => {
        const len = rng.int(minLen, maxLen);
        let out = "";
        for (let i = 0; i < len; i++) out += rng.pick(chars);
        return out;
      },
      *shrink(s) {
        if (s.length > minLen) yield s.slice(0, minLen);
      },
    };
  },

  array<T>(elem: Arbitrary<T>, minLen = 0, maxLen = 10): Arbitrary<T[]> {
    return {
      generate: (rng) => {
        const len = rng.int(minLen, maxLen);
        const out: T[] = [];
        for (let i = 0; i < len; i++) out.push(elem.generate(rng));
        return out;
      },
      *shrink(arr) {
        if (arr.length > minLen) {
          yield arr.slice(0, minLen);
          yield arr.slice(0, arr.length - 1);
          yield arr.slice(1);
        }
        if (elem.shrink) {
          for (let i = 0; i < Math.min(arr.length, 4); i++) {
            for (const shrunk of elem.shrink(arr[i])) {
              const copy = arr.slice();
              copy[i] = shrunk;
              yield copy;
            }
          }
        }
      },
    };
  },

  record<S extends Record<string, Arbitrary<any>>>(
    spec: S,
  ): Arbitrary<{ [K in keyof S]: S[K] extends Arbitrary<infer U> ? U : never }> {
    const keys = Object.keys(spec) as Array<keyof S>;
    return {
      generate: (rng) => {
        const out: Record<string, unknown> = {};
        for (const k of keys) out[k as string] = spec[k].generate(rng);
        return out as any;
      },
      *shrink(val) {
        for (const k of keys) {
          const s = spec[k].shrink;
          if (!s) continue;
          for (const sv of s(val[k])) {
            yield { ...val, [k]: sv };
          }
        }
      },
    };
  },

  oneOf<T>(...arbs: Arbitrary<T>[]): Arbitrary<T> {
    return { generate: (rng) => rng.pick(arbs).generate(rng) };
  },

  map<A, B>(a: Arbitrary<A>, fn: (x: A) => B): Arbitrary<B> {
    return { generate: (rng) => fn(a.generate(rng)) };
  },
};

export interface PropertyOptions {
  runs?: number;
  seed?: number;
  maxShrinks?: number;
}

export function forAll<T>(
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => void | boolean,
  opts: PropertyOptions = {},
): void {
  const runs = opts.runs ?? 50;
  const seed = opts.seed ?? 20261207;
  const maxShrinks = opts.maxShrinks ?? 40;
  const rng = createRng(seed);

  const runOne = (v: T): unknown => {
    try {
      const res = predicate(v);
      if (res === false) return new Error("Property returned false");
      return null;
    } catch (err) {
      return err;
    }
  };

  for (let i = 0; i < runs; i++) {
    const sample = arbitrary.generate(rng);
    let failErr = runOne(sample);
    if (failErr !== null) {
      let best = sample;
      let shrinks = 0;
      if (arbitrary.shrink) {
        let improved = true;
        while (improved && shrinks < maxShrinks) {
          improved = false;
          for (const candidate of arbitrary.shrink(best)) {
            shrinks++;
            const err = runOne(candidate);
            if (err !== null) {
              best = candidate;
              failErr = err;
              improved = true;
              break;
            }
            if (shrinks >= maxShrinks) break;
          }
        }
      }
      const msg = failErr instanceof Error ? failErr.message : String(failErr);
      throw new Error(
        `Property failed after ${i + 1} runs (seed=${seed}, shrinks=${shrinks}).\nMinimal counterexample: ${JSON.stringify(best)}\nReason: ${msg}`,
      );
    }
  }
}

export async function forAllAsync<T>(
  arbitrary: Arbitrary<T>,
  predicate: (value: T) => Promise<void | boolean>,
  opts: PropertyOptions = {},
): Promise<void> {
  const runs = opts.runs ?? 25;
  const seed = opts.seed ?? 20261207;
  const rng = createRng(seed);

  for (let i = 0; i < runs; i++) {
    const sample = arbitrary.generate(rng);
    try {
      const res = await predicate(sample);
      if (res === false) {
        throw new Error("Async property returned false");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Async property failed after ${i + 1} runs (seed=${seed}).\nCounterexample: ${JSON.stringify(sample)}\nReason: ${msg}`,
      );
    }
  }
}
