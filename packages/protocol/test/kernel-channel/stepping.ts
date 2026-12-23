// Lock-step control of the atomic operations of one thread, for doorbell-interleaving.test.ts.
// While enabled, every Atomics operation on a registered buffer first stops at a turnstile and
// runs only when the coordinator grants it, so the coordinator decides the global order of the
// kernel's and the client's atomic steps on the memory they share.

/** Words per actor in the control buffer. */
export const ACTOR_WORDS = 8;

export const ACTOR_WORD = Object.freeze({
  /** Bumped on every state change, so the coordinator can wait for the next one. */
  seq: 0,
  state: 1,
  grant: 2,
  /** The value the actor's last asynchronous `waitAsync` compares against. */
  waitValue: 3,
  /** Waiters the actor's last `notify` woke. */
  woke: 4,
  /** Index in `STEPPED_OPERATIONS` of the operation waiting at the turnstile. */
  operation: 5,
  /** The word it operates on: `buffer id * TARGET_STRIDE + index`. */
  target: 6
});

export const TARGET_STRIDE = 1 << 16;

/** The buffers both actors step: the shared doorbell and the client's channel. */
export const BUFFER_ID = Object.freeze({ doorbell: 1, subject: 2 });

export const ACTOR_STATE = Object.freeze({
  running: 0,
  /** Stopped at the turnstile before an atomic operation. */
  ready: 1,
  /** Returned to its event loop from an `Atomics.waitAsync` that did not resolve at once. */
  asleep: 2,
  done: 3
});

export const STEPPED_OPERATIONS = Object.freeze([
  "load",
  "store",
  "add",
  "or",
  "exchange",
  "compareExchange",
  "notify",
  "waitAsync"
] as const);
export type SteppedOperation = (typeof STEPPED_OPERATIONS)[number];

/** Two steps of different actors commute unless they touch one word and one of them changes it or wakes its waiters. */
export function dependent(
  a: { readonly operation: SteppedOperation; readonly target: number },
  b: { readonly operation: SteppedOperation; readonly target: number }
): boolean {
  const reads = (operation: SteppedOperation) => operation === "load" || operation === "waitAsync";
  return a.target === b.target && !(reads(a.operation) && reads(b.operation));
}

export type Stepping = {
  /** Steps operations on `buffer`, named `id` (1 or more) in the target word, in place of the buffer that had `id`. */
  register(buffer: SharedArrayBuffer, id: number): void;
  enable(): void;
  disable(): void;
  /** Reports that the actor finished its scripted work. */
  finish(): void;
};

/** Installs the turnstile on this thread's `Atomics`; actor `index` owns its words of `control`. */
export function stepAtomics(control: Int32Array, index: number): Stepping {
  const real = {
    load: Atomics.load,
    store: Atomics.store,
    add: Atomics.add,
    or: Atomics.or,
    exchange: Atomics.exchange,
    compareExchange: Atomics.compareExchange,
    notify: Atomics.notify,
    wait: Atomics.wait,
    waitAsync: Atomics.waitAsync
  };
  const base = index * ACTOR_WORDS;
  const ids = new Map<ArrayBufferLike, number>();
  let enabled = false;

  const publish = (state: number): void => {
    real.store(control, base + ACTOR_WORD.state, state);
    real.add(control, base + ACTOR_WORD.seq, 1);
    real.notify(control, base + ACTOR_WORD.seq);
  };
  const turnstile = (operation: SteppedOperation, words: Int32Array, at: number): boolean => {
    const id = ids.get(words.buffer);
    if (!enabled || id === undefined) return false;
    real.store(control, base + ACTOR_WORD.operation, STEPPED_OPERATIONS.indexOf(operation));
    real.store(control, base + ACTOR_WORD.target, id * TARGET_STRIDE + at);
    publish(ACTOR_STATE.ready);
    while (real.load(control, base + ACTOR_WORD.grant) === 0) real.wait(control, base + ACTOR_WORD.grant, 0);
    real.store(control, base + ACTOR_WORD.grant, 0);
    real.store(control, base + ACTOR_WORD.state, ACTOR_STATE.running);
    return true;
  };
  // The channel code uses only Int32Array words.
  Object.assign(Atomics, {
    load: (words: Int32Array, at: number) => (turnstile("load", words, at), real.load(words, at)),
    store: (words: Int32Array, at: number, value: number) => (
      turnstile("store", words, at),
      real.store(words, at, value)
    ),
    add: (words: Int32Array, at: number, value: number) => (turnstile("add", words, at), real.add(words, at, value)),
    or: (words: Int32Array, at: number, value: number) => (turnstile("or", words, at), real.or(words, at, value)),
    exchange: (words: Int32Array, at: number, value: number) => (
      turnstile("exchange", words, at),
      real.exchange(words, at, value)
    ),
    compareExchange: (words: Int32Array, at: number, expected: number, replacement: number) => (
      turnstile("compareExchange", words, at),
      real.compareExchange(words, at, expected, replacement)
    ),
    notify: (words: Int32Array, at: number, count?: number): number => {
      const isStepped = turnstile("notify", words, at);
      const woke = real.notify(words, at, count);
      if (isStepped) real.store(control, base + ACTOR_WORD.woke, woke);
      return woke;
    },
    waitAsync: (words: Int32Array, at: number, value: number, timeout?: number) => {
      const isStepped = turnstile("waitAsync", words, at);
      const waited = real.waitAsync(words, at, value, timeout);
      if (isStepped && waited.async) {
        real.store(control, base + ACTOR_WORD.waitValue, value);
        publish(ACTOR_STATE.asleep);
      }
      return waited;
    }
  });

  return {
    register: (buffer, id) => {
      for (const [old, oldId] of ids) if (oldId === id) ids.delete(old);
      ids.set(buffer, id);
    },
    enable: () => {
      enabled = true;
    },
    disable: () => {
      enabled = false;
    },
    finish: () => {
      enabled = false;
      publish(ACTOR_STATE.done);
    }
  };
}
