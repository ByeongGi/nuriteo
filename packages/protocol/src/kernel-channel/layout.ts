import { FRAME, frameView } from "./frame.ts";
import type { FrameView } from "./frame.ts";

export const CHANNEL_LAYOUT_VERSION = 1;

export const CHANNEL_WORD = Object.freeze({
  signal: 0,
  fatal: 1,
  version: 2,
  task: 3
});

export type SlotName = "sync" | "park";
export const SLOT_NAMES: readonly SlotName[] = Object.freeze(["sync", "park"]);

const SLOT_WORD: Readonly<Record<SlotName, { readonly state: number; readonly capacity: number }>> = Object.freeze({
  sync: { state: 4, capacity: 6 },
  park: { state: 5, capacity: 7 }
});

const CONTROL_WORDS = 8;
const CONTROL_BYTES = CONTROL_WORDS * Int32Array.BYTES_PER_ELEMENT;
const FRAME_ALIGN = 8;

/** `dead` is set by kernel death so that a waiter asleep on the state word always wakes. */
export const SLOT_STATE = Object.freeze({
  idle: 0,
  request: 1,
  response: 2,
  dead: 3
});

export const DOORBELL_WORD = Object.freeze({
  bell: 0,
  parked: 1
});
const DOORBELL_WORDS = 2;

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

export function createDoorbell(): SharedArrayBuffer {
  return new SharedArrayBuffer(DOORBELL_WORDS * Int32Array.BYTES_PER_ELEMENT);
}

export function createChannel(
  task: TaskId,
  doorbell: SharedArrayBuffer,
  capacity: Readonly<Record<SlotName, number>> = DEFAULT_CAPACITY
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
  for (const name of SLOT_NAMES) words[SLOT_WORD[name].capacity] = capacity[name];
  return attachChannel({ channel, doorbell });
}

export function attachChannel(endpoint: ChannelEndpoint): Channel {
  const { channel, doorbell } = endpoint;
  if (!(channel instanceof SharedArrayBuffer) || !(doorbell instanceof SharedArrayBuffer)) {
    throw new ChannelLayoutError("a channel endpoint needs two SharedArrayBuffers");
  }
  if (channel.byteLength < CONTROL_BYTES || doorbell.byteLength !== DOORBELL_WORDS * Int32Array.BYTES_PER_ELEMENT) {
    throw new ChannelLayoutError("channel or doorbell buffer has the wrong size");
  }
  const words = new Int32Array(channel, 0, CONTROL_WORDS);
  const version = Atomics.load(words, CHANNEL_WORD.version);
  if (version !== CHANNEL_LAYOUT_VERSION) {
    throw new ChannelLayoutError(`channel layout version ${version}, expected ${CHANNEL_LAYOUT_VERSION}`);
  }
  const task = Atomics.load(words, CHANNEL_WORD.task);
  if (!isTaskId(task)) throw new ChannelLayoutError(`channel carries invalid task id ${task}`);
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
    words,
    bell: new Int32Array(doorbell),
    slots: { sync: slot("sync"), park: slot("park") }
  };
}

/** A client rings only while the kernel has announced it is parked; see `KernelServer`. */
export function ringDoorbell(bell: Int32Array): void {
  if (Atomics.load(bell, DOORBELL_WORD.parked) !== 0) {
    Atomics.add(bell, DOORBELL_WORD.bell, 1);
    Atomics.notify(bell, DOORBELL_WORD.bell, 1);
  }
}

/**
 * Marks a channel dead from any thread: sets `fatal` and moves both slots to `dead` so that
 * every waiter, blocking or async, wakes and every later publish fails.
 */
export function markChannelDead(channel: Channel): void {
  Atomics.store(channel.words, CHANNEL_WORD.fatal, 1);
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
