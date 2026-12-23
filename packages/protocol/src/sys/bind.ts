import type { Decode } from "../kernel-channel/client-slot.ts";
import { ChannelClosedError, KernelDiedError, SyscallError } from "../kernel-channel/errors.ts";
import { FRAME } from "../kernel-channel/frame.ts";
import type { FrameArg } from "../kernel-channel/frame.ts";
import type { Channel, Slot } from "../kernel-channel/layout.ts";
import { SYSCALLS } from "./generated.ts";
import type { Sys } from "./generated.ts";
import type { CallSpec } from "./runtime.ts";
import { carried } from "./runtime.ts";

export type AsyncSys = {
  readonly [K in keyof Sys]: (...args: Parameters<Sys[K]>) => Promise<ReturnType<Sys[K]>>;
};

/** What `syncSys` needs from a client; a `SyncClient` is one. */
export type SyncInvoker = {
  readonly channel: Channel;
  invoke<T>(nr: number, args: readonly FrameArg[], decode: Decode<T>): T;
};

/** What `asyncSys` needs from a client; an `AsyncClient` is one. */
export type AsyncInvoker = {
  readonly channel: Channel;
  invoke<T>(nr: number, args: readonly FrameArg[], decode: Decode<T>): Promise<T>;
};

/** What `parkSys` needs from a client; a `ParkClient` is one. */
export type ParkInvoker = {
  readonly channel: Channel;
  invoke<T>(nr: number, args: readonly FrameArg[], decode: Decode<T>): Promise<T>;
};

type Method = (...args: never[]) => unknown;

function dataRoom(slot: Slot): number {
  return Math.min(slot.frame.bytes.byteLength - FRAME.headerLength, FRAME.maxDataLength);
}

function bind(run: (spec: CallSpec, args: readonly unknown[]) => unknown): Record<keyof Sys, Method> {
  const methods = Object.entries(SYSCALLS).map(([name, spec]) => [name, (...args: never[]) => run(spec, args)]);
  // Object.fromEntries cannot see that the entries cover every key of SYSCALLS.
  return Object.fromEntries(methods) as Record<keyof Sys, Method>;
}

/** A frame of a split write: its encoded arguments and how many data bytes they carry. */
type Piece = { readonly frame: readonly FrameArg[]; readonly carried: number };

function piece(spec: CallSpec, room: number, args: readonly unknown[]): Piece {
  const frame = spec.encode(room, args);
  return { frame, carried: spec.split === undefined ? 0 : carried(frame[spec.split.index]) };
}

/**
 * The arguments of a write's next frame, or undefined when the write is done: the kernel took
 * every byte the frame carried and some are left. An error after the first frame ends the write
 * with the bytes already written, as Linux returns a partial count.
 */
function nextArgs(spec: CallSpec, args: readonly unknown[], sent: Piece, ret: number): readonly unknown[] | undefined {
  if (spec.split === undefined || ret !== sent.carried || ret === 0) return undefined;
  return spec.split.rest(args, ret);
}

function partial(error: unknown, total: number): number {
  if (error instanceof SyscallError && !(error instanceof KernelDiedError) && !(error instanceof ChannelClosedError))
    return total;
  throw error;
}

/** Blocking syscalls on the `sync` slot, for a process worker. */
export function syncSys(client: SyncInvoker): Sys {
  const room = dataRoom(client.channel.slots.sync);
  return bind((spec, args) => {
    let sent = piece(spec, room, args);
    const first = client.invoke(spec.nr, sent.frame, spec.decode);
    let rest = nextArgs(spec, args, sent, first as number);
    let total = first as number;
    while (rest !== undefined) {
      sent = piece(spec, room, rest);
      let ret: number;
      try {
        ret = client.invoke(spec.nr, sent.frame, spec.decode) as number;
      } catch (error) {
        return partial(error, total);
      }
      total += ret;
      rest = nextArgs(spec, rest, sent, ret);
    }
    return spec.split === undefined ? first : total;
  }) as Sys;
}

function asyncRun(client: AsyncInvoker | ParkInvoker, room: number) {
  return async (spec: CallSpec, args: readonly unknown[]): Promise<unknown> => {
    let sent = piece(spec, room, args);
    const first = await client.invoke(spec.nr, sent.frame, spec.decode);
    let rest = nextArgs(spec, args, sent, first as number);
    let total = first as number;
    while (rest !== undefined) {
      sent = piece(spec, room, rest);
      let ret: number;
      try {
        ret = (await client.invoke(spec.nr, sent.frame, spec.decode)) as number;
      } catch (error) {
        return partial(error, total);
      }
      total += ret;
      rest = nextArgs(spec, rest, sent, ret);
    }
    return spec.split === undefined ? first : total;
  };
}

/** Syscalls from the main thread on the `sync` slot, one at a time in call order. */
export function asyncSys(client: AsyncInvoker): AsyncSys {
  return bind(asyncRun(client, dataRoom(client.channel.slots.sync))) as AsyncSys;
}

/** Syscalls on the `park` slot, for `epoll_pwait` or `ppoll` held open on the event loop. */
export function parkSys(client: ParkInvoker): AsyncSys {
  return bind(asyncRun(client, dataRoom(client.channel.slots.park))) as AsyncSys;
}
