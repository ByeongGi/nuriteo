/**
 * The file of a core dump. The kernel makes it and says what it knows (syscall/coredump.rs):
 * the registers of the threads, the process, the signal. The memory is here, and the runner of
 * the thread that got the signal writes it while the others wait.
 *
 * What is in the file is what `/proc/<pid>/coredump_filter` asks for, and by default the memory
 * that is the process's own. Of a file that was mapped and not changed there are then only the
 * addresses, and its first page when that has an ELF header; a debugger finds the rest in the
 * file, whose name is in a note. What the program keeps out (`MADV_DONTDUMP`), and the memory
 * shared with other processes (elf/window.ts) whatever the filter, is left out.
 *
 * Pages of zeros are holes. A file in memory (`/tmp`) has no holes though, so of a long run of
 * them, such as the stack a thread never came to, there are only the addresses too: a debugger
 * says that it has no such memory, where Linux's core reads as zeros.
 */
import { input, output } from "../../../protocol/src/kernel-channel/frame.ts";
import { SyscallError } from "../../../protocol/src/kernel-channel/index.ts";
import { ERRNO, SYSCALL_NUMBERS as NR } from "../../../protocol/src/syscall-abi.ts";
import { type ElfHost, type Mapped, piecesOf } from "./host.ts";
import { PAGE, pageUp } from "./space.ts";

const EHDR = 64;
const PHDR = 56;
const MAGIC = 0x464c_457f;
const PT = { load: 1, note: 4 } as const;
/** `NT_FILE`: the files that were mapped, and where. */
const NT_FILE = 0x4649_4c45;
/** `PROT_WRITE`. */
const WRITE = 2;
/** `PF_R | PF_W | PF_X`. */
const ALL = 7;
/** What the kernel puts before its notes: the descriptor of the file, `RLIMIT_CORE` and the filter. */
const HEAD = 24;
/** `MMF_DUMP_*` as bits of `coredump_filter`. */
const FILTER = { own: 1, file: 4, sharedFile: 8, elfHeader: 16 } as const;
/** Zeros in a row from which on they are left out. */
const LONG = 4 << 20;
/** The most bytes of one write. */
const PIECE = 1 << 16;

/** A program header: where memory is, and how much of it is in the file, from where. */
type Segment = {
  readonly start: number;
  readonly size: number;
  readonly held: number;
  readonly offset: number;
  readonly flags: number;
};

/** Writes the core of the process; false when it could not be. */
export function writeCore(host: ElfHost): boolean {
  try {
    const given = fromKernel(host);
    const head = new DataView(given.buffer, given.byteOffset, given.byteLength);
    const fd = Number(head.getBigUint64(0, true));
    try {
      const [limit, filter] = [Number(head.getBigUint64(8, true)), head.getUint32(16, true)];
      write(host, fd, limit, filter, given.subarray(HEAD));
    } finally {
      host.sys.close(fd);
    }
    return true;
  } catch (error) {
    if (error instanceof SyscallError && error.constructor === SyscallError) return false;
    throw error;
  }
}

function fromKernel(host: ElfHost): Uint8Array {
  for (let room = 1 << 16; ; room *= 4) {
    try {
      return host.take(NR.nuriteo_core, [output(room), room]);
    } catch (error) {
      // A process of very many threads.
      if (!(error instanceof SyscallError) || error.errno !== ERRNO.ERANGE || room >= 1 << 24) throw error;
    }
  }
}

function write(host: ElfHost, fd: number, limit: number, filter: number, known: Uint8Array): void {
  const [low, size] = host.scratch ?? [0, 0];
  const end = pageUp(low + size);
  // The runner's own memory among the program's is nobody's business.
  const hidden = host.space.hiddenWithin(0, host.machine.limit);
  const pieces = piecesOf(host, [low, end, ...hidden.flat()])
    .filter(({ start }) => start < low || start >= end)
    .flatMap((piece) => {
      const kept = hidden.some(([from, to]) => piece.start >= from && piece.end <= to);
      return withoutZeros(host, piece, kept ? 0 : heldOf(host, piece, filter));
    });
  const files = fileNote(pieces);
  const notes = EHDR + PHDR * (pieces.length + 1);
  let offset = pageUp(notes + known.byteLength + files.byteLength);
  const segments = pieces.map((piece): Segment => {
    const { held } = piece;
    const segment = { start: piece.start, size: piece.end - piece.start, held, offset, flags: flagsOf(piece) };
    offset += held;
    return segment;
  });

  let left = limit;
  /** Writes `bytes` at `at`, as far as the limit lets it; false at its end. */
  const put = (at: number, bytes: Uint8Array): boolean => {
    const whole = bytes.byteLength <= left;
    const some = bytes.subarray(0, left);
    for (let done = 0; done < some.byteLength;) {
      done += host.invoke(NR.pwrite64, [fd, ...source(some.subarray(done)), at + done]);
    }
    left -= some.byteLength;
    return whole;
  };
  const start = headers(segments, notes, known.byteLength + files.byteLength);
  if (!put(0, start) || !put(notes, known) || !put(notes + known.byteLength, files)) return;
  for (const segment of segments) {
    for (const [from, to] of written(host, segment)) {
      if (!put(segment.offset + from - segment.start, host.bytes.slice(from, to))) return;
    }
  }
  // The last pages may be a hole.
  host.invoke(NR.ftruncate, [fd, offset]);
}

