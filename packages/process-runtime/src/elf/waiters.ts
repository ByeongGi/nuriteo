/**
 * Who waits on which futex. A futex is a word of memory every waiter has, so the waiting is the
 * engine's and the kernel is not asked; but `Atomics.wait` on the word itself knows only of the
 * waiters asleep at that moment. A waiter here stops now and then to see whether a signal came,
 * and one that is woken for that must not be missed, nor counted, nor wake for a wake that was
 * another's. So each waiter has an entry in a table in memory all of them share, and sleeps on
 * the entry: a wake picks entries, the one that waited longest first, and says so in each.
 *
 * No lock is held: a process that ends with one would stop every other. An entry is taken and
 * given back by its `state`, whose upper bits count its uses, so that what was read of an entry
 * is not mistaken for what the next waiter wrote there.
 *
 * The table is a process's own (`Space`), or for the memory processes share in the arena
 * (`Window`). There a process can be killed while it waits, and its entry stays: a wake that
 * finds nobody asleep on one asks the kernel whether that thread is still there.
 */

import { ERRNO } from "../../../protocol/src/syscall-abi.ts";

/** Words of the table before the entries: how many entries were ever used, and the last ticket. */
const HIGH = 0;
const TICKET = 1;
const ENTRIES = 2;
/** Words of an entry: its state, the futex, the bits it waits for, its turn and its thread. */
const STATE = 0;
const KEY = 1;
const BITS = 2;
const TURN = 3;
const TASK = 4;
const ENTRY = 5;

/** The low bits of a state; the use of the entry is above them. */
const FREE = 0;
/** Being written, by its waiter at first or by a wake that moves it to another futex. */
const HELD = 1;
const WAITING = 2;
const WOKEN = 3;
const KIND = 3;
const USE = 4;

/** What `FUTEX_WAIT` waits for and `FUTEX_WAKE` wakes: every bit. */
export const ANY_BIT = -1;

/**
 * In the key of who waits to own a futex of the kind that lends its priority
 * (`FUTEX_LOCK_PI`): a wake that is not of that kind does not find it, but is told.
 */
export const PI = 2;

/** The words `entries` entries need. */
export const waitersSize = (entries: number): number => ENTRIES + entries * ENTRY;

/** An entry taken: where it is, and its state while it waits. */
export type Wait = { readonly waiters: Waiters; readonly at: number; readonly state: number };

export class Waiters {
  readonly #words: () => Int32Array;
  readonly #base: number;
  readonly #entries: number;
  readonly #lives: ((task: number) => boolean) | undefined;
  #last = 0;

  /**
   * The table at `base` of `words`, which may be another array each time as memory grows.
   * `lives` says whether a thread is still there, for a table that outlives its waiters.
   */
  constructor(words: () => Int32Array, base: number, size: number, lives?: (task: number) => boolean) {
    this.#words = words;
    this.#base = base + ENTRIES;
    this.#entries = Math.floor((size - ENTRIES) / ENTRY);
    this.#lives = lives;
  }

  /**
   * Starts to wait on the futex `key`. The caller looks at the futex after this: a wake for a
   * change it does not see yet finds the entry. Undefined when the table is full.
   */
  enter(key: number, bits: number, task: number): Wait | undefined {
    return this.#take(key, bits, task) ?? (this.#reap() ? this.#take(key, bits, task) : undefined);
  }

