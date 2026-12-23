import type { CallResult } from "../kernel-channel/client-slot.ts";
import { msghdrIn, msghdrOut, sliceShared } from "../kernel-channel/frame.ts";
import type { FrameMsghdrIn, FrameMsghdrOut } from "../kernel-channel/frame.ts";
import { SYSCALL_FLAGS } from "../syscall-abi.ts";
import { cbytes, concat, fields, fitBuffers } from "./runtime.ts";

const { socket: SO } = SYSCALL_FLAGS;

/**
 * A socket address. A Unix `path` that starts with NUL names an abstract socket, and the empty
 * path is an unnamed socket. IP addresses are text: dotted quads for `inet`, RFC 5952 for `inet6`.
 */
export type SockAddr =
  | { readonly family: "unix"; readonly path: string }
  | { readonly family: "inet"; readonly address: string; readonly port: number }
  | {
      readonly family: "inet6";
      readonly address: string;
      readonly port: number;
      readonly flowinfo?: number;
      readonly scopeId?: number;
    };

/** One control message of `sendmsg` or `recvmsg`. */
export type ControlMessage =
  | { readonly type: "rights"; readonly fds: readonly number[] }
  | { readonly type: "credentials"; readonly pid: number; readonly uid: number; readonly gid: number }
  | { readonly type: "other"; readonly level: number; readonly kind: number; readonly data: Uint8Array };

/** What `sendmsg` sends. A name is ignored on a connected stream socket, as Linux ignores it. */
export type SendMessage = {
  readonly name?: SockAddr | null;
  readonly iov: readonly Uint8Array[];
  readonly control?: readonly ControlMessage[];
};

/** What `recvmsg` makes room for: buffer lengths, whether to report the sender, and control bytes. */
export type ReceiveRequest = {
  readonly lengths: readonly number[];
  readonly name?: boolean;
  readonly control?: number;
};

export type ReceivedMessage = {
  readonly count: number;
  readonly name: SockAddr | null;
  readonly iov: Uint8Array[];
  readonly control: ControlMessage[];
  /** `msg_flags`: `MSG_TRUNC`, `MSG_CTRUNC`, and the like. */
  readonly flags: number;
};

/** One `struct inotify_event` read from an inotify descriptor. */
export type InotifyEvent = {
  readonly wd: number;
  readonly mask: number;
  readonly cookie: number;
  readonly name: string;
  /** `name` as the kernel stored it, for a name that is not UTF-8. */
  readonly name_bytes: Uint8Array;
};

/** `sizeof(struct sockaddr_storage)`: room for any address the kernel reports. */
export const SOCKADDR_ROOM = 128;
const SUN_PATH = 2;
const SUN_PATH_MAX = 108;
const CMSG_HEADER = 16;
const INOTIFY_HEADER = 16;
const MSGHDR_BYTES = 56;
const IOVEC_BYTES = 16;
const MSGHDR = { name: 0, namelen: 8, control: 32, controllen: 40, flags: 48 } as const;

const utf8 = new TextEncoder();
const text = new TextDecoder();

/** Bytes a control message of `length` data bytes takes, padded as `CMSG_SPACE` pads it. */
export function controlSpace(length: number): number {
  return CMSG_HEADER + align8(length);
}

function align8(length: number): number {
  return (length + 7) & ~7;
}

function parseV4(address: string): number[] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return undefined;
  return parts.map(Number);
}

function parseV6(address: string): number[] | undefined {
  const halves = address.split("::");
  if (halves.length > 2) return undefined;
  const groups = (half: string | undefined): number[] | undefined => {
    if (half === undefined || half === "") return [];
    const words: number[] = [];
    const parts = half.split(":");
    for (const [at, part] of parts.entries()) {
      if (at === parts.length - 1 && part.includes(".")) {
        const v4 = parseV4(part);
        if (v4 === undefined) return undefined;
        words.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
      } else if (/^[0-9a-fA-F]{1,4}$/.test(part)) {
        words.push(Number.parseInt(part, 16));
      } else {
        return undefined;
      }
    }
    return words;
  };
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  if (head === undefined || tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  return [...head, ...Array<number>(Math.max(missing, 0)).fill(0), ...tail];
}

function formatV6(bytes: Uint8Array): string {
  const words = Array.from({ length: 8 }, (_value, at) => ((bytes[at * 2] ?? 0) << 8) | (bytes[at * 2 + 1] ?? 0));
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) {
    return `::ffff:${[...bytes.subarray(12, 16)].join(".")}`;
  }
  let best = { at: -1, length: 1 };
  for (let at = 0; at < 8;) {
    let end = at;
    while (end < 8 && words[end] === 0) end += 1;
    if (end - at > best.length) best = { at, length: end - at };
    at = end === at ? at + 1 : end;
  }
  const hex = words.map((word) => word.toString(16));
  if (best.at < 0) return hex.join(":");
  return `${hex.slice(0, best.at).join(":")}::${hex.slice(best.at + best.length).join(":")}`;
}

