import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { strerror } from "./lib/errors.ts";
import { closeInput, openInput, READ_SIZE } from "./lib/io.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { mode: MODE } = SYSCALL_FLAGS;

/** One operand read in chunks: where it is, how many bytes and newlines have gone by. */
class Stream {
  readonly name: string;
  readonly fd: number;
  readonly run: Run;
  buffer: Uint8Array = new Uint8Array(0);
  at = 0;
  done = false;

  constructor(run: Run, name: string, fd: number) {
    this.run = run;
    this.name = name;
    this.fd = fd;
  }

  /** Whether bytes are available at `at`, reading the next chunk if needed. */
  fill(): boolean {
    if (this.at < this.buffer.length) return true;
    if (this.done) return false;
    this.buffer = this.run.sys.read(this.fd, READ_SIZE);
    this.at = 0;
    if (this.buffer.length === 0) this.done = true;
    return !this.done;
  }

  skip(count: number): void {
    let left = count;
    while (left > 0 && this.fill()) {
      const step = Math.min(left, this.buffer.length - this.at);
      this.at += step;
      left -= step;
    }
  }
}

/** A byte as `cmp -b` shows it: `^X` for controls, `M-` for the high half. */
function shown(byte: number): string {
  if (byte >= 128) return `M-${shown(byte - 128)}`;
  if (byte < 32) return `^${String.fromCharCode(byte + 64)}`;
  if (byte === 127) return "^?";
  return String.fromCharCode(byte);
}

const octal = (byte: number) => byte.toString(8).padStart(3);

/** A byte count with GNU's suffixes (`1K`, `1kB`, `0x10`), or undefined if it is not one. */
function byteCount(text: string): number | undefined {
  const found = /^(0x[0-9a-fA-F]+|0[0-7]*|[1-9]\d*)([kKMGTPEZY]?(iB|B)?|[bcw])?$/.exec(text);
  if (found === null) return undefined;
  const value =
    found[1]?.startsWith("0x") === true
      ? parseInt(found[1].slice(2), 16)
      : found[1]?.startsWith("0") === true
        ? parseInt(found[1], 8)
        : Number(found[1]);
  const suffix = found[2] ?? "";
  if (suffix === "b") return value * 512;
  if (suffix === "c") return value;
  if (suffix === "w") return value * 2;
  if (suffix === "") return value;
  const power = "kMGTPEZY".indexOf(suffix[0] === "K" ? "k" : (suffix[0] as string)) + 1;
  const base = suffix.endsWith("B") && !suffix.endsWith("iB") ? 1000 : 1024;
  return value * base ** power;
}