  #take(key: number, bits: number, task: number): Wait | undefined {
    const words = this.#words();
    // The entry this thread had last is most often free, and no other thread is after it.
    for (let tried = 0, index = this.#last; tried <= this.#entries; tried += 1, index = tried - 1) {
      const at = this.#base + index * ENTRY;
      const old = Atomics.load(words, at + STATE);
      if ((old & KIND) !== FREE) continue;
      const held = (old + USE) | HELD;
      if (Atomics.compareExchange(words, at + STATE, old, held) !== old) continue;
      this.#last = index;
      // Nobody reads these before the state says that somebody waits.
      words[at + KEY] = key;
      words[at + BITS] = bits;
      words[at + TASK] = task;
      words[at + TURN] = this.#ticket(words);
      const high = this.#base - ENTRIES + HIGH;
      for (let used = Atomics.load(words, high); used <= index; used = Atomics.load(words, high)) {
        Atomics.compareExchange(words, high, used, index + 1);
      }
      const state = (held & ~KIND) | WAITING;
      Atomics.store(words, at + STATE, state);
      return { waiters: this, at, state };
    }
    return undefined;
  }

  #ticket(words: Int32Array): number {
    return Atomics.add(words, this.#base - ENTRIES + TICKET, 1);
  }

  /** Whether a wake picked the entry. */
  woken({ at, state }: Wait): boolean {
    return Atomics.load(this.#words(), at + STATE) === ((state & ~KIND) | WOKEN);
  }

  /** Sleeps until a wake picks the entry, for `ms` at most. */
  sleep({ at, state }: Wait, ms: number): void {
    Atomics.wait(this.#words(), at + STATE, state, ms);
  }

  /** Gives the entry back if a wake picked it. */
  done({ at, state }: Wait): boolean {
    const words = this.#words();
    if (Atomics.load(words, at + STATE) !== ((state & ~KIND) | WOKEN)) return false;
    Atomics.store(words, at + STATE, state & ~KIND);
    return true;
  }

  /** Stops waiting and gives the entry back; whether a wake had picked it. */
  leave({ at, state }: Wait): boolean {
    const words = this.#words();
    const free = state & ~KIND;
    for (;;) {
      const old = Atomics.compareExchange(words, at + STATE, state, free);
      if (old === state) return false;
      // One that is being moved to another futex is not for long.
      if ((old & KIND) === HELD) continue;
      Atomics.store(words, at + STATE, free);
      return true;
    }
  }

  /** Whether anybody waits on `key`. */
  waits(key: number): boolean {
    return this.#waiting(key, ANY_BIT).length > 0;
  }

  /** The keys on which somebody waits to own the futex, `PI` among their bits. */
  owning(): number[] {
    const words = this.#words();
    const found = new Set<number>();
    const high = Atomics.load(words, this.#base - ENTRIES + HIGH);
    for (let index = 0; index < high; index += 1) {
      const at = this.#base + index * ENTRY;
      const key = Atomics.load(words, at + KEY);
      if ((Atomics.load(words, at + STATE) & KIND) === WAITING && (key & PI) !== 0) found.add(key);
    }
    return [...found];
  }

  /**
   * Wakes at most `count` of those that wait on `key` for one of `bits`; returns how many, or
   * `EINVAL` negated when who waits there waits to own it.
   */
  wake(key: number, count: number, bits = ANY_BIT): number {
    let woken = 0;
    // What the caller wrote to the futex is seen by who enters after this.
    this.#ticket(this.#words());
    if (count === 1) {
      // One that is gone by the time it is picked leaves the turn to the next.
      for (let next = this.#next(key, bits); next !== undefined; next = this.#next(key, bits)) {
        if (this.#wakeOne(next.at, next.state)) return 1;
      }
      return this.#owned(key) ? -ERRNO.EINVAL : 0;
    }
    for (const { at, state } of this.#waiting(key, bits)) {
      if (woken >= count) break;
      if (this.#wakeOne(at, state)) woken += 1;
    }
    return woken === 0 && this.#owned(key) ? -ERRNO.EINVAL : woken;
  }

  /** Whether who waits on `key`, asked for as one of the other kind, waits to own the futex. */
  #owned(key: number): boolean {
    return (key & PI) === 0 && this.waits(key | PI);
  }

  /** Who waited longest on `key` for one of `bits`. */
  #next(key: number, bits: number): { readonly at: number; readonly state: number } | undefined {
    const words = this.#words();
    const end = this.#base + Atomics.load(words, this.#base - ENTRIES + HIGH) * ENTRY;
    let found = -1;
    let foundState = 0;
    let foundTurn = 0;
    for (let at = this.#base; at < end; at += ENTRY) {
      const state = Atomics.load(words, at + STATE);
      if ((state & KIND) !== WAITING || words[at + KEY] !== key) continue;
      if (((words[at + BITS] ?? 0) & bits) === 0) continue;
      const turn = words[at + TURN] ?? 0;
      if (found >= 0 && ((turn - foundTurn) | 0) >= 0) continue;
      found = at;
      foundState = state;
      foundTurn = turn;
    }
    return found < 0 ? undefined : { at: found, state: foundState };
  }

  /**
   * Moves at most `count` of those that wait on `from` to `to`, behind who waits there; returns
   * how many, or `EINVAL` negated when who waits there waits to own it.
   */
  move(from: number, to: number, count: number): number {
    const words = this.#words();
    let moved = 0;
    for (const { at, state } of this.#waiting(from, ANY_BIT)) {
      if (moved >= count) break;
      if (Atomics.compareExchange(words, at + STATE, state, (state & ~KIND) | HELD) !== state) continue;
      Atomics.store(words, at + KEY, to);
      Atomics.store(words, at + TURN, this.#ticket(words));
      Atomics.store(words, at + STATE, state);
      moved += 1;
    }
    return moved === 0 && count > 0 && this.#owned(from) ? -ERRNO.EINVAL : moved;
  }

  #waiting(key: number, bits: number): { readonly at: number; readonly state: number; readonly turn: number }[] {
    const words = this.#words();
    const found: { at: number; state: number; turn: number }[] = [];
    const high = Atomics.load(words, this.#base - ENTRIES + HIGH);
    for (let index = 0; index < high; index += 1) {
      const at = this.#base + index * ENTRY;
      const state = Atomics.load(words, at + STATE);
      if ((state & KIND) !== WAITING || Atomics.load(words, at + KEY) !== key) continue;
      if ((Atomics.load(words, at + BITS) & bits) === 0) continue;
      found.push({ at, state, turn: Atomics.load(words, at + TURN) });
    }
    // The tickets go round: what counts is how far apart two are.
    return found.length > 1 ? found.sort((one, other) => (one.turn - other.turn) | 0) : found;
  }

  #wakeOne(at: number, state: number): boolean {
    const words = this.#words();
    const task = Atomics.load(words, at + TASK);
    const woken = (state & ~KIND) | WOKEN;
    if (Atomics.compareExchange(words, at + STATE, state, woken) !== state) return false;
    if (Atomics.notify(words, at + STATE, 1) > 0 || this.#lives === undefined || this.#lives(task)) return true;
    Atomics.compareExchange(words, at + STATE, woken, state & ~KIND);
    return false;
  }

  /** Gives back the entries of threads that are gone; whether there were any. */
  #reap(): boolean {
    if (this.#lives === undefined) return false;
    const words = this.#words();
    let reaped = false;
    for (let index = 0; index < this.#entries; index += 1) {
      const at = this.#base + index * ENTRY + STATE;
      const state = Atomics.load(words, at);
      if ((state & KIND) === FREE || this.#lives(Atomics.load(words, at - STATE + TASK))) continue;
      if (Atomics.compareExchange(words, at, state, state & ~KIND) === state) reaped = true;
    }
    return reaped;
  }
}
