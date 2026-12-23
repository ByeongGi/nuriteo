import { CHANNEL_WORD } from "../../protocol/src/kernel-channel/layout.ts";
import { SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { Siginfo, Sys, TakenSignal } from "../../protocol/src/sys/index.ts";

const SIG = SYSCALL_FLAGS.signal;

/** A JS signal handler. It runs on the process's thread between syscalls, with the handler's mask applied. */
export type SignalHandler = (signal: number, info: Siginfo) => void;

export type HandlerOptions = {
  /** `SA_RESTART`: a blocked call the handler interrupted resumes instead of failing with `EINTR`. */
  readonly restart?: boolean;
  /** `SA_RESETHAND`: the disposition returns to `SIG_DFL` once the handler is taken. */
  readonly once?: boolean;
  /** `SA_NODEFER`: the signal stays unblocked while its handler runs. */
  readonly nodefer?: boolean;
  /** Signals blocked while the handler runs, besides the signal itself. */
  readonly mask?: bigint;
};

const SIG_DFL = 0n;
const SIG_IGN = 1n;
/** Handler tokens start above `SIG_DFL` and `SIG_IGN`; the kernel hands them back from `nuriteo_sigtake`. */
const FIRST_TOKEN = 0x1000n;
const SIGSET_SIZE = 8;

type Taken = { readonly signal: number; readonly taken: TakenSignal };

function bits(flag: number): bigint {
  return BigInt(flag >>> 0);
}

/**
 * The runner's side of signal delivery: the kernel raises the channel's signal word when a
 * handler must run, and `deliver` takes every such signal, runs the handlers, and restores masks.
 * Default actions (terminate, stop, continue) are the kernel's.
 */
export class Signals {
  readonly #sys: Sys;
  readonly #words: Int32Array;
  readonly #handlers = new Map<bigint, SignalHandler>();
  #nextToken = FIRST_TOKEN;

  /** `sys` must not deliver signals itself, or taking one would recurse. */
  constructor(sys: Sys, words: Int32Array) {
    this.#sys = sys;
    this.#words = words;
  }

  get pending(): boolean {
    return Atomics.load(this.#words, CHANNEL_WORD.signal) !== 0;
  }

  /** Waits until the kernel raises the signal word; resolves at once when it is raised. */
  async raised(): Promise<void> {
    const waited = Atomics.waitAsync(this.#words, CHANNEL_WORD.signal, 0);
    if (waited.async) await waited.value;
  }

  handle(signal: number, handler: SignalHandler, options: HandlerOptions = {}): void {
    const token = this.#nextToken;
    this.#nextToken += 1n;
    this.#handlers.set(token, handler);
    const flags =
      bits(SIG.SA_SIGINFO) |
      (options.restart === true ? bits(SIG.SA_RESTART) : 0n) |
      (options.once === true ? bits(SIG.SA_RESETHAND) : 0n) |
      (options.nodefer === true ? bits(SIG.SA_NODEFER) : 0n);
    this.#sys.rt_sigaction(
      signal,
      { sa_handler: token, sa_flags: flags, sa_restorer: 0n, sa_mask: options.mask ?? 0n },
      SIGSET_SIZE
    );
  }

  ignore(signal: number): void {
    this.#sys.rt_sigaction(signal, { sa_handler: SIG_IGN, sa_flags: 0n, sa_restorer: 0n, sa_mask: 0n }, SIGSET_SIZE);
  }

  reset(signal: number): void {
    this.#sys.rt_sigaction(signal, { sa_handler: SIG_DFL, sa_flags: 0n, sa_restorer: 0n, sa_mask: 0n }, SIGSET_SIZE);
  }

  /**
   * Runs the handlers of every signal the kernel has for this task; returns how many ran. Each
   * take applies its handler's mask, so handlers run in reverse order of taking, as nested
   * frames would, and each restores the mask its take replaced.
   */
  deliver(): number {
    let ran = 0;
    while (this.pending) {
      const batch = this.#takeAll();
      if (batch.length === 0) return ran;
      for (const { signal, taken } of batch.reverse()) {
        try {
          this.#handlers.get(taken.handler)?.(signal, taken.info);
        } finally {
          this.#sys.rt_sigprocmask(SIG.SIG_SETMASK, taken.mask);
        }
        ran += 1;
      }
    }
    return ran;
  }

  #takeAll(): Taken[] {
    const batch: Taken[] = [];
    for (;;) {
      const { sig, info } = this.#sys.nuriteo_sigtake();
      if (sig === 0 || info === null) return batch;
      batch.push({ signal: sig, taken: info });
    }
  }
}