export default utility({
  name: "cmp",
  usage: "[OPTION]... FILE1 [FILE2 [SKIP1 [SKIP2]]]",
  summary:
    "Compare two files byte by byte. The optional SKIP1 and SKIP2 specify the number of bytes to skip at the beginning of each file (zero by default). Exit 0 if inputs are the same, 1 if different, 2 if trouble.",
  usageStatus: 2,
  usageHint: "cmp: Try 'cmp --help' for more information.\n",
  options: [
    { key: "b", short: "b", long: "print-bytes", help: "print differing bytes" },
    {
      key: "i",
      short: "i",
      long: "ignore-initial",
      arg: "required",
      value: "SKIP",
      help: "skip first SKIP bytes of both inputs; SKIP1:SKIP2 skips differently"
    },
    { key: "l", short: "l", long: "verbose", help: "output byte numbers and differing byte values" },
    { key: "n", short: "n", long: "bytes", arg: "required", value: "LIMIT", help: "compare at most LIMIT bytes" },
    { key: "s", short: "s", long: "quiet", help: "suppress all normal output" },
    { key: "s", long: "silent", help: "same as --quiet" }
  ],
  main(run) {
    const { options, operands } = run;
    if (operands.length === 0) return run.usage("missing operand after 'cmp'");
    if (operands.length > 4) return run.usage(`extra operand '${operands[4] as string}'`);
    const skips = [0, 0];
    const ignore = options.value("i");
    if (ignore !== undefined) {
      const [first = "", second = first] = ignore.split(":");
      const a = byteCount(first);
      const b = byteCount(second);
      if (a === undefined || b === undefined) return run.usage(`invalid --ignore-initial value '${ignore}'`);
      skips[0] = a;
      skips[1] = b;
    }
    for (const index of [0, 1]) {
      const operand = operands[index + 2];
      if (operand === undefined) continue;
      const value = byteCount(operand);
      if (value === undefined) return run.usage(`invalid --ignore-initial value '${operand}'`);
      skips[index] = value;
    }
    const limitText = options.value("n");
    const limit = limitText === undefined ? Infinity : byteCount(limitText);
    if (limit === undefined) return run.usage(`invalid --bytes value '${limitText ?? ""}'`);
    const silent = options.has("s");
    const list = options.has("l");
    const printBytes = options.has("b");
    const names = [operands[0] as string, operands[1] ?? "-"];

    const streams: Stream[] = [];
    const sizes: number[] = [];
    try {
      for (const name of names) {
        let fd: number;
        try {
          fd = openInput(run.sys, name);
        } catch (error) {
          if (!silent) run.error(`${name}: ${strerror(error)}`, 2);
          return 2;
        }
        const stat = run.sys.fstat(fd);
        if ((stat.st_mode & MODE.S_IFMT) === MODE.S_IFDIR) {
          if (!silent) run.error(`${name}: Is a directory`, 2);
          return 2;
        }
        streams.push(new Stream(run, name, fd));
        sizes.push(
          (stat.st_mode & MODE.S_IFMT) === MODE.S_IFREG
            ? Math.max(0, stat.st_size - (skips[streams.length - 1] as number))
            : Infinity
        );
      }
      const [a, b] = streams as [Stream, Stream];
      a.skip(skips[0] as number);
      b.skip(skips[1] as number);
      const smaller = Math.min(sizes[0] as number, sizes[1] as number, limit);
      const width = String(Number.isFinite(smaller) ? smaller : Number.MAX_SAFE_INTEGER).length;
      let offset = 0;
      let lines = 1;
      let differed = false;
      let previous = -1;
      while (offset < limit) {
        const hasA = a.fill();
        const hasB = b.fill();
        if (!hasA || !hasB) {
          if (hasA === hasB) break;
          const ended = hasA ? b : a;
          run.out.flush();
          if (!silent) {
            if (offset === 0) run.error(`EOF on ${ended.name} which is empty`);
            else if (list) run.error(`EOF on ${ended.name} after byte ${offset}`);
            else
              run.error(
                `EOF on ${ended.name} after byte ${offset}, ${previous === 10 ? `line ${lines - 1}` : `in line ${lines}`}`
              );
          }
          return 1;
        }
        const run1 = a.buffer;
        const run2 = b.buffer;
        const span = Math.min(run1.length - a.at, run2.length - b.at, limit - offset);
        for (let k = 0; k < span; k += 1) {
          const x = run1[a.at + k] as number;
          const y = run2[b.at + k] as number;
          if (x !== y) {
            const position = offset + k + 1;
            if (silent) return 1;
            if (!list) {
              const detail = printBytes ? ` is ${octal(x)} ${shown(x)} ${octal(y)} ${shown(y)}` : "";
              run.out.bin(
                `${names[0]} ${names[1]} differ: ${printBytes ? "byte" : "char"} ${position}, line ${lines}${detail}\n`
              );
              return 1;
            }
            differed = true;
            run.out.bin(
              printBytes
                ? `${String(position).padStart(width)} ${octal(x)} ${shown(x).padEnd(4)} ${octal(y)} ${shown(y)}\n`
                : `${String(position).padStart(width)} ${octal(x)} ${octal(y)}\n`
            );
          }
          if (x === 10) lines += 1;
          previous = x;
        }
        a.at += span;
        b.at += span;
        offset += span;
      }
      return differed ? 1 : 0;
    } finally {
      for (const stream of streams) closeInput(run.sys, stream.fd);
    }
  }
});
