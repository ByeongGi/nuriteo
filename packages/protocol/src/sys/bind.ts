import type { Decode } from "../kernel-channel/client-slot.ts";
import { FRAME } from "../kernel-channel/frame.ts";
import type { FrameArg } from "../kernel-channel/frame.ts";
import type { Channel, Slot } from "../kernel-channel/layout.ts";
import { SYSCALLS } from "./generated.ts";
import type { Sys } from "./generated.ts";
import type { CallSpec } from "./runtime.ts";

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

/** Blocking syscalls on the `sync` slot, for a process worker. */
export function syncSys(client: SyncInvoker): Sys {
  const room = dataRoom(client.channel.slots.sync);
  return bind((spec, args) => client.invoke(spec.nr, spec.encode(room, args), spec.decode)) as Sys;
}

/** Syscalls from the main thread on the `sync` slot, one at a time in call order. */
export function asyncSys(client: AsyncInvoker): AsyncSys {
  const room = dataRoom(client.channel.slots.sync);
  return bind(async (spec, args) => client.invoke(spec.nr, spec.encode(room, args), spec.decode)) as AsyncSys;
}

/** Syscalls on the `park` slot, for `epoll_pwait` or `ppoll` held open on the event loop. */
export function parkSys(client: ParkInvoker): AsyncSys {
  const room = dataRoom(client.channel.slots.park);
  return bind(async (spec, args) => client.invoke(spec.nr, spec.encode(room, args), spec.decode)) as AsyncSys;
}
