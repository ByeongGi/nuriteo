import { SyscallError } from "../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import type { EpollEvent } from "../../protocol/src/sys/index.ts";

import { asyncContextFrame } from "./async-context.ts";
import { AsyncWrap } from "./bindings/async-wrap.ts";
import type { Host, HostTimer } from "./host.ts";
import type { Kernel } from "./kernel.ts";

const { epoll: EPOLL, eventfd: EFD } = SYSCALL_FLAGS;
const MAX_EVENTS = 64;

/** Node's `TickInfo` fields (src/env.h). */
export const TICK = { hasTickScheduled: 0, hasRejectionToWarn: 1 } as const;
/** Node's `ImmediateInfo` fields (src/env.h). */
export const IMMEDIATE = { count: 0, refCount: 1, hasOutstanding: 2 } as const;

/** JS functions Node's bootstrap hands to the native side. */
export type LoopCallbacks = {
  tick: (() => void) | undefined;
  processTimers: ((now: number) => number) | undefined;
  processImmediate: (() => void) | undefined;
};

/**
 * Thrown by `runMicrotasks` between two due timers of one batch, caught by `#runTimers`: the rest of
 * the batch continues in the next task, after the engine has drained the microtasks (and the loop
 * the ticks they queue). Node drains both between timers (lib/internal/timers.js `runNextTicks`);
 * code that schedules work from a microtask for "before the next timer" depends on it, as Next's
 * fast setImmediate does when it prerenders two pages at once.
 */
const TIMERS_YIELD: unique symbol = Symbol("timers yield");

type Watcher = { readonly fd: number; events: number; readonly onReady: (events: number) => void };

type TimerState =
  | { readonly kind: "idle" }
  | { readonly kind: "armed"; readonly handle: HostTimer; readonly due: number };

/**
 * The process's event loop (design 8.3). Every entry into guest code runs as its own macrotask
 * so microtasks drain between callbacks; `nextTick`s run before the next callback of any kind.
 * Waiting on descriptors is one `epoll_pwait` parked on the `park` slot.
 */
export class Loop {
  readonly callbacks: LoopCallbacks = { tick: undefined, processTimers: undefined, processImmediate: undefined };
  /** `task_queue.tickInfo`: writes schedule a pump so ticks queued from a microtask still run. */
  readonly tickInfo: Uint8Array;
  readonly immediateInfo = new Uint32Array(3);
  readonly timeoutInfo = new Int32Array(1);
  /** Tasks run so far; the process compares it across `beforeExit` to see if the loop came alive. */
  dispatched = 0;

  readonly #host: Host;
  readonly #kernel: Kernel;
  readonly #onUncaught: (error: unknown) => void;
  readonly #onIdle: () => void;
  readonly #tickSlots = new Uint8Array(2);
  readonly #queue: (() => void)[] = [];
  readonly #refs = new Set<object>();
  readonly #watchers = new Map<number, Watcher>();
  #timer: TimerState = { kind: "idle" };
  /**
   * Whether the timer keeps the loop alive. Node's timer handle starts unref'd (Environment's
   * InitializeLibuv) and lib/ refs it when the first ref'd timer is inserted, so a process whose
   * only timer is an unref'd one (a TLS server's handshake timeout) still exits.
   */
  #timerRef = false;
  /** Inside processTimers, where a microtask checkpoint has to end the task. */
  #inTimers = false;
  #immediateQueued = false;
  #pumpScheduled = false;
  #stopped = false;
  #now: number;
  #epfd = -1;
  #wakefd = -1;
  #parked = false;
  #readinessInFlight = 0;
  /** Tasks that run after the callbacks of the next readiness reported. */
  readonly #afterIo: (() => void)[] = [];

