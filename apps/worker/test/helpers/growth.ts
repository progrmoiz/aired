import assert from "node:assert/strict";
import v8 from "node:v8";
import vm from "node:vm";

/**
 * "Stays fast on crafted input", checked by how the time grows rather than by
 * a wall-clock budget, so a busy machine (antivirus, a parallel test run, a
 * CPU-bound neighbour) slows both runs alike and the answer doesn't change.
 *
 * The function runs on inputs of size n and 4n, a few times each, interleaved,
 * keeping the fastest time of each (the run least disturbed by the machine).
 * Linear code takes about 4x as long on the big input; quadratic code about
 * 16x. It fails when the big input takes more than `maxRatio` (default 8)
 * times the small one.
 *
 * Below `floorMs` for the big input there is too little time to measure a
 * ratio, so it passes: quadratic code on these sizes takes far longer (the
 * old regexes took seconds on 200 KB). Pick `sizes` so the old code would.
 */
export type GrowthOptions = {
  /** Input sizes [small, large]; large should be 4x small. Default 32 KB and 128 KB. */
  sizes?: readonly [number, number];
  /** Fail above this time ratio (large / small). Default 8: linear is ~4, quadratic ~16. */
  maxRatio?: number;
  /** A big-input time under this always passes (too short to measure). Default 25 ms. */
  floorMs?: number;
  /** Timed runs of each size. Default 4. */
  reps?: number;
};

export const GROWTH_SIZES = [32 * 1024, 128 * 1024] as const;

// A full collection before timing, so garbage left by earlier work (a test
// file's other cases) isn't collected during, and charged to, the big run.
v8.setFlagsFromString("--expose-gc");
const collect = vm.runInNewContext("gc") as () => void;

type Times = { small: number; large: number };

/** Best-of time in ms for each size, runs interleaved; stops early once a run is clearly slow. */
async function measure<I>(build: (size: number) => I, run: (input: I) => unknown, opts: GrowthOptions, careful: boolean): Promise<Times> {
  const [n1, n2] = opts.sizes ?? GROWTH_SIZES;
  const reps = opts.reps ?? 4;
  let a = build(n1);
  await run(a); // warm up (JIT) on the small input only
  let small = Infinity;
  let large = Infinity;
  collect();
  for (let i = 0; i < reps; i++) {
    a = build(n1);
    const b = build(n2);
    if (careful) collect();
    let t = performance.now();
    await run(a);
    small = Math.min(small, performance.now() - t);
    if (careful) collect();
    t = performance.now();
    await run(b);
    large = Math.min(large, performance.now() - t);
    // Seconds on the big input: no need to measure again to know.
    if (large > 2000) break;
  }
  return { small, large };
}

function verdict(name: string, t: Times, opts: GrowthOptions): string | null {
  const floor = opts.floorMs ?? 25;
  const maxRatio = opts.maxRatio ?? 8;
  const [n1, n2] = opts.sizes ?? GROWTH_SIZES;
  if (t.large < floor) return null;
  const ratio = t.large / Math.max(t.small, 0.05);
  if (ratio <= maxRatio) return null;
  return `${name}: ${n2} bytes took ${t.large.toFixed(1)} ms, ${ratio.toFixed(1)}x the ${t.small.toFixed(1)} ms of ${n1} bytes ` +
    `(${(n2 / n1).toFixed(0)}x the input; over ${maxRatio}x means worse than linear)`;
}

/**
 * Fails if `run` grows faster than near-linear in the size of what `build`
 * makes. A suspect first measurement is taken again, collecting garbage before
 * every run, and only fails if that one agrees: quadratic code fails both.
 * `build` is called again for every run, so it may return something that can
 * be used once (a Response). Async so the same check covers awaited work.
 */
export async function assertLinear<I>(name: string, build: (size: number) => I, run: (input: I) => unknown, opts: GrowthOptions = {}): Promise<void> {
  if (verdict(name, await measure(build, run, opts, false), opts) === null) return;
  const second = verdict(name, await measure(build, run, opts, true), opts);
  assert.equal(second, null, second ?? "");
}

/** The time on each size, for calibrating a case by hand. */
export const growthTimes = <I>(build: (size: number) => I, run: (input: I) => unknown, opts: GrowthOptions = {}): Promise<Times> => measure(build, run, opts, true);

/** `unit` repeated to at least `size` characters. */
export const repeatTo = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length));

/**
 * For a check on one bounded input (a capped field, a fixed crafted string)
 * where there's no size to grow: passes as soon as one of up to `tries` runs
 * finishes under `ms`. A busy machine stretches some runs, rarely all of
 * them; the budgets these tests use are many times what linear code takes,
 * and the quadratic code they guard against took seconds on every run.
 */
export function fastEnough<T>(ms: number, fn: () => T, tries = 5): T {
  let best = Infinity;
  let out!: T;
  for (let i = 0; i < tries && best >= ms; i++) {
    const t0 = performance.now();
    out = fn();
    best = Math.min(best, performance.now() - t0);
  }
  assert.ok(best < ms, `best of ${tries} runs took ${Math.round(best)} ms (limit ${ms})`);
  return out;
}
