import { copyResult, isPending, publish, takeResponse } from "./client-slot.ts";
import type { CallResult, Decode } from "./client-slot.ts";
import type { FrameArg } from "./frame.ts";
import { CHANNEL_WORD, SLOT_STATE } from "./layout.ts";
import type { Channel } from "./layout.ts";

/**
 * Polls of the slot state before a client falls back to `Atomics.wait`. P1 (design 7.2, Chrome,
 * 256-byte frames) found 1,000 to 2,000 right: at or below 200 the round trip collapses to the
 * 6 µs wait-only cost, and 10,000 or more only burns CPU.
 */
export const SYNC_SPIN_BUDGET = 2000;

export type SignalHandler = (signal: number) => void;

export type SyncClientOptions = {
  readonly onSignal?: SignalHandler;
  readonly spinBudget?: number;
};

/** Blocking syscalls on the `sync` slot, for process workers. Never times out. */
export class SyncClient {
  readonly channel: Channel;
  readonly #onSignal: SignalHandler | undefined;
  readonly #spinBudget: number;
  #inSignalHandler = false;

  constructor(channel: Channel, options: SyncClientOptions = {}) {
    this.channel = channel;
    this.#onSignal = options.onSignal;
    this.#spinBudget = options.spinBudget ?? SYNC_SPIN_BUDGET;
  }

  call(nr: number, args: readonly FrameArg[]): CallResult {
    return this.invoke(nr, args, copyResult);
  }

  /** Like `call`, but reads the reply in place with `decode` instead of copying it. */
  invoke<T>(nr: number, args: readonly FrameArg[], decode: Decode<T>): T {
    const { channel } = this;
    this.#deliverSignal();
    const call = publish(channel, channel.slots.sync, nr, args);
    for (let spin = 0; spin < this.#spinBudget && isPending(channel, call); spin += 1);
    const { words } = channel;
    const index = call.slot.stateIndex;
    while (Atomics.load(words, index) === SLOT_STATE.request) {
      Atomics.wait(words, index, SLOT_STATE.request);
    }
    try {
      return takeResponse(channel, call, decode);
    } finally {
      this.#deliverSignal();
    }
  }

  #deliverSignal(): void {
    if (this.#onSignal === undefined || this.#inSignalHandler) return;
    const signal = Atomics.load(this.channel.words, CHANNEL_WORD.signal);
    if (signal === 0) return;
    this.#inSignalHandler = true;
    try {
      this.#onSignal(signal);
    } finally {
      this.#inSignalHandler = false;
    }
  }
}