function badAddress(addr: SockAddr): never {
  throw new TypeError(`invalid ${addr.family} socket address ${JSON.stringify(addr)}`);
}

function port(addr: SockAddr & { readonly port: number }): number {
  if (!Number.isInteger(addr.port) || addr.port < 0 || addr.port > 0xffff) badAddress(addr);
  return addr.port;
}

/** Lays out `addr` as `sockaddr_un`, `sockaddr_in`, or `sockaddr_in6`, with the length Linux expects. */
export function encodeSockaddr(addr: SockAddr): Uint8Array {
  switch (addr.family) {
    case "unix": {
      const path = utf8.encode(addr.path);
      const abstract = path[0] === 0;
      const length = SUN_PATH + path.byteLength + (abstract || path.byteLength === 0 ? 0 : 1);
      if (length > SUN_PATH + SUN_PATH_MAX) badAddress(addr);
      const bytes = new Uint8Array(length);
      fields(bytes).setUint16(0, SO.AF_UNIX, true);
      bytes.set(path, SUN_PATH);
      return bytes;
    }
    case "inet": {
      const ip = parseV4(addr.address) ?? badAddress(addr);
      const bytes = new Uint8Array(16);
      const view = fields(bytes);
      view.setUint16(0, SO.AF_INET, true);
      view.setUint16(2, port(addr), false);
      bytes.set(ip, 4);
      return bytes;
    }
    case "inet6": {
      const words = parseV6(addr.address) ?? badAddress(addr);
      const bytes = new Uint8Array(28);
      const view = fields(bytes);
      view.setUint16(0, SO.AF_INET6, true);
      view.setUint16(2, port(addr), false);
      view.setUint32(4, addr.flowinfo ?? 0, false);
      words.forEach((word, at) => view.setUint16(8 + at * 2, word, false));
      view.setUint32(24, addr.scopeId ?? 0, true);
      return bytes;
    }
  }
}

/** Reads an address the kernel wrote; `bytes` holds exactly the reported length. */
export function decodeSockaddr(bytes: Uint8Array): SockAddr {
  if (bytes.byteLength < 2) throw new RangeError(`a ${bytes.byteLength}-byte socket address has no family`);
  const view = fields(bytes);
  const family = view.getUint16(0, true);
  if (family === SO.AF_UNIX) {
    const path = bytes.subarray(SUN_PATH);
    const end = path[0] === 0 ? path.byteLength : path.indexOf(0);
    return { family: "unix", path: text.decode(path.slice(0, end < 0 ? path.byteLength : end)) };
  }
  if (family === SO.AF_INET && bytes.byteLength >= 16) {
    return { family: "inet", address: [...bytes.subarray(4, 8)].join("."), port: view.getUint16(2, false) };
  }
  if (family === SO.AF_INET6 && bytes.byteLength >= 28) {
    return {
      family: "inet6",
      address: formatV6(bytes.subarray(8, 24)),
      port: view.getUint16(2, false),
      flowinfo: view.getUint32(4, false),
      scopeId: view.getUint32(24, true)
    };
  }
  throw new RangeError(`socket address family ${family} with ${bytes.byteLength} bytes is not supported`);
}

/** A `socklen_t` the kernel reads as a capacity and rewrites. */
export function socklen(length: number): Uint8Array {
  const bytes = new Uint8Array(4);
  fields(bytes).setUint32(0, length, true);
  return bytes;
}

