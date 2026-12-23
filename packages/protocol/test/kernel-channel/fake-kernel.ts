import { decodeRequest, ERRNO, FrameError, BLOCKED, done, EXITED } from "../../src/kernel-channel/index.ts";
import type { KernelHandler, KernelServer, Outcome, SlotName, TaskId } from "../../src/kernel-channel/index.ts";

export const NR = Object.freeze({
  read: 63,
  write: 64,
  exitGroup: 94,
  nanosleep: 101,
  getpid: 172,
  checksum: 0x8001,
  waitHost: 0x8002,
  trap: 0x8003,
  ackSignal: 0x8004
});

export type FakeHostEvent =
  | { readonly kind: "wake"; readonly value: number }
  | { readonly kind: "signal"; readonly task: TaskId; readonly signal: number }
  | { readonly kind: "trap" };

type Waiter = { readonly task: TaskId; readonly slot: SlotName };
type Reader = Waiter & { readonly count: number };
type Sleeper = Waiter & { readonly deadline: number };

export function fnv1a(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193);
  return hash >>> 0;
}

export function checksumReply(seq: number, payload: Uint8Array): { ret: number; echo: Uint8Array } {
  const echo = new Uint8Array(payload.byteLength);
  for (let index = 0; index < payload.byteLength; index += 1) echo[index] = (payload[index] ?? 0) ^ 0x5a;
  return { ret: (fnv1a(payload) ^ seq) >>> 0, echo };
}

export type FakeKernelEvents = {
  readonly onBlocked?: (task: TaskId, slot: SlotName, nr: number) => void;
};

/**
 * A stand-in for the Rust kernel: one pipe whose `read` blocks while empty, a sleep that arms
 * `wakeAt`, a call that blocks until a host event, a checksum call, and a trap.
 */
export function createFakeKernel(
  server: KernelServer<FakeHostEvent>,
  events: FakeKernelEvents = {}
): KernelHandler<FakeHostEvent> {
  const pipe: number[] = [];
  const readers: Reader[] = [];
  const hostWaiters: Waiter[] = [];
  const sleepers: Sleeper[] = [];

  const block = (task: TaskId, slot: SlotName, nr: number): Outcome => {
    events.onBlocked?.(task, slot, nr);
    return BLOCKED;
  };

  const drainPipe = (): void => {
    while (pipe.length > 0) {
      const reader = readers.shift();
      if (reader === undefined) return;
      if (!server.isBlocked(reader.task, reader.slot)) continue;
      const chunk = Uint8Array.from(pipe.splice(0, reader.count));
      server.complete(reader.task, reader.slot, chunk.byteLength, chunk);
    }
  };

  const interrupt = (task: TaskId): void => {
    for (const list of [readers, hostWaiters, sleepers]) {
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const waiter = list[index];
        if (waiter?.task !== task) continue;
        list.splice(index, 1);
        server.complete(waiter.task, waiter.slot, -ERRNO.EINTR);
      }
    }
  };

  const armNextSleeper = (): void => {
    const next = Math.min(...sleepers.map((sleeper) => sleeper.deadline));
    if (Number.isFinite(next)) server.wakeAt(next);
  };

  return {
    handle(task, slot, frame) {
      let request;
      try {
        request = decodeRequest(frame.bytes);
      } catch (error) {
        if (error instanceof FrameError) return done(-error.errno);
        throw error;
      }
      const arg = (index: number): bigint => request.args[index] ?? 0n;
      try {
        switch (request.nr) {
          case NR.getpid:
            return done(task);
          case NR.checksum: {
            const length = Number(arg(2));
            const payload = request.input(arg(1), length);
            const reply = checksumReply(Number(arg(0)), payload);
            request.output(arg(3), length).set(reply.echo);
            return done(reply.ret);
          }
          case NR.write: {
            const bytes = request.input(arg(1), Number(arg(2)));
            for (const byte of bytes) pipe.push(byte);
            drainPipe();
            return done(bytes.byteLength);
          }
          case NR.read: {
            const count = Number(arg(2));
            if (pipe.length === 0 || readers.length > 0) {
              readers.push({ task, slot, count });
              return block(task, slot, request.nr);
            }
            const chunk = pipe.splice(0, count);
            request.output(arg(1), chunk.length).set(chunk);
            return done(chunk.length);
          }
          case NR.nanosleep: {
            sleepers.push({ task, slot, deadline: performance.now() + Number(arg(0)) });
            armNextSleeper();
            return block(task, slot, request.nr);
          }
          case NR.waitHost:
            hostWaiters.push({ task, slot });
            return block(task, slot, request.nr);
          case NR.ackSignal:
            server.setSignal(task, 0);
            return done(0);
          case NR.exitGroup:
            return EXITED;
          case NR.trap:
            throw new Error("fake kernel trap");
          default:
            return done(-ERRNO.ENOSYS);
        }
      } catch (error) {
        if (error instanceof FrameError) return done(-error.errno);
        throw error;
      }
    },
    timer(now) {
      for (let index = sleepers.length - 1; index >= 0; index -= 1) {
        const sleeper = sleepers[index];
        if (sleeper === undefined || sleeper.deadline > now) continue;
        sleepers.splice(index, 1);
        server.complete(sleeper.task, sleeper.slot, 0);
      }
      armNextSleeper();
    },
    hostEvent(event) {
      switch (event.kind) {
        case "wake":
          for (const waiter of hostWaiters.splice(0)) server.complete(waiter.task, waiter.slot, event.value);
          return;
        case "signal":
          server.setSignal(event.task, event.signal);
          interrupt(event.task);
          return;
        case "trap":
          throw new Error("fake kernel trap in host event");
        default: {
          const exhaustive: never = event;
          throw new Error(`unknown host event ${JSON.stringify(exhaustive)}`);
        }
      }
    }
  };
}
