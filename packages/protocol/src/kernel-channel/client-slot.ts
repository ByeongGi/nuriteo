import { FrameError,KernelDiedError, SyscallError } from "./errors.ts";
import { copyOutputs, encodeRequestInto, readRet } from "./frame.ts";
import type { EncodedFrame, FrameArg } from "./frame.ts";
import { CHANNEL_WORD, ringDoorbell, SLOT_STATE } from "./layout.ts";
import type { Channel, Slot } from "./layout.ts";

export type CallResult = {
  readonly value: number;
  readonly outputs: readonly Uint8Array[];
};

export type Completion =
  | { readonly kind: "ok"; readonly result: CallResult }
  | { readonly kind: "error"; readonly error: SyscallError };

export type InFlight = {
  readonly nr: number;
  readonly slot: Slot;
  readonly encoded: EncodedFrame;
};

export function publish(channel: Channel, slot: Slot, nr: number, args: readonly FrameArg[]): InFlight {
  const state = Atomics.load(channel.words, slot.stateIndex);
  if (state === SLOT_STATE.dead || Atomics.load(channel.words, CHANNEL_WORD.fatal) !== 0) {
    throw new KernelDiedError(nr);
  }
  if (state !== SLOT_STATE.idle) {
    throw new Error(`${slot.name} slot already has a request in flight`);
  }
  let encoded: EncodedFrame;
  try {
    encoded = encodeRequestInto(slot.frame, { nr, tid: channel.task, args });
  } catch (error) {
    if (error instanceof FrameError) throw new SyscallError(nr, error.errno, error.message);
    throw error;
  }
  if (Atomics.compareExchange(channel.words, slot.stateIndex, SLOT_STATE.idle, SLOT_STATE.request) !== SLOT_STATE.idle) {
    throw new KernelDiedError(nr);
  }
  ringDoorbell(channel.bell);
  return { nr, slot, encoded };
}

export function isPending(channel: Channel, call: InFlight): boolean {
  return Atomics.load(channel.words, call.slot.stateIndex) === SLOT_STATE.request;
}

/** Call once the slot has left `request`. Returns the slot to `idle`. */
export function takeResponse(channel: Channel, call: InFlight): Completion {
  const { nr, slot, encoded } = call;
  if (Atomics.load(channel.words, slot.stateIndex) !== SLOT_STATE.response) {
    return { kind: "error", error: new KernelDiedError(nr) };
  }
  const ret = readRet(slot.frame.view);
  const outputs = ret < 0 ? [] : copyOutputs(slot.frame.bytes, encoded.outputs);
  if (Atomics.compareExchange(channel.words, slot.stateIndex, SLOT_STATE.response, SLOT_STATE.idle) !== SLOT_STATE.response) {
    return { kind: "error", error: new KernelDiedError(nr) };
  }
  if (ret < 0) return { kind: "error", error: new SyscallError(nr, -ret) };
  return { kind: "ok", result: { value: ret, outputs } };
}

export function settle(completion: Completion): CallResult {
  if (completion.kind === "error") throw completion.error;
  return completion.result;
}

export async function waitAsyncWhilePending(channel: Channel, call: InFlight): Promise<void> {
  while (isPending(channel, call)) {
    const waited = Atomics.waitAsync(channel.words, call.slot.stateIndex, SLOT_STATE.request);
    if (waited.async) await waited.value;
  }
}
