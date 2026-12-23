import { ChannelClosedError, FrameError, KernelDiedError, SyscallError } from "./errors.ts";
import { encodeRequestInto, outputViews, readRet } from "./frame.ts";
import type { EncodedFrame, FrameArg } from "./frame.ts";
import { announceRequest, CHANNEL_FATAL, CHANNEL_WORD, SLOT_STATE } from "./layout.ts";
import type { Channel, Slot } from "./layout.ts";

export type CallResult = {
  readonly value: number;
  readonly outputs: readonly Uint8Array[];
};

/**
 * Reads a reply while its slot still holds it. `result.outputs` are views into the slot, valid
 * only until `decode` returns: copy any bytes that must outlive it.
 */
export type Decode<T> = (result: CallResult) => T;

/** Copies every output out of the slot, for callers that keep the whole result. */
export function copyResult(result: CallResult): CallResult {
  return { value: result.value, outputs: result.outputs.map((bytes) => bytes.slice()) };
}

export type InFlight = {
  readonly nr: number;
  readonly slot: Slot;
  readonly encoded: EncodedFrame;
};

/** The error for a call on a dead channel: the kernel closed this channel, or the kernel died. */
function ended(channel: Channel, nr: number): SyscallError {
  return Atomics.load(channel.words, CHANNEL_WORD.fatal) === CHANNEL_FATAL.closed
    ? new ChannelClosedError(nr)
    : new KernelDiedError(nr);
}

export function publish(channel: Channel, slot: Slot, nr: number, args: readonly FrameArg[]): InFlight {
  const state = Atomics.load(channel.words, slot.stateIndex);
  if (state === SLOT_STATE.dead || Atomics.load(channel.words, CHANNEL_WORD.fatal) !== 0) {
    throw ended(channel, nr);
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
  if (
    Atomics.compareExchange(channel.words, slot.stateIndex, SLOT_STATE.idle, SLOT_STATE.request) !== SLOT_STATE.idle
  ) {
    throw ended(channel, nr);
  }
  announceRequest(channel);
  return { nr, slot, encoded };
}

export function isPending(channel: Channel, call: InFlight): boolean {
  return Atomics.load(channel.words, call.slot.stateIndex) === SLOT_STATE.request;
}

/**
 * Call once the slot has left `request`. Decodes a successful reply in place, then returns the
 * slot to `idle`; the kernel never writes a slot that is not in `request`, so the views `decode`
 * sees stay stable. Throws `SyscallError` for an error reply, `ChannelClosedError` when the
 * kernel closed the channel, and `KernelDiedError` for kernel death.
 */
export function takeResponse<T>(channel: Channel, call: InFlight, decode: Decode<T>): T {
  const { nr, slot, encoded } = call;
  if (Atomics.load(channel.words, slot.stateIndex) !== SLOT_STATE.response) throw ended(channel, nr);
  const ret = readRet(slot.frame.view);
  let decoded: T | undefined;
  try {
    if (ret >= 0) decoded = decode({ value: ret, outputs: outputViews(slot.frame.bytes, encoded.outputs) });
  } finally {
    if (
      Atomics.compareExchange(channel.words, slot.stateIndex, SLOT_STATE.response, SLOT_STATE.idle) !==
      SLOT_STATE.response
    ) {
      // A death that lands while decoding wins over the reply.
      throw ended(channel, nr);
    }
  }
  if (ret < 0) throw new SyscallError(nr, -ret);
  return decoded as T;
}

export async function waitAsyncWhilePending(channel: Channel, call: InFlight): Promise<void> {
  while (isPending(channel, call)) {
    const waited = Atomics.waitAsync(channel.words, call.slot.stateIndex, SLOT_STATE.request);
    if (waited.async) await waited.value;
  }
}
