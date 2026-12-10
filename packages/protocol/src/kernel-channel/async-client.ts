import { copyResult, publish, takeResponse, waitAsyncWhilePending } from "./client-slot.ts";
import type { CallResult, Decode } from "./client-slot.ts";
import type { FrameArg } from "./frame.ts";
import type { Channel } from "./layout.ts";
import { ParkClient } from "./park-client.ts";

/**
 * Syscalls from a thread that must not block (the main thread). Same frames and slots as the
 * process worker, awaited with `Atomics.waitAsync`; `sync` requests run one at a time in call
 * order. Never calls `Atomics.wait`.
 */
export class AsyncClient {
  readonly channel: Channel;
  readonly parkClient: ParkClient;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(channel: Channel) {
    this.channel = channel;
    this.parkClient = new ParkClient(channel);
  }

  call(nr: number, args: readonly FrameArg[]): Promise<CallResult> {
    return this.invoke(nr, args, copyResult);
  }

  /** Like `call`, but reads the reply in place with `decode` before the next queued call runs. */
  invoke<T>(nr: number, args: readonly FrameArg[], decode: Decode<T>): Promise<T> {
    const result = this.#tail.then(() => this.#run(nr, args, decode));
    this.#tail = result.catch(() => undefined);
    return result;
  }

  park(nr: number, args: readonly FrameArg[]): Promise<CallResult> {
    return this.parkClient.park(nr, args);
  }

  parkInvoke<T>(nr: number, args: readonly FrameArg[], decode: Decode<T>): Promise<T> {
    return this.parkClient.invoke(nr, args, decode);
  }

  async #run<T>(nr: number, args: readonly FrameArg[], decode: Decode<T>): Promise<T> {
    const call = publish(this.channel, this.channel.slots.sync, nr, args);
    await waitAsyncWhilePending(this.channel, call);
    return takeResponse(this.channel, call, decode);
  }
}
