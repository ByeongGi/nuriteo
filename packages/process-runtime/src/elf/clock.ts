/**
 * `CLOCK_MONOTONIC` without a call to the kernel, as the vDSO of Linux has it: runtimes read it
 * around everything they measure.
 *
 * The kernel's clock and that of this worker are one clock counted from different moments. How
 * far those are apart is learned by asking the kernel: its time was read after the worker's
 * before the call and before the worker's after it, so each reading bounds the difference from
 * both sides, and the middle of what all of them leave is taken. That is wrong by no more than
 * half of what the quickest request or the quickest answer took. Whatever carries a time to
 * another process, or ends a sleep that was to last until one, is a request and an answer
 * itself, which takes longer than that: the clock is not seen to go back.
 */
import type { Space } from "./space.ts";

/** The difference is known when the bounds are this near to each other, in nanoseconds: less than a call takes. */
const NEAR = 10_000;
/** Readings asked of the kernel at most before it is taken for known, on a machine too busy for that. */
const ASKED = 256;
/** One reading in so many is asked for after that, as the first ones may have been slow ones. */
const AGAIN = 1024;
const NANOS_PER_MS = 1e6;

export class MonotonicClock {
  readonly #space: Space;
  #reads = 0;
  #least = Number.NEGATIVE_INFINITY;
  #most = Number.POSITIVE_INFINITY;
  #ahead = 0;

  constructor(space: Space) {
    this.#space = space;
  }

  /** The time in nanoseconds; `ask` has the kernel's. */
  now(ask: () => bigint): bigint {
    const before = Math.round(performance.now() * NANOS_PER_MS);
    this.#reads += 1;
    const known = this.#most - this.#least <= NEAR || this.#reads > ASKED;
    if (known && this.#reads % AGAIN !== 0) return this.#space.noteTime(BigInt(before + this.#ahead));
    const time = ask();
    const after = Math.round(performance.now() * NANOS_PER_MS);
    this.#least = Math.max(this.#least, Number(time) - after);
    this.#most = Math.min(this.#most, Number(time) - before);
    this.#ahead = Math.round((this.#least + this.#most) / 2);
    return this.#space.noteTime(time);
  }

  /** The thread goes to another time namespace, or may have: its clock is learned anew. */
  forget(): void {
    this.#reads = 0;
    this.#least = Number.NEGATIVE_INFINITY;
    this.#most = Number.POSITIVE_INFINITY;
    this.#space.forgetTime();
  }
}