/** The bytes of a sized output, up to the length the kernel stored in its `socklen_t`, copied. */
export function sizedOut(result: CallResult, index: number): Uint8Array {
  const buffer = result.outputs[index];
  const length = result.outputs[index + 1];
  if (buffer === undefined || length === undefined) throw new Error(`syscall result has no sized output ${index}`);
  return sliceShared(buffer, 0, Math.min(fields(length).getUint32(0, true), buffer.byteLength));
}

/** The address a call reported, or null when it reported none (`recvfrom` on a connected stream). */
export function sockaddrOrNull(result: CallResult, index: number): SockAddr | null {
  const bytes = sizedOut(result, index);
  return bytes.byteLength === 0 ? null : decodeSockaddr(bytes);
}

export function sockaddrOut(result: CallResult, index: number): SockAddr {
  return decodeSockaddr(sizedOut(result, index));
}

/** Lays out control messages as `cmsghdr` records, each padded to eight bytes. */
export function encodeControl(messages: readonly ControlMessage[]): Uint8Array {
  return concat(
    messages.map((message) => {
      let level: number = SO.SOL_SOCKET;
      let kind: number;
      let data: Uint8Array;
      switch (message.type) {
        case "rights":
          kind = SO.SCM_RIGHTS;
          data = new Uint8Array(message.fds.length * 4);
          message.fds.forEach((fd, at) => fields(data).setInt32(at * 4, fd, true));
          break;
        case "credentials":
          kind = SO.SCM_CREDENTIALS;
          data = new Uint8Array(12);
          fields(data).setInt32(0, message.pid, true);
          fields(data).setUint32(4, message.uid, true);
          fields(data).setUint32(8, message.gid, true);
          break;
        case "other":
          ({ level, kind, data } = message);
          break;
      }
      const record = new Uint8Array(controlSpace(data.byteLength));
      const view = fields(record);
      view.setBigUint64(0, BigInt(CMSG_HEADER + data.byteLength), true);
      view.setInt32(8, level, true);
      view.setInt32(12, kind, true);
      record.set(data, CMSG_HEADER);
      return record;
    })
  );
}

/** Reads the `cmsghdr` records in `bytes`, as `CMSG_NXTHDR` walks them. */
export function decodeControl(bytes: Uint8Array): ControlMessage[] {
  const view = fields(bytes);
  const found: ControlMessage[] = [];
  for (let at = 0; at + CMSG_HEADER <= bytes.byteLength;) {
    const length = Number(view.getBigUint64(at, true));
    if (length < CMSG_HEADER || at + length > bytes.byteLength) break;
    const level = view.getInt32(at + 8, true);
    const kind = view.getInt32(at + 12, true);
    const data = bytes.slice(at + CMSG_HEADER, at + length);
    const values = fields(data);
    if (level === SO.SOL_SOCKET && kind === SO.SCM_RIGHTS) {
      found.push({
        type: "rights",
        fds: Array.from({ length: data.byteLength >> 2 }, (_value, index) => values.getInt32(index * 4, true))
      });
    } else if (level === SO.SOL_SOCKET && kind === SO.SCM_CREDENTIALS && data.byteLength >= 12) {
      found.push({
        type: "credentials",
        pid: values.getInt32(0, true),
        uid: values.getUint32(4, true),
        gid: values.getUint32(8, true)
      });
    } else {
      found.push({ type: "other", level, kind, data });
    }
    at += align8(length);
  }
  return found;
}

/** The `msghdr` frame argument for `sendmsg`, its buffers cut to the `room` left after the fixed parts. */
export function messageIn(message: SendMessage, room: number): FrameMsghdrIn {
  const name = message.name === undefined || message.name === null ? null : encodeSockaddr(message.name);
  const control = encodeControl(message.control ?? []);
  const fixed = MSGHDR_BYTES + (name?.byteLength ?? 0) + control.byteLength + message.iov.length * IOVEC_BYTES;
  return msghdrIn(name, fitBuffers(message.iov, room - fixed), control);
}

/** What is left of `message` after the kernel took `sent` bytes, or undefined when it took all. */
export function advanceMessage(message: SendMessage, sent: number): SendMessage | undefined {
  const iov = advanceBuffers(message.iov, sent);
  return iov === undefined ? undefined : { name: message.name ?? null, iov };
}