  constructor(options: { host: Host; kernel: Kernel; onUncaught: (error: unknown) => void; onIdle: () => void }) {
    this.#host = options.host;
    this.#kernel = options.kernel;
    this.#onUncaught = options.onUncaught;
    this.#onIdle = options.onIdle;
    this.#now = Math.floor(options.host.clock.now());
    const slots = this.#tickSlots;
    this.tickInfo = new Proxy(slots, {
      set: (target, prop, value: number) => {
        const ok = Reflect.set(target, prop, value);
        if (value !== 0) this.#schedule();
        return ok;
      },
      get: (target, prop) => {
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
  }

  /** libuv's cached loop time in milliseconds, refreshed once per pump. */
  now(): number {
    return this.#now;
  }

  updateTime(): number {
    this.#now = Math.floor(this.#host.clock.now());
    return this.#now;
  }

  /**
   * Calls into guest code the way node::MakeCallback does: in the async context frame `resource`
   * was made in (null: the process's own callbacks, whose lib/ code sets its frames itself), then
   * the `nextTick` queue if any, after the frame is put back.
   */
  callback(resource: AsyncWrap | null, fn: () => unknown): void {
    const prior = resource === null ? undefined : asyncContextFrame.get();
    if (resource !== null) asyncContextFrame.set(AsyncWrap.frameOf(resource));
    try {
      fn();
    } catch (error) {
      this.#onUncaught(error);
    } finally {
      if (resource !== null) asyncContextFrame.set(prior);
    }
    this.#runTicksIfScheduled();
  }

  /** Queues a native completion (fs request, stream event) to run as its own callback. */
  post(task: () => void): void {
    if (this.#stopped) return;
    this.#queue.push(task);
    this.#schedule();
  }

  /**
   * Queues `task` behind the callbacks of the descriptors that are ready by now. libuv reads its
   * signals from a pipe in the same poll as every other descriptor and runs their handlers after
   * the I/O of that poll, so a child's last message is seen before its exit. Here a signal comes
   * by another way than readiness does, and may get ahead of readiness that was there first.
   */
  postAfterIo(task: () => void): void {
    this.post(() => {
      // Readiness already reported: its callbacks are queued, and the task goes behind them.
      if (this.#readinessInFlight > 0) this.post(task);
      // A wait is out: it is made to return, with what is ready, and the task follows that.
      else if (this.#parked) {
        this.#afterIo.push(task);
        this.#wake();
      } else task();
    });
  }

  ref(handle: object): void {
    this.#refs.add(handle);
  }

  unref(handle: object): void {
    this.#refs.delete(handle);
    this.#schedule();
  }

  hasRef(handle: object): boolean {
    return this.#refs.has(handle);
  }

  activeHandles(): number {
    return this.#refs.size;
  }

  scheduleTimer(ms: number): void {
    if (this.#timer.kind === "armed") this.#timer.handle.cancel();
    const delay = Math.max(1, ms);
    const handle = this.#host.setTimer(() => {
      this.#timer = { kind: "idle" };
      this.post(() => this.#runTimers());
    }, delay);
    this.#timer = { kind: "armed", handle, due: this.#now + delay };
  }

  /**
   * `runMicrotasks` for task_queue: JS cannot drain microtasks synchronously. Between due timers it
   * ends the task instead; anywhere else the engine drains them when the stack empties.
   */
  microtaskCheckpoint(): void {
    if (this.#inTimers) throw TIMERS_YIELD;
  }

  toggleTimerRef(ref: boolean): void {
    this.#timerRef = ref;
    this.#schedule();
  }

  toggleImmediateRef(_ref: boolean): void {
    this.#schedule();
  }

  /** Adds or changes interest in `fd`; the callback runs as a loop task per readiness report. */
  watch(fd: number, events: number, onReady: (events: number) => void): void {
    this.#ensureEpoll();
    const existing = this.#watchers.get(fd);
    const op = existing === undefined ? EPOLL.EPOLL_CTL_ADD : EPOLL.EPOLL_CTL_MOD;
    this.#kernel.sys.epoll_ctl(this.#epfd, op, fd, { events, data: BigInt(fd) });
    if (existing === undefined) this.#watchers.set(fd, { fd, events, onReady });
    else existing.events = events;
    this.#park();
  }

  /** Whether a handle already watches `fd`: one watcher per descriptor. */
  watching(fd: number): boolean {
    return this.#watchers.has(fd);
  }

  unwatch(fd: number): void {
    if (!this.#watchers.delete(fd)) return;
    this.#kernel.sys.epoll_ctl(this.#epfd, EPOLL.EPOLL_CTL_DEL, fd, null);
    if (this.#watchers.size === 0 && this.#parked) this.#wake();
  }

  /** Stops dispatching; queued callbacks and readiness reports are dropped. */
  stop(): void {
    this.#stopped = true;
    if (this.#timer.kind === "armed") this.#timer.handle.cancel();
    this.#timer = { kind: "idle" };
  }

  alive(): boolean {
    return (
      this.#queue.length > 0 ||
      this.#ticksScheduled() ||
      (this.#timer.kind === "armed" && this.#timerRef) ||
      (this.immediateInfo[IMMEDIATE.refCount] ?? 0) > 0 ||
      this.#refs.size > 0
    );
  }

  /** Starts pumping; the first pump finds whatever the main script left behind. */
  start(): void {
    this.#schedule();
  }

  #schedule(): void {
    if (this.#pumpScheduled || this.#stopped) return;
    this.#pumpScheduled = true;
    this.#host.macrotask(() => this.#pump());
  }

  #pump(): void {
    this.#pumpScheduled = false;
    if (this.#stopped) return;
    this.updateTime();
    if (this.#ticksScheduled()) {
      this.#runTicksIfScheduled();
      this.#schedule();
      return;
    }
    this.#takeDueTimer();
    const task = this.#queue.shift();
    if (task !== undefined) {
      this.dispatched += 1;
      task();
      this.#queueImmediates();
      this.#schedule();
      return;
    }
    // Unref'd immediates alone do not keep the loop running (the check handle is unref'd).
    if (!this.alive()) {
      this.#onIdle();
      return;
    }
    if (this.#queueImmediates()) this.#schedule();
  }

  /**
   * uv_run runs due timers before it polls and checks: a timer already due when the loop gets here
   * runs now, before immediates queued after it, whichever host task would have fired it first. A
   * loop that is not alive does not iterate, so an unref'd timer alone never runs this way.
   */
  #takeDueTimer(): void {
    if (this.#timer.kind !== "armed" || this.#timer.due > this.#now || !this.alive()) return;
    this.#timer.handle.cancel();
    this.#timer = { kind: "idle" };
    const at = this.#now;
    this.#queue.push(() => this.#runTimers(at));
  }

  #queueImmediates(): boolean {
    if (this.#immediateQueued || (this.immediateInfo[IMMEDIATE.count] ?? 0) === 0) return false;
    this.#immediateQueued = true;
    this.#queue.push(() => {
      this.#immediateQueued = false;
      const processImmediate = this.callbacks.processImmediate;
      if (processImmediate !== undefined && (this.immediateInfo[IMMEDIATE.count] ?? 0) > 0)
        this.callback(null, processImmediate);
    });
    return true;
  }

  /**
   * As Environment::RunTimers: a timer that throws is reported, then the rest still run. `at` is the
   * loop time the timers were found due at, as uv__run_timers uses the iteration's cached time.
   */
  #runTimers(at?: number): void {
    const processTimers = this.callbacks.processTimers;
    if (processTimers === undefined) return;
    let next = 0;
    const now = at ?? this.updateTime();
    for (let done = false; !done && !this.#stopped;) {
      this.#inTimers = true;
      try {
        next = processTimers(now);
        done = true;
      } catch (error) {
        if (error === TIMERS_YIELD) {
          // The timers left in the batch run first in a later task, still due at `now`.
          this.#queue.unshift(() => this.#runTimers(now));
          this.#schedule();
          return;
        }
        this.#onUncaught(error);
      } finally {
        this.#inTimers = false;
      }
    }
    if (this.#stopped) return;
    // RunTimers re-arms and refs the handle from the returned expiry before its InternalCallbackScope
    // closes; the nextTick queue drains after that, so a timer a tick inserts (scheduleTimer,
    // toggleTimerRef) wins over the expiry processTimers returned.
    if (next !== 0) {
      this.#timerRef = next > 0;
      this.scheduleTimer(Math.abs(next) - this.updateTime());
    } else {
      this.#timerRef = false;
    }
    this.#runTicksIfScheduled();
  }

  #ticksScheduled(): boolean {
    return this.#tickSlots[TICK.hasTickScheduled] === 1 || this.#tickSlots[TICK.hasRejectionToWarn] === 1;
  }

  #runTicksIfScheduled(): void {
    const tick = this.callbacks.tick;
    if (tick === undefined || !this.#ticksScheduled()) return;
    try {
      tick();
    } catch (error) {
      this.#onUncaught(error);
    }
  }

  #ensureEpoll(): void {
    if (this.#epfd >= 0) return;
    const { sys } = this.#kernel;
    this.#epfd = sys.epoll_create1(EPOLL.EPOLL_CLOEXEC);
    this.#wakefd = sys.eventfd2(0, EFD.EFD_CLOEXEC | EFD.EFD_NONBLOCK);
    sys.epoll_ctl(this.#epfd, EPOLL.EPOLL_CTL_ADD, this.#wakefd, { events: EPOLL.EPOLLIN, data: BigInt(this.#wakefd) });
  }

  #wake(): void {
    const one = new Uint8Array(8);
    one[0] = 1;
    this.#kernel.sys.write(this.#wakefd, one);
  }

  #park(): void {
    if (this.#parked || this.#readinessInFlight > 0 || this.#watchers.size === 0 || this.#stopped) return;
    this.#parked = true;
    this.#kernel.park.epoll_pwait(this.#epfd, MAX_EVENTS, -1, null).then(
      (events) => this.#onReadiness(events),
      (error: unknown) => {
        this.#parked = false;
        // A signal ended the wait; its handler has run (and queued its callback), so wait again.
        if (error instanceof SyscallError && error.errno === ERRNO.EINTR) this.#park();
        else this.#onUncaught(error);
      }
    );
  }

  #onReadiness(events: readonly EpollEvent[]): void {
    this.#parked = false;
    if (this.#stopped) return;
    for (const event of events) {
      const fd = Number(event.data);
      if (fd === this.#wakefd) {
        this.#kernel.sys.read(this.#wakefd, 8);
        continue;
      }
      if (!this.#watchers.has(fd)) continue;
      this.#readinessInFlight += 1;
      this.post(() => {
        this.#readinessInFlight -= 1;
        // The handle may have stopped watching since the report.
        const watcher = this.#watchers.get(fd);
        if (watcher !== undefined) watcher.onReady(event.events);
        this.#park();
      });
    }
    for (const task of this.#afterIo.splice(0)) this.post(task);
    this.#park();
  }
}