const source = (bytes: Uint8Array): readonly [ReturnType<typeof input>, number] => [input(bytes), bytes.byteLength];

const flagsOf = ({ reserved, file }: Mapped): number => {
  if (reserved) return 0;
  if (file === undefined) return ALL;
  return ((file.prot & 1) << 2) | (file.prot & 2) | ((file.prot & 4) >> 2);
};

/** How many bytes of a mapping are in the core, from its start. */
function heldOf(host: ElfHost, { start, end, reserved, file }: Mapped, filter: number): number {
  const wants = (bit: number): boolean => (filter & bit) !== 0;
  if (reserved) return 0;
  if (file === undefined) return wants(FILTER.own) ? end - start : 0;
  if (file.shared) return wants(FILTER.sharedFile) ? end - start : 0;
  const changed = file.changed || (file.prot & WRITE) !== 0;
  if (wants(FILTER.file) || (changed && wants(FILTER.own))) return end - start;
  const first = wants(FILTER.elfHeader) && file.offset === 0 && start === file.start;
  return first && host.view.getUint32(start, true) === MAGIC ? PAGE : 0;
}

type Piece = Mapped & { readonly held: number };

/** A mapping of which `held` bytes are to be in the core, in pieces where a long run of zeros is not. */
function withoutZeros(host: ElfHost, mapped: Mapped, held: number): readonly Piece[] {
  if (held < LONG) return [{ ...mapped, held }];
  const found: Piece[] = [];
  let from = mapped.start;
  const cut = (to: number, zeros: boolean): void => {
    if (to > from) found.push({ ...mapped, start: from, end: to, held: zeros ? 0 : to - from });
    from = to;
  };
  let at = from;
  while (at < mapped.end) {
    let to = at;
    while (to < mapped.end && isZero(host, to)) to += PAGE;
    if (to - at >= LONG) {
      cut(at, false);
      cut(to, true);
    }
    at = Math.max(to, at + PAGE);
  }
  cut(mapped.end, false);
  return found;
}

function isZero(host: ElfHost, page: number): boolean {
  const { buffer, byteOffset } = host.bytes;
  const words = new Int32Array(buffer, byteOffset + page, PAGE / 4);
  for (let index = 0; index < words.length; index += 1) if (words[index] !== 0) return false;
  return true;
}

/** The ranges of a segment that are not pages of zeros, each no longer than one write. */
function* written(host: ElfHost, { start, held }: Segment): Generator<readonly [number, number]> {
  let from = -1;
  for (let at = start; at < start + held; at += PAGE) {
    const zero = isZero(host, at);
    if (from >= 0 && (zero || at - from === PIECE)) {
      yield [from, at];
      from = -1;
    }
    if (!zero && from < 0) from = at;
  }
  if (from >= 0) yield [from, start + held];
}

function headers(segments: readonly Segment[], notes: number, length: number): Uint8Array {
  const bytes = new Uint8Array(notes);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, MAGIC, true);
  // 64 bits, little-endian, version 1; `ET_CORE`, `EM_RISCV`.
  bytes.set([2, 1, 1], 4);
  view.setUint16(16, 4, true);
  view.setUint16(18, 243, true);
  view.setUint32(20, 1, true);
  view.setBigUint64(32, BigInt(EHDR), true);
  // Compressed instructions, and doubles in the registers of the calling convention.
  view.setUint32(48, 5, true);
  view.setUint16(52, EHDR, true);
  view.setUint16(54, PHDR, true);
  view.setUint16(56, segments.length + 1, true);
  view.setUint32(EHDR, PT.note, true);
  view.setBigUint64(EHDR + 8, BigInt(notes), true);
  view.setBigUint64(EHDR + 32, BigInt(length), true);
  view.setBigUint64(EHDR + 48, 4n, true);
  segments.forEach(({ start, size, held, offset, flags }, index) => {
    const at = EHDR + PHDR * (index + 1);
    view.setUint32(at, PT.load, true);
    view.setUint32(at + 4, flags, true);
    [offset, start, 0, held, size, PAGE].forEach((value, place) => {
      view.setBigUint64(at + 8 + place * 8, BigInt(value), true);
    });
  });
  return bytes;
}

/** The note of the mapped files: how many, the size of a page, their ranges with the offsets in pages, and the paths. */
function fileNote(pieces: readonly Mapped[]): Uint8Array {
  const mapped = pieces.flatMap(({ start, end, file }) =>
    file === undefined ? [] : [{ start, end, page: (file.offset + start - file.start) / PAGE, path: file.path }]
  );
  if (mapped.length === 0) return new Uint8Array(0);
  const paths = mapped.reduce((sum, { path }) => sum + path.byteLength + 1, 0);
  const size = 16 + mapped.length * 24 + paths;
  const bytes = new Uint8Array(20 + size + ((4 - (size % 4)) % 4));
  const view = new DataView(bytes.buffer);
  [5, size, NT_FILE].forEach((word, index) => view.setUint32(index * 4, word, true));
  bytes.set(new TextEncoder().encode("CORE"), 12);
  const words = [mapped.length, PAGE, ...mapped.flatMap(({ start, end, page }) => [start, end, page])];
  words.forEach((word, index) => view.setBigUint64(20 + index * 8, BigInt(word), true));
  let at = 20 + words.length * 8;
  for (const { path } of mapped) {
    bytes.set(path, at);
    at += path.byteLength + 1;
  }
  return bytes;
}
