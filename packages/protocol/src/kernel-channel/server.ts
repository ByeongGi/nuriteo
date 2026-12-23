import { outputRegion, writeRet } from "./frame.ts";
import type { FrameView } from "./frame.ts";
import {
  CHANNEL_WORD,
  createChannel,
  createDoorbell,
  DEFAULT_CAPACITY,
  DEFAULT_PENDING_BITS,
  DOORBELL_WORD,
  isTaskId,
  CHANNEL_FATAL,
  markChannelDead,
  pendingWords,
  SLOT_STATE
} from "./layout.ts";
import type { Channel, ChannelEndpoint, Slot, SlotName, TaskId } from "./layout.ts";

export type Outcome =
  | { readonly kind: "done"; readonly ret: number }
  | { readonly kind: "blocked" }
  | { readonly kind: "exited" };

export const BLOCKED: Outcome = Object.freeze({ kind: "blocked" });
export const EXITED: Outcome = Object.freeze({ kind: "exited" });
export function done(ret: number): Outcome {
  return { kind: "done", ret };
}

/**
 * The kernel behind the server. `handle` receives the slot's frame in place: for `done` it has
 * written any output bytes into the frame; for `blocked` the request stays pending until
 * `KernelServer.complete`; for `exited` no response is ever written.
 */
export interface KernelHandler<HostEvent> {
  handle(task: TaskId, slot: SlotName, frame: FrameView): Outcome;
  timer(now: number): void;
  hostEvent(event: HostEvent): void;
}

/** Round-robin polls of the slots before the kernel parks; same range as `SYNC_SPIN_BUDGET`. */
export const KERNEL_SPIN_BUDGET = 2000;

/** Continuous busy time after which the loop yields one macrotask so host messages arrive. */
export const KERNEL_BUSY_SLICE_MS = 8;

export type KernelServerOptions = {
  readonly spinBudget?: number;
  readonly now?: () => number;
  /** Most channels open at once. */
  readonly maxChannels?: number;
};

export type KernelServerStats = {
  calls: number;
  parks: number;
  spinHits: number;
  yields: number;
};

export type OpenedChannel = { readonly task: TaskId; readonly endpoint: ChannelEndpoint };

type SlotEntry = { readonly slot: Slot; blocked: boolean };

type Entry = {
  readonly channel: Channel;
  readonly bit: number;
  readonly sync: SlotEntry;
  readonly park: SlotEntry;
  open: boolean;
};

type RunState = "ready" | "running" | "stopped" | "dead";

/**
 * Serves every channel on one doorbell. A client publishes a request, then sets its channel's
 * pending bit; the kernel claims a bitmap word with one exchange and serves the channels whose
 * bits it took, so a pass costs the pending channels, not the open ones.
 */
export class KernelServer<HostEvent> {
  readonly doorbell: SharedArrayBuffer;
  readonly stats: KernelServerStats = { calls: 0, parks: 0, spinHits: 0, yields: 0 };
  readonly #bell: Int32Array;
  readonly #spinBudget: number;
  readonly #now: () => number;
  /** Open channels by pending bit. */
  readonly #byBit: (Entry | undefined)[];
  readonly #freeBits: number[] = [];
  /** Bitmap words that any channel opened so far can set. */
  #usedWords = 0;
  readonly #byTask = new Map<TaskId, Entry>();
  #nextTask = 1;
  #hostEvents: HostEvent[] = [];
  #wakeAt = Number.POSITIVE_INFINITY;
  #state: RunState = "ready";

