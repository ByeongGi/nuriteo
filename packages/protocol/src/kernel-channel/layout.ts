import { FRAME, frameView } from "./frame.ts";
import type { FrameView } from "./frame.ts";

export const CHANNEL_LAYOUT_VERSION = 2;

export const CHANNEL_WORD = Object.freeze({
  signal: 0,
  fatal: 1,
  version: 2,
  task: 3,
  pendingBit: 8,
  /** The instructions the runner ran, for `perf_event_open`: the low and the high half. */
  instructionsLow: 9,
  instructionsHigh: 10
});

/** The runner says how many instructions of its program it ran. */
export function writeInstructions(words: Int32Array, low: number, high: number): void {
  words[CHANNEL_WORD.instructionsHigh] = high;
  Atomics.store(words, CHANNEL_WORD.instructionsLow, low);
}

/** What the runner last said, which it may be saying anew. */
export function readInstructions(words: Int32Array): number {
  for (;;) {
    const high = Atomics.load(words, CHANNEL_WORD.instructionsHigh);
    const low = Atomics.load(words, CHANNEL_WORD.instructionsLow);
    if (Atomics.load(words, CHANNEL_WORD.instructionsHigh) === high) return (high >>> 0) * 2 ** 32 + (low >>> 0);
  }
}

export type SlotName = "sync" | "park";
export const SLOT_NAMES: readonly SlotName[] = Object.freeze(["sync", "park"]);

const SLOT_WORD: Readonly<Record<SlotName, { readonly state: number; readonly capacity: number }>> = Object.freeze({
  sync: { state: 4, capacity: 6 },
  park: { state: 5, capacity: 7 }
});

const CONTROL_WORDS = 16;
const CONTROL_BYTES = CONTROL_WORDS * Int32Array.BYTES_PER_ELEMENT;
const FRAME_ALIGN = 8;

/** Why a channel's `fatal` word is set: the kernel died, or the kernel closed this one channel. */
export const CHANNEL_FATAL = Object.freeze({
  none: 0,
  kernelDied: 1,
  closed: 2
});

export type ChannelFatal = (typeof CHANNEL_FATAL)["kernelDied" | "closed"];

/** `dead` is set by kernel death so that a waiter asleep on the state word always wakes. */
export const SLOT_STATE = Object.freeze({
  idle: 0,
  request: 1,
  response: 2,
  dead: 3
});

/**
 * After `bell` and `parked`, the doorbell holds a pending bitmap: one bit per channel, which a
 * client sets after it publishes a request and the kernel clears when it claims the word.
 */
export const DOORBELL_WORD = Object.freeze({
  bell: 0,
  parked: 1,
  pending: 2
});

/** Channels one doorbell's pending bitmap can name. */
export const DEFAULT_PENDING_BITS = 1024;

export const DEFAULT_CAPACITY: Readonly<Record<SlotName, number>> = Object.freeze({
  sync: FRAME.headerLength + FRAME.maxDataLength,
  park: FRAME.headerLength + 64 * 1024
});

export type TaskId = number & { readonly __brand: "TaskId" };

export function isTaskId(value: number): value is TaskId {
  return Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

export type ChannelEndpoint = {
  readonly channel: SharedArrayBuffer;
  readonly doorbell: SharedArrayBuffer;
};

export type Slot = {
  readonly name: SlotName;
  readonly stateIndex: number;
  readonly frame: FrameView;
};

export type Channel = {
  readonly endpoint: ChannelEndpoint;
  readonly task: TaskId;
  /** Word of the doorbell that holds this channel's pending bit, and the bit's mask. */
  readonly pendingWord: number;
  readonly pendingMask: number;
  readonly words: Int32Array;
  readonly bell: Int32Array;
  readonly slots: Readonly<Record<SlotName, Slot>>;
};

export class ChannelLayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChannelLayoutError";
  }
}

function alignUp(value: number): number {
  return Math.ceil(value / FRAME_ALIGN) * FRAME_ALIGN;
}

function frameOffsets(capacity: Readonly<Record<SlotName, number>>): Record<SlotName, number> {
  const sync = CONTROL_BYTES;
  return { sync, park: sync + alignUp(capacity.sync) };
}

export function pendingWords(bits: number): number {
  return Math.ceil(bits / 32);
}

export function createDoorbell(bits: number = DEFAULT_PENDING_BITS): SharedArrayBuffer {
  return new SharedArrayBuffer((DOORBELL_WORD.pending + pendingWords(bits)) * Int32Array.BYTES_PER_ELEMENT);
}