/** The buffers after the first `sent` bytes, or undefined when none are left. */
export function advanceBuffers(buffers: readonly Uint8Array[], sent: number): Uint8Array[] | undefined {
  let skip = sent;
  const rest: Uint8Array[] = [];
  for (const buffer of buffers) {
    if (skip >= buffer.byteLength) {
      skip -= buffer.byteLength;
      continue;
    }
    rest.push(buffer.subarray(skip));
    skip = 0;
  }
  return rest.length === 0 ? undefined : rest;
}

/** The `msghdr` frame argument for `recvmsg`, its buffers cut to the `room` left after the fixed parts. */
export function messageOut(request: ReceiveRequest, room: number): FrameMsghdrOut {
  const name = request.name === false ? 0 : SOCKADDR_ROOM;
  const control = request.control ?? 0;
  const fixed = MSGHDR_BYTES + name + control + request.lengths.length * IOVEC_BYTES;
  let left = Math.max(room - fixed, 0);
  const lengths = request.lengths.map((length) => {
    const kept = Math.min(length, left);
    left -= Math.max(kept, 0);
    return kept;
  });
  return msghdrOut(name, lengths, control);
}

/** Reads a `recvmsg` reply from its outputs: the header, then the name, buffers, and control it points at. */
export function receivedMessage(result: CallResult, index: number): ReceivedMessage {
  const [header, ...rest] = result.outputs.slice(index);
  if (header === undefined) throw new Error("recvmsg result has no msghdr");
  const view = fields(header);
  const hasName = view.getBigInt64(MSGHDR.name, true) !== 0n;
  const hasControl = view.getBigInt64(MSGHDR.control, true) !== 0n;
  const nameBuffer = hasName ? rest.shift() : undefined;
  const controlBuffer = hasControl ? rest.pop() : undefined;
  const namelen = view.getUint32(MSGHDR.namelen, true);
  const controllen = Number(view.getBigUint64(MSGHDR.controllen, true));
  let left = result.value;
  const iov = rest.map((buffer) => {
    const kept = sliceShared(buffer, 0, Math.min(buffer.byteLength, left));
    left -= kept.byteLength;
    return kept;
  });
  const name =
    nameBuffer === undefined || namelen === 0
      ? null
      : decodeSockaddr(sliceShared(nameBuffer, 0, Math.min(namelen, nameBuffer.byteLength)));
  const control =
    controlBuffer === undefined
      ? []
      : decodeControl(sliceShared(controlBuffer, 0, Math.min(controllen, controlBuffer.byteLength)));
  return { count: result.value, name, iov, control, flags: view.getInt32(MSGHDR.flags, true) };
}

/** Splits what `read` returned from an inotify descriptor into events. */
export function inotifyEvents(bytes: Uint8Array): InotifyEvent[] {
  const view = fields(bytes);
  const events: InotifyEvent[] = [];
  for (let at = 0; at + INOTIFY_HEADER <= bytes.byteLength;) {
    const length = view.getUint32(at + 12, true);
    const end = at + INOTIFY_HEADER + length;
    if (end > bytes.byteLength)
      throw new RangeError(`inotify event at ${at} runs past the ${bytes.byteLength}-byte buffer`);
    const name = cbytes(bytes.slice(at + INOTIFY_HEADER, end));
    events.push({
      wd: view.getInt32(at, true),
      mask: view.getUint32(at + 4, true),
      cookie: view.getUint32(at + 8, true),
      name: text.decode(name),
      name_bytes: name
    });
    at = end;
  }
  return events;
}

/** Bytes for an `int` option of `setsockopt`. */
export function intOption(value: number | boolean): Uint8Array {
  const bytes = new Uint8Array(4);
  fields(bytes).setInt32(0, typeof value === "boolean" ? Number(value) : value, true);
  return bytes;
}

/** Reads an `int` option `getsockopt` returned. */
export function readIntOption(bytes: Uint8Array): number {
  if (bytes.byteLength < 4) throw new RangeError(`an int option needs 4 bytes, got ${bytes.byteLength}`);
  return fields(bytes).getInt32(0, true);
}