  constructor(options: KernelServerOptions = {}) {
    this.#spinBudget = options.spinBudget ?? KERNEL_SPIN_BUDGET;
    this.#now = options.now ?? (() => performance.now());
    const bits = options.maxChannels ?? DEFAULT_PENDING_BITS;
    this.doorbell = createDoorbell(bits);
    this.#bell = new Int32Array(this.doorbell);
    this.#byBit = Array.from({ length: pendingWords(bits) * 32 }, () => undefined);
    for (let bit = this.#byBit.length - 1; bit >= 0; bit -= 1) this.#freeBits.push(bit);
  }

  get channelCount(): number {
    return this.#byTask.size;
  }

  /**
   * Opens a channel for `task`. A kernel that numbers its own tasks passes the id it created;
   * without one the server numbers channels itself.
   */
  openChannel(
    capacity: Readonly<Record<SlotName, number>> = DEFAULT_CAPACITY,
    task: TaskId = this.#allocateTask()
  ): OpenedChannel {
    if (this.#byTask.has(task)) throw new Error(`task ${task} already has an open channel`);
    const bit = this.#freeBits.at(-1);
    if (bit === undefined) throw new RangeError(`all ${this.#byBit.length} channels are open`);
    const channel = createChannel(task, this.doorbell, capacity, bit);
    this.#freeBits.pop();
    if (this.#state === "dead") markChannelDead(channel);
    const slot = (name: SlotName): SlotEntry => ({ slot: channel.slots[name], blocked: false });
    const entry: Entry = { channel, bit, sync: slot("sync"), park: slot("park"), open: true };
    this.#byBit[bit] = entry;
    this.#usedWords = Math.max(this.#usedWords, (bit >>> 5) + 1);
    this.#byTask.set(task, entry);
    return { task, endpoint: channel.endpoint };
  }

  #allocateTask(): TaskId {
    for (let skipped = 0; ; skipped += 1) {
      const task = this.#nextTask + skipped;
      if (!isTaskId(task)) throw new RangeError("task ids exhausted");
      if (this.#byTask.has(task)) continue;
      this.#nextTask = task + 1;
      return task;
    }
  }

  /** Drops a channel in any state and wakes whatever still waits on it with `ChannelClosedError`. Idempotent. */
  closeChannel(task: TaskId): boolean {
    const entry = this.#byTask.get(task);
    if (entry === undefined) return false;
    this.#remove(entry);
    markChannelDead(entry.channel, CHANNEL_FATAL.closed);
    return true;
  }

  /** Answers a request that `handle` left blocked. `out` fills the output region from its start. */
  complete(task: TaskId, slot: SlotName, ret: number, out?: Uint8Array): boolean {
    const entry = this.#byTask.get(task);
    const slotEntry = entry?.[slot];
    if (entry === undefined || slotEntry === undefined || !slotEntry.blocked) return false;
    if (out !== undefined && out.byteLength > 0) {
      const frame = slotEntry.slot.frame.bytes;
      const region = outputRegion(frame);
      if (out.byteLength > region.length || region.offset + out.byteLength > frame.byteLength) {
        throw new RangeError(`${out.byteLength} output bytes do not fit the ${region.length}-byte output region`);
      }
      frame.set(out, region.offset);
    }
    slotEntry.blocked = false;
    respond(entry.channel, slotEntry.slot, ret);
    return true;
  }

  isBlocked(task: TaskId, slot: SlotName): boolean {
    return this.#byTask.get(task)?.[slot].blocked ?? false;
  }

  setSignal(task: TaskId, signal: number): void {
    const entry = this.#byTask.get(task);
    if (entry !== undefined) Atomics.store(entry.channel.words, CHANNEL_WORD.signal, signal);
  }

  /** Asks to call `handler.timer` once `now()` reaches `deadline`. The earliest request wins. */
  wakeAt(deadline: number): void {
    if (deadline >= this.#wakeAt) return;
    this.#wakeAt = deadline;
    this.#wakeSelf();
  }

  postHostEvent(event: HostEvent): void {
    this.#hostEvents.push(event);
    this.#wakeSelf();
  }

  stop(): void {
    if (this.#state === "dead") return;
    this.#state = "stopped";
    this.#wakeSelf();
  }

  /** Kernel death: every channel turns fatal and every waiter wakes with `EIO`. */
  fail(): void {
    this.#state = "dead";
    for (const entry of this.#byTask.values()) markChannelDead(entry.channel);
    this.#wakeSelf();
  }

  async run(handler: KernelHandler<HostEvent>): Promise<void> {
    if (this.#state !== "ready") throw new Error(`kernel server cannot run from state ${this.#state}`);
    this.#state = "running";
    const bell = this.#bell;
    try {
      let sliceStart = this.#now();
      while (this.#isRunning()) {
        const seen = Atomics.load(bell, DOORBELL_WORD.bell);
        const work = this.#scan(handler) + this.#deliverHostEvents(handler) + this.#fireTimer(handler);
        if (work > 0) {
          if (this.#now() - sliceStart >= KERNEL_BUSY_SLICE_MS) {
            this.stats.yields += 1;
            await yieldToEventLoop();
            sliceStart = this.#now();
          }
          continue;
        }
        if (this.#spinForRequest()) {
          this.stats.spinHits += 1;
          continue;
        }
        Atomics.store(bell, DOORBELL_WORD.parked, 1);
        // A client publishes its request, sets its pending bit, and then reads `parked`; the
        // kernel sets `parked` and then reads the bitmap. Atomics are sequentially consistent, so
        // either the client sees `parked` and rings, or this check sees the bit. Without it a
        // wakeup can be lost.
        if (this.#anyRequest() || this.#hostEvents.length > 0) {
          Atomics.store(bell, DOORBELL_WORD.parked, 0);
          continue;
        }
        this.stats.parks += 1;
        const timeout = Number.isFinite(this.#wakeAt) ? Math.max(0, this.#wakeAt - this.#now()) : undefined;
        const waited = Atomics.waitAsync(bell, DOORBELL_WORD.bell, seen, timeout);
        if (waited.async) await waited.value;
        Atomics.store(bell, DOORBELL_WORD.parked, 0);
        sliceStart = this.#now();
      }
    } catch (error) {
      this.fail();
      throw error;
    }
  }

  #isRunning(): boolean {
    return this.#state === "running";
  }

  /** Serves every channel whose pending bit is set, each slot once. */
  #scan(handler: KernelHandler<HostEvent>): number {
    const bell = this.#bell;
    let handled = 0;
    for (let word = 0; word < this.#usedWords; word += 1) {
      const index = DOORBELL_WORD.pending + word;
      if (Atomics.load(bell, index) === 0) continue;
      let bits = Atomics.exchange(bell, index, 0);
      while (bits !== 0) {
        if (!this.#isRunning()) {
          Atomics.or(bell, index, bits);
          break;
        }
        const low = bits & -bits;
        bits ^= low;
        const entry = this.#byBit[word * 32 + 31 - Math.clz32(low)];
        if (entry === undefined) continue;
        handled += this.#serve(handler, entry, entry.sync) + this.#serve(handler, entry, entry.park);
      }
    }
    this.stats.calls += handled;
    return handled;
  }

  #serve(handler: KernelHandler<HostEvent>, entry: Entry, slotEntry: SlotEntry): number {
    if (!entry.open || slotEntry.blocked) return 0;
    if (Atomics.load(entry.channel.words, slotEntry.slot.stateIndex) !== SLOT_STATE.request) return 0;
    this.#dispatch(handler, entry, slotEntry);
    return 1;
  }

  #dispatch(handler: KernelHandler<HostEvent>, entry: Entry, slotEntry: SlotEntry): void {
    const { channel } = entry;
    const outcome = handler.handle(channel.task, slotEntry.slot.name, slotEntry.slot.frame);
    switch (outcome.kind) {
      case "done":
        if (entry.open) respond(channel, slotEntry.slot, outcome.ret);
        return;
      case "blocked":
        slotEntry.blocked = true;
        return;
      case "exited":
        this.#remove(entry);
        return;
      default: {
        const exhaustive: never = outcome;
        throw new Error(`unknown outcome ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  #remove(entry: Entry): void {
    if (!entry.open) return;
    entry.open = false;
    this.#byTask.delete(entry.channel.task);
    this.#byBit[entry.bit] = undefined;
    this.#freeBits.push(entry.bit);
  }

  #deliverHostEvents(handler: KernelHandler<HostEvent>): number {
    if (this.#hostEvents.length === 0) return 0;
    const events = this.#hostEvents;
    this.#hostEvents = [];
    for (const event of events) handler.hostEvent(event);
    return events.length;
  }

  #fireTimer(handler: KernelHandler<HostEvent>): number {
    if (!Number.isFinite(this.#wakeAt)) return 0;
    const now = this.#now();
    if (now < this.#wakeAt) return 0;
    this.#wakeAt = Number.POSITIVE_INFINITY;
    handler.timer(now);
    return 1;
  }

  #spinForRequest(): boolean {
    for (let spin = 0; spin < this.#spinBudget; spin += 1) if (this.#anyRequest()) return true;
    return false;
  }

  #anyRequest(): boolean {
    const bell = this.#bell;
    for (let word = 0; word < this.#usedWords; word += 1) {
      if (Atomics.load(bell, DOORBELL_WORD.pending + word) !== 0) return true;
    }
    return false;
  }

  #wakeSelf(): void {
    Atomics.add(this.#bell, DOORBELL_WORD.bell, 1);
    Atomics.notify(this.#bell, DOORBELL_WORD.bell);
  }
}

function respond(channel: Channel, slot: Slot, ret: number): void {
  writeRet(slot.frame.view, ret);
  if (
    Atomics.compareExchange(channel.words, slot.stateIndex, SLOT_STATE.request, SLOT_STATE.response) ===
    SLOT_STATE.request
  ) {
    Atomics.notify(channel.words, slot.stateIndex, 1);
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}
