/**
 * The memory `PACKET_RX_RING` has the frames of an `AF_PACKET` socket put in. They wait in the
 * kernel, which cannot write to the memory of a program; its runner brings them there around
 * every call that waits for descriptors, which is how a program learns that there are more.
 */
import { output } from "../../../protocol/src/kernel-channel/frame.ts";
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import type { ElfHost } from "./host.ts";
import { PAGE } from "./space.ts";

const S_IFSOCK = 0o14;
/** What `nuriteo_packet_work` writes: 64-bit numbers. */
const WORK = { addr: 0, block: 8, frame: 16, frames: 24, next: 32, version: 40, place: 48, bytes: 56 } as const;
/** What `nuriteo_packet_take` has before a frame: a `sockaddr_ll`, and three numbers. */
const TAKEN = { address: 20, length: 20, seconds: 24, nanos: 28, data: 32 } as const;
/** `struct tpacket_hdr` and `struct tpacket2_hdr`, either with the address after it. */
const V1 = { status: 0, length: 8, kept: 12, mac: 16, network: 18, seconds: 20, fraction: 24 } as const;
const V2 = { status: 0, length: 4, kept: 8, mac: 12, network: 14, seconds: 16, fraction: 20 } as const;
const HEADER = 32;
/** Where a frame's packet begins without `PACKET_RESERVE`, and the header of the link before it. */
const NETWORK = 80;
const LINK = 14;
const ARPHRD_NONE = 0xfffe;
const STATUS = { kernel: 0, user: 1 } as const;

type Ring = {
  readonly addr: number;
  readonly block: number;
  readonly frame: number;
  readonly frames: number;
  readonly next: number;
  readonly version: number;
  readonly reserve: number;
  readonly cooked: boolean;
};

function ringAfter(host: ElfHost, after: number): Ring {
  return host.process.raw.invoke(NR.nuriteo_packet_work, [after, output(WORK.bytes)], ({ outputs: [bytes] }) => {
    if (bytes === undefined) throw new SyscallError(NR.nuriteo_packet_work, ERRNO.EFAULT);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const word = (at: number): number => Number(view.getBigUint64(at, true));
    const place = word(WORK.place);
    return {
      addr: word(WORK.addr),
      block: word(WORK.block),
      frame: word(WORK.frame),
      frames: word(WORK.frames),
      next: word(WORK.next),
      version: word(WORK.version),
      reserve: Math.floor(place / 2),
      cooked: place % 2 === 1
    };
  });
}

/** Where a frame is: blocks have as many as fit, and maybe a rest. */
function slotAt({ addr, block, frame }: Ring, index: number): number {
  const each = Math.floor(block / frame);
  return addr + Math.floor(index / each) * block + (index % each) * frame;
}

/** Brings what waits in the kernel to every such memory of the process, as far as there is room. */
export function bringFrames(host: ElfHost): void {
  if (!host.space.packets) return;
  for (let after = 0; ;) {
    const ring = ringAfter(host, after);
    if (ring.addr === 0) return;
    fill(host, ring);
    after = ring.addr;
  }
}

function fill(host: ElfHost, ring: Ring): void {
  const { words } = host.machine;
  for (let next = ring.next; ; next = (next + 1) % ring.frames) {
    const status = (index: number): number => Atomics.load(words, slotAt(ring, index) / 4);
    const unread = status((next + ring.frames - 1) % ring.frames) !== STATUS.kernel;
    // All of them are the program's: the kernel keeps the rest, and only learns that.
    const full = status(next) !== STATUS.kernel;
    const room = full ? 0 : TAKEN.data + Math.max(0, ring.frame - NETWORK - ring.reserve + LINK);
    const taken = host.sys.nuriteo_packet_take(ring.addr, next, full || unread ? 1 : 0, room);
    if (taken.byteLength < TAKEN.data) return;
    put(host, ring, slotAt(ring, next), taken);
  }
}

function put(host: ElfHost, ring: Ring, slot: number, taken: Uint8Array): void {
  const about = new DataView(taken.buffer, taken.byteOffset, taken.byteLength);
  const network = NETWORK + ring.reserve;
  const headed = !ring.cooked && about.getUint16(8, true) !== ARPHRD_NONE;
  const mac = headed ? network - LINK : network;
  const data = taken.subarray(TAKEN.data, TAKEN.data + Math.max(0, ring.frame - mac));
  const bytes = host.held(slot, ring.frame);
  const fields = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = ring.version === 0 ? V1 : V2;
  const nanos = about.getUint32(TAKEN.nanos, true);
  bytes.fill(0, 4, HEADER);
  fields.setUint32(at.length, about.getUint32(TAKEN.length, true), true);
  fields.setUint32(at.kept, data.byteLength, true);
  fields.setUint16(at.mac, mac, true);
  fields.setUint16(at.network, network, true);
  fields.setUint32(at.seconds, about.getUint32(TAKEN.seconds, true), true);
  fields.setUint32(at.fraction, ring.version === 0 ? Math.floor(nanos / 1000) : nanos, true);
  bytes.set(taken.subarray(0, TAKEN.address), HEADER);
  bytes.set(data, mac);
  // The last, which makes it the program's.
  Atomics.store(host.machine.words, slot / 4, STATUS.user);
}

/** `mmap` of a socket: the memory for its frames. Undefined when `fd` is none. */
export function mapFrames(host: ElfHost, fd: number, length: number, prot: number): number | undefined {
  if (host.sys.fstat(fd).st_mode >>> 12 !== S_IFSOCK) return undefined;
  const size = Math.ceil(length / PAGE) * PAGE;
  const at = host.space.map(size);
  if (at === undefined) return -ERRNO.ENOMEM;
  try {
    host.sys.nuriteo_packet_map(fd, at, length);
  } catch (error) {
    host.space.unmap(at, size);
    if (!(error instanceof SyscallError) || error.constructor !== SyscallError) throw error;
    return -error.errno;
  }
  host.space.protect(at, size, prot);
  host.space.packets = true;
  return at;
}
