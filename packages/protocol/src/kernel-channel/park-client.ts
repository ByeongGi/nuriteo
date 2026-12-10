import { copyResult, publish, takeResponse, waitAsyncWhilePending } from "./client-slot.ts";
import type { CallResult, Decode } from "./client-slot.ts";
import type { FrameArg } from "./frame.ts";
import type { Channel } from "./layout.ts";

export class ParkClosedError extends Error {
  constructor() {
    super("park client closed");
    this.name = "ParkClosedError";
  }
}

type ParkState =
  | { readonly kind: "idle" }
  | { readonly kind: "parked"; readonly cancel: (error: ParkClosedError) => void }
  | { readonly kind: "closed" };

/**
 * One long-lived request on the `park` slot, awaited with `Atomics.waitAsync`, so the `sync` slot
 * stays free while it is outstanding. After `close` the slot is abandoned: the kernel learns of
 * the exit when the host removes the channel.
 */
export class ParkClient {
  readonly channel: Channel;
  #state: ParkState = { kind: "idle" };

  constructor(channel: Channel) {
    this.channel = channel;
  }

  get parked(): boolean {
    return this.#state.kind === "parked";
  }

  park(nr: number, args: readonly FrameArg[]): Promise<CallResult> {
    return this.invoke(nr, args, copyResult);
  }

  /** Like `park`, but reads the reply in place with `decode`. */
  async invoke<T>(nr: number, args: readonly FrameArg[], decode: Decode<T>): Promise<T> {
    if (this.#state.kind === "closed") throw new ParkClosedError();
    if (this.#state.kind === "parked") throw new Error("park slot already has a request in flight");
    const call = publish(this.channel, this.channel.slots.park, nr, args);
    const cancelled = Promise.withResolvers<never>();
    const parked: ParkState = { kind: "parked", cancel: cancelled.reject };
    this.#state = parked;
    try {
      await Promise.race([waitAsyncWhilePending(this.channel, call), cancelled.promise]);
    } finally {
      if (this.#state === parked) this.#state = { kind: "idle" };
    }
    return takeResponse(this.channel, call, decode);
  }

  close(): void {
    const state = this.#state;
    this.#state = { kind: "closed" };
    if (state.kind === "parked") state.cancel(new ParkClosedError());
  }
}
