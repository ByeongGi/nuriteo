import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { Signals } from "../../process-runtime/src/signals.ts";

import type { Loop } from "./loop.ts";

const SIG = SYSCALL_FLAGS.signal;
const LAST_SIGNAL = 31;
/** Signals node.cc's PlatformInit leaves ignored; every other one it resets to the default. */
const IGNORED_BY_NODE = new Set<number>([SIG.SIGPIPE, SIG.SIGXFSZ]);

export type SignalListener = (signal: number) => void;

/**
 * libuv's signal multiplexing: one kernel handler per signal number, however many handles listen.
 * The kernel handler only records the signal and queues a loop task, so listeners run between
 * callbacks as uv_signal_t's do, never inside the syscall the signal interrupted. Signals that
 * arrive together are dispatched lowest number first, the order Linux delivers them in and libuv
 * reads them from its signal pipe; the runtime runs the handlers of one burst in reverse. They
 * run after the callbacks of the descriptors that were ready when the signal came, as libuv's do.
 */
export class SignalRouter {
  readonly #signals: Signals;
  readonly #loop: Loop;
  readonly #listeners = new Map<number, Set<SignalListener>>();
  readonly #arrived = new Set<number>();

  constructor(signals: Signals, loop: Loop) {
    this.#signals = signals;
    this.#loop = loop;
  }

  /** node.cc's PlatformInit: every catchable signal back to its default, SIGPIPE and SIGXFSZ ignored. */
  resetAll(): void {
    for (let signal = 1; signal <= LAST_SIGNAL; signal += 1) {
      if (signal !== SIG.SIGKILL && signal !== SIG.SIGSTOP) this.#restore(signal);
    }
  }

  /** Adds a listener; throws the kernel's `SyscallError` (EINVAL for SIGKILL and SIGSTOP). */
  listen(signal: number, listener: SignalListener): void {
    const existing = this.#listeners.get(signal);
    if (existing !== undefined) {
      existing.add(listener);
      return;
    }
    this.#signals.handle(signal, () => this.#arrive(signal), { restart: true });
    this.#listeners.set(signal, new Set([listener]));
  }

  unlisten(signal: number, listener: SignalListener): void {
    const listeners = this.#listeners.get(signal);
    if (listeners === undefined || !listeners.delete(listener) || listeners.size > 0) return;
    this.#listeners.delete(signal);
    this.#restore(signal);
  }

  #arrive(signal: number): void {
    if (this.#arrived.size === 0) this.#loop.postAfterIo(() => this.#dispatch());
    this.#arrived.add(signal);
  }

  #dispatch(): void {
    const arrived = [...this.#arrived].sort((a, b) => a - b);
    this.#arrived.clear();
    for (const signal of arrived) {
      for (const listener of [...(this.#listeners.get(signal) ?? [])]) listener(signal);
    }
  }

  #restore(signal: number): void {
    if (IGNORED_BY_NODE.has(signal)) this.#signals.ignore(signal);
    else this.#signals.reset(signal);
  }
}
