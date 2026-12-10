import { ERRNO, SYSCALL_FLAGS } from "../../../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../../../protocol/src/sys/index.ts";
import { bin, binBytes, utf8 } from "./bytes.ts";
import { Killed } from "../../runner.ts";
import { errnoOf } from "./errors.ts";

const { at: AT, open: O, signal: SIG } = SYSCALL_FLAGS;
const BUFFER = 65_536;
export const READ_SIZE = 65_536;

/** Writes all of `bytes`; a reader that left (EPIPE with SIGPIPE ignored) ends the writer as SIGPIPE would. */
export function writeAll(sys: Sys, fd: number, bytes: Uint8Array): void {
  let rest = bytes;
  while (rest.byteLength > 0) {
    try {
      rest = rest.subarray(sys.write(fd, rest));
    } catch (error) {
      if (errnoOf(error) === ERRNO.EPIPE) throw new Killed(SIG.SIGPIPE);
      throw error;
    }
  }
}

/** A buffered writer to one descriptor. `line` mode flushes at each newline, as stdio does on a terminal. */
export class Output {
  readonly #sys: Sys;
  readonly fd: number;
  readonly #buffer = new Uint8Array(BUFFER);
  #used = 0;
  line = false;

  constructor(sys: Sys, fd: number) {
    this.#sys = sys;
    this.fd = fd;
  }

  bytes(data: Uint8Array): void {
    if (data.byteLength >= BUFFER) {
      this.flush();
      writeAll(this.#sys, this.fd, data);
      return;
    }
    if (this.#used + data.byteLength > BUFFER) this.flush();
    this.#buffer.set(data, this.#used);
    this.#used += data.byteLength;
    if (this.line && data.includes(10)) this.flush();
  }

  /** A byte string: one char per byte. */
  bin(data: string): void {
    if (data.length >= BUFFER) {
      this.bytes(binBytes(data));
      return;
    }
    if (this.#used + data.length > BUFFER) this.flush();
    const buffer = this.#buffer;
    let used = this.#used;
    for (let at = 0; at < data.length; at += 1) buffer[used++] = data.charCodeAt(at);
    this.#used = used;
    if (this.line && data.includes("\n")) this.flush();
  }

  /** Text, written as UTF-8. */
  text(data: string): void {
    for (let at = 0; at < data.length; at += 1) {
      if (data.charCodeAt(at) > 0x7f) {
        this.bytes(utf8(data));
        return;
      }
    }
    this.bin(data);
  }

  flush(): void {
    if (this.#used === 0) return;
    const pending = this.#buffer.slice(0, this.#used);
    this.#used = 0;
    writeAll(this.#sys, this.fd, pending);
  }
}

/** Reads `fd` to EOF. */
export function readAll(sys: Sys, fd: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let chunk = sys.read(fd, READ_SIZE); chunk.byteLength > 0; chunk = sys.read(fd, READ_SIZE)) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  const joined = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return joined;
}

/** The chunks of `fd` as they arrive; a pipe or terminal yields what is there without waiting for more. */
export function* chunks(sys: Sys, fd: number): Generator<Uint8Array> {
  for (let chunk = sys.read(fd, READ_SIZE); chunk.byteLength > 0; chunk = sys.read(fd, READ_SIZE)) yield chunk;
}

/**
 * Lines of `fd` as byte strings, each with its terminator unless it is a final unterminated line.
 * `delimiter` is the byte that ends a line (`\n`, or NUL for `-z`).
 */
export function* lines(sys: Sys, fd: number, delimiter = "\n"): Generator<string> {
  let pending = "";
  for (const chunk of chunks(sys, fd)) {
    let text = pending + bin(chunk);
    let at = text.indexOf(delimiter);
    let start = 0;
    while (at !== -1) {
      yield text.slice(start, at + 1);
      start = at + 1;
      at = text.indexOf(delimiter, start);
    }
    pending = text.slice(start);
    text = "";
  }
  if (pending !== "") yield pending;
}

/** Opens an operand for reading: `-` is standard input (returned as fd 0, not to be closed). */
export function openInput(sys: Sys, path: string): number {
  if (path === "-") return 0;
  return sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
}

export function closeInput(sys: Sys, fd: number): void {
  if (fd !== 0) sys.close(fd);
}

/** Whether `fd` is a terminal: TCGETS succeeds only on one. */
export function isatty(sys: Sys, fd: number): boolean {
  try {
    sys.ioctl(fd, "TCGETS");
    return true;
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
    return false;
  }
}