export function createChannel(
  task: TaskId,
  doorbell: SharedArrayBuffer,
  capacity: Readonly<Record<SlotName, number>> = DEFAULT_CAPACITY,
  pendingBit = 0
): Channel {
  for (const name of SLOT_NAMES) {
    if (capacity[name] < FRAME.headerLength || capacity[name] > FRAME.headerLength + FRAME.maxDataLength) {
      throw new ChannelLayoutError(`${name} slot capacity ${capacity[name]} is outside the frame limits`);
    }
  }
  const offsets = frameOffsets(capacity);
  const channel = new SharedArrayBuffer(offsets.park + alignUp(capacity.park));
  const words = new Int32Array(channel, 0, CONTROL_WORDS);
  words[CHANNEL_WORD.version] = CHANNEL_LAYOUT_VERSION;
  words[CHANNEL_WORD.task] = task;
  words[CHANNEL_WORD.pendingBit] = pendingBit;
  for (const name of SLOT_NAMES) words[SLOT_WORD[name].capacity] = capacity[name];
  return attachChannel({ channel, doorbell });
}

export function attachChannel(endpoint: ChannelEndpoint): Channel {
  const { channel, doorbell } = endpoint;
  if (!(channel instanceof SharedArrayBuffer) || !(doorbell instanceof SharedArrayBuffer)) {
    throw new ChannelLayoutError("a channel endpoint needs two SharedArrayBuffers");
  }
  if (
    channel.byteLength < CONTROL_BYTES ||
    doorbell.byteLength < (DOORBELL_WORD.pending + 1) * Int32Array.BYTES_PER_ELEMENT
  ) {
    throw new ChannelLayoutError("channel or doorbell buffer has the wrong size");
  }
  const words = new Int32Array(channel, 0, CONTROL_WORDS);
  const version = Atomics.load(words, CHANNEL_WORD.version);
  if (version !== CHANNEL_LAYOUT_VERSION) {
    throw new ChannelLayoutError(`channel layout version ${version}, expected ${CHANNEL_LAYOUT_VERSION}`);
  }
  const task = Atomics.load(words, CHANNEL_WORD.task);
  if (!isTaskId(task)) throw new ChannelLayoutError(`channel carries invalid task id ${task}`);
  const pendingBit = Atomics.load(words, CHANNEL_WORD.pendingBit);
  const pendingWord = DOORBELL_WORD.pending + (pendingBit >>> 5);
  if (pendingBit < 0 || pendingWord >= doorbell.byteLength / Int32Array.BYTES_PER_ELEMENT) {
    throw new ChannelLayoutError(`pending bit ${pendingBit} is outside the doorbell`);
  }
  const capacity = {
    sync: Atomics.load(words, SLOT_WORD.sync.capacity),
    park: Atomics.load(words, SLOT_WORD.park.capacity)
  };
  const offsets = frameOffsets(capacity);
  if (offsets.park + capacity.park > channel.byteLength) {
    throw new ChannelLayoutError("slot capacities exceed the channel buffer");
  }
  const slot = (name: SlotName): Slot => ({
    name,
    stateIndex: SLOT_WORD[name].state,
    frame: frameView(channel, offsets[name], capacity[name])
  });
  return {
    endpoint,
    task,
    pendingWord,
    pendingMask: 1 << (pendingBit & 31),
    words,
    bell: new Int32Array(doorbell),
    slots: { sync: slot("sync"), park: slot("park") }
  };
}

/**
 * Tells the kernel a request is in a slot of `channel`: call after the slot state is `request`.
 * Sets the channel's pending bit, then rings only while the kernel has announced it is parked;
 * see `KernelServer`.
 */
export function announceRequest(channel: Channel): void {
  const { bell } = channel;
  Atomics.or(bell, channel.pendingWord, channel.pendingMask);
  if (Atomics.load(bell, DOORBELL_WORD.parked) !== 0) {
    Atomics.add(bell, DOORBELL_WORD.bell, 1);
    Atomics.notify(bell, DOORBELL_WORD.bell, 1);
  }
}

/**
 * Marks a channel dead from any thread: sets `fatal` to the reason and moves both slots to `dead`
 * so that every waiter, blocking or async, wakes and every later publish fails.
 */
export function markChannelDead(channel: Channel, reason: ChannelFatal = CHANNEL_FATAL.kernelDied): void {
  Atomics.store(channel.words, CHANNEL_WORD.fatal, reason);
  for (const name of SLOT_NAMES) {
    const index = channel.slots[name].stateIndex;
    Atomics.store(channel.words, index, SLOT_STATE.dead);
    Atomics.notify(channel.words, index);
  }
}

/** For the host when the kernel worker itself is gone and cannot mark its channels. */
export function markEndpointDead(endpoint: ChannelEndpoint): void {
  markChannelDead(attachChannel(endpoint));
}
