import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import type { Stat } from "../../../protocol/src/sys/index.ts";
import { bin } from "./lib/bytes.ts";
import { readDir } from "./lib/dir.ts";
import { errnoText, errnoOf, strerror } from "./lib/errors.ts";
import { closeInput, openInput, readAll } from "./lib/io.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT, mode: MODE } = SYSCALL_FLAGS;

/** A file read for comparison: its lines (each with its newline, except a last unterminated one). */
type Text = {
  readonly name: string;
  readonly label: string;
  readonly lines: readonly string[];
  readonly binary: boolean;
  readonly data: string;
  readonly stat: Stat | undefined;
};

/** A change: lines [a0, a1) of the first file replaced by [b0, b1) of the second. */
type Hunk = { readonly a0: number; readonly a1: number; readonly b0: number; readonly b1: number };

type Options = {
  readonly unified: number | undefined;
  readonly brief: boolean;
  readonly identical: boolean;
  readonly recursive: boolean;
  readonly newFile: boolean;
  readonly text: boolean;
  readonly labels: readonly string[];
  readonly key: (line: string) => string;
  readonly ignoreBlank: boolean;
  /** The options as given, for the `diff -r ...` line before each file pair in a directory. */
  readonly switches: string;
};

/**
 * Myers' O(ND) difference algorithm in linear space (Myers 1986, section 4b): find a point on the
 * middle snake of the shortest edit script by searching from both ends, then solve each side.
 * Diagonals are scanned from high to low and ties prefer a deletion, and lines that occur nowhere
 * in the other file are set aside first; with `shift` below this reproduces where GNU diff places
 * changes among equal-cost scripts (290 of 300 random small pairs identical in a measurement).
 */
function compare(aAll: Int32Array, bAll: Int32Array): { readonly deleted: Uint8Array; readonly inserted: Uint8Array } {
  const deleted = new Uint8Array(aAll.length);
  const inserted = new Uint8Array(bAll.length);
  const inA = new Set(aAll);
  const inB = new Set(bAll);
  const aMap: number[] = [];
  const bMap: number[] = [];
  aAll.forEach((id, index) => (inB.has(id) ? aMap.push(index) : (deleted[index] = 1)));
  bAll.forEach((id, index) => (inA.has(id) ? bMap.push(index) : (inserted[index] = 1)));
  const a = Int32Array.from(aMap, (index) => aAll[index] as number);
  const b = Int32Array.from(bMap, (index) => bAll[index] as number);
  const offset = b.length + 1;
  const forward = new Int32Array(a.length + b.length + 3);
  const backward = new Int32Array(a.length + b.length + 3);

  /** A point where the forward and backward searches over a[xoff,xlim) and b[yoff,ylim) meet. */
  const split = (xoff: number, xlim: number, yoff: number, ylim: number): [number, number] => {
    const dmin = xoff - ylim;
    const dmax = xlim - yoff;
    const fmid = xoff - yoff;
    const bmid = xlim - ylim;
    let fmin = fmid;
    let fmax = fmid;
    let bmin = bmid;
    let bmax = bmid;
    const odd = ((fmid - bmid) & 1) !== 0;
    forward[offset + fmid] = xoff;
    backward[offset + bmid] = xlim;
    for (;;) {
      if (fmin > dmin) forward[offset + --fmin - 1] = -1;
      else fmin += 1;
      if (fmax < dmax) forward[offset + ++fmax + 1] = -1;
      else fmax -= 1;
      for (let d = fmax; d >= fmin; d -= 2) {
        const low = forward[offset + d - 1] as number;
        const high = forward[offset + d + 1] as number;
        let x = low >= high ? low + 1 : high;
        let y = x - d;
        while (x < xlim && y < ylim && a[x] === b[y]) {
          x += 1;
          y += 1;
        }
        forward[offset + d] = x;
        if (odd && bmin <= d && d <= bmax && (backward[offset + d] as number) <= x) return [x, y];
      }
      if (bmin > dmin) backward[offset + --bmin - 1] = 0x7fffffff;
      else bmin += 1;
      if (bmax < dmax) backward[offset + ++bmax + 1] = 0x7fffffff;
      else bmax -= 1;
      for (let d = bmax; d >= bmin; d -= 2) {
        const low = backward[offset + d - 1] as number;
        const high = backward[offset + d + 1] as number;
        let x = low < high ? low : high - 1;
        let y = x - d;
        while (x > xoff && y > yoff && a[x - 1] === b[y - 1]) {
          x -= 1;
          y -= 1;
        }
        backward[offset + d] = x;
        if (!odd && fmin <= d && d <= fmax && x <= (forward[offset + d] as number)) return [x, y];
      }
    }
  };

  const solve = (xoff: number, xlim: number, yoff: number, ylim: number): void => {
    while (xoff < xlim && yoff < ylim && a[xoff] === b[yoff]) {
      xoff += 1;
      yoff += 1;
    }
    while (xlim > xoff && ylim > yoff && a[xlim - 1] === b[ylim - 1]) {
      xlim -= 1;
      ylim -= 1;
    }
    if (xoff === xlim) {
      for (let j = yoff; j < ylim; j += 1) inserted[bMap[j] as number] = 1;
      return;
    }
    if (yoff === ylim) {
      for (let i = xoff; i < xlim; i += 1) deleted[aMap[i] as number] = 1;
      return;
    }
    const [x, y] = split(xoff, xlim, yoff, ylim);
    solve(xoff, x, yoff, y);
    solve(x, xlim, y, ylim);
  };
  solve(0, a.length, 0, b.length);
  return { deleted, inserted };
}

/**
 * Moves each run of changed lines where GNU diff shows it: up as far as it slides (merging with
 * runs it meets), then down, and back to the lowest of those places where the other file has a
 * change at the same point, so that the two read as one `c` hunk.
 */
function shift(ids: Int32Array, changed: Uint8Array, other: Uint8Array): void {
  const unchangedOther: number[] = [];
  other.forEach((flag, index) => {
    if (flag === 0) unchangedOther.push(index);
  });
  /** Whether the other file has a change right before the line that pairs with the `k`th unchanged line here. */
  const corresponds = (k: number) => {
    const at = k < unchangedOther.length ? (unchangedOther[k] as number) : other.length;
    return at > 0 && other[at - 1] === 1;
  };
  const n = ids.length;
  let k = 0;
  for (let i = 0; i < n;) {
    if (changed[i] !== 1) {
      i += 1;
      k += 1;
      continue;
    }
    let start = i;
    let end = i;
    while (end < n && changed[end] === 1) end += 1;
    let length: number;
    let best = -1;
    do {
      length = end - start;
      while (start > 0 && changed[start - 1] !== 1 && ids[start - 1] === ids[end - 1]) {
        changed[--start] = 1;
        changed[--end] = 0;
        k -= 1;
        while (start > 0 && changed[start - 1] === 1) start -= 1;
      }
      best = corresponds(k) ? end : -1;
      while (end < n && ids[start] === ids[end]) {
        changed[start++] = 0;
        changed[end++] = 1;
        k += 1;
        while (end < n && changed[end] === 1) end += 1;
        if (corresponds(k)) best = end;
      }
    } while (length !== end - start);
    while (best !== -1 && end > best) {
      changed[--start] = 1;
      changed[--end] = 0;
      k -= 1;
    }
    i = end;
  }
}

function hunks(deleted: Uint8Array, inserted: Uint8Array): Hunk[] {
  const found: Hunk[] = [];
  let i = 0;
  let j = 0;
  while (i < deleted.length || j < inserted.length) {
    if (i < deleted.length && j < inserted.length && deleted[i] !== 1 && inserted[j] !== 1) {
      i += 1;
      j += 1;
      continue;
    }
    const a0 = i;
    const b0 = j;
    while (i < deleted.length && deleted[i] === 1) i += 1;
    while (j < inserted.length && inserted[j] === 1) j += 1;
    if (a0 === i && b0 === j) {
      i += 1;
      j += 1;
      continue;
    }
    found.push({ a0, a1: i, b0, b1: j });
  }
  return found;
}

const NO_NEWLINE = "\\ No newline at end of file\n";

function emitLine(prefix: string, line: string): string {
  return line.endsWith("\n") ? `${prefix}${line}` : `${prefix}${line}\n${NO_NEWLINE}`;
}

function range(start: number, end: number): string {
  return end - start === 1 ? `${start + 1}` : `${start + 1},${end}`;
}

function normal(a: Text, b: Text, found: readonly Hunk[]): string {
  let out = "";
  for (const hunk of found) {
    const kind = hunk.a0 === hunk.a1 ? "a" : hunk.b0 === hunk.b1 ? "d" : "c";
    const left = kind === "a" ? `${hunk.a0}` : range(hunk.a0, hunk.a1);
    const right = kind === "d" ? `${hunk.b0}` : range(hunk.b0, hunk.b1);
    out += `${left}${kind}${right}\n`;
    for (let i = hunk.a0; i < hunk.a1; i += 1) out += emitLine("< ", a.lines[i] as string);
    if (kind === "c") out += "---\n";
    for (let j = hunk.b0; j < hunk.b1; j += 1) out += emitLine("> ", b.lines[j] as string);
  }
  return out;
}

function unifiedRange(start: number, length: number): string {
  if (length === 1) return `${start + 1}`;
  if (length === 0) return `${start},0`;
  return `${start + 1},${length}`;
}

function unified(a: Text, b: Text, found: readonly Hunk[], context: number): string {
  let out = `--- ${a.label}\n+++ ${b.label}\n`;
  for (let at = 0; at < found.length;) {
    let last = at;
    while (last + 1 < found.length && (found[last + 1] as Hunk).a0 - (found[last] as Hunk).a1 <= 2 * context) last += 1;
    const first = found[at] as Hunk;
    const final = found[last] as Hunk;
    const aStart = Math.max(0, first.a0 - context);
    const bStart = Math.max(0, first.b0 - context);
    const aEnd = Math.min(a.lines.length, final.a1 + context);
    const bEnd = Math.min(b.lines.length, final.b1 + context);
    out += `@@ -${unifiedRange(aStart, aEnd - aStart)} +${unifiedRange(bStart, bEnd - bStart)} @@\n`;
    let i = aStart;
    for (let index = at; index <= last; index += 1) {
      const hunk = found[index] as Hunk;
      for (; i < hunk.a0; i += 1) out += emitLine(" ", a.lines[i] as string);
      for (let k = hunk.a0; k < hunk.a1; k += 1) out += emitLine("-", a.lines[k] as string);
      for (let k = hunk.b0; k < hunk.b1; k += 1) out += emitLine("+", b.lines[k] as string);
      i = hunk.a1;
    }
    for (; i < aEnd; i += 1) out += emitLine(" ", a.lines[i] as string);
    at = last + 1;
  }
  return out;
}

function splitLines(data: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let at = data.indexOf("\n"); at !== -1; at = data.indexOf("\n", start)) {
    lines.push(data.slice(start, at + 1));
    start = at + 1;
  }
  if (start < data.length) lines.push(data.slice(start));
  return lines;
}

function timestamp(stat: Stat | undefined): string {
  const now = Date.now();
  const seconds = stat?.st_mtime ?? Math.floor(now / 1000);
  const nanos = stat?.st_mtime_nsec ?? (now % 1000) * 1e6;
  const date = new Date(seconds * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${String(nanos).padStart(9, "0")} +0000`;
}

/** The status of comparing two regular files (or stdin): 0 same, 1 different. */
function diffFiles(run: Run, options: Options, a: Text, b: Text, header: string | undefined): number {
  if (a.data === b.data) {
    if (options.identical) run.out.bin(`Files ${a.name} and ${b.name} are identical\n`);
    return 0;
  }
  if ((a.binary || b.binary) && !options.text) {
    run.out.bin(`${header ?? ""}Binary files ${a.name} and ${b.name} differ\n`);
    return 1;
  }
  const ids = new Map<string, number>();
  const intern = (lines: readonly string[]) =>
    Int32Array.from(lines, (line) => {
      const key = options.key(line);
      let id = ids.get(key);
      if (id === undefined) {
        id = ids.size;
        ids.set(key, id);
      }
      return id;
    });
  const aIds = intern(a.lines);
  const bIds = intern(b.lines);
  const { deleted, inserted } = compare(aIds, bIds);
  shift(aIds, deleted, inserted);
  shift(bIds, inserted, deleted);
  let found = hunks(deleted, inserted);
  if (options.ignoreBlank) {
    const blank = (line: string) => options.key(line).replace(/\n$/, "") === "";
    found = found.filter(
      (hunk) => !(a.lines.slice(hunk.a0, hunk.a1).every(blank) && b.lines.slice(hunk.b0, hunk.b1).every(blank))
    );
  }
  if (found.length === 0) {
    if (options.identical) run.out.bin(`Files ${a.name} and ${b.name} are identical\n`);
    return 0;
  }
  if (options.brief) {
    run.out.bin(`Files ${a.name} and ${b.name} differ\n`);
    return 1;
  }
  run.out.bin(header ?? "");
  run.out.bin(options.unified === undefined ? normal(a, b, found) : unified(a, b, found, options.unified));
  return 1;
}

function statOf(run: Run, path: string): Stat | { readonly errno: number } {
  try {
    return run.sys.newfstatat(AT.AT_FDCWD, path, 0);
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === undefined) throw error;
    return { errno };
  }
}

function isDir(stat: Stat): boolean {
  return (stat.st_mode & MODE.S_IFMT) === MODE.S_IFDIR;
}

export default utility({
  name: "diff",
  usage: "[OPTION]... FILES",
  summary:
    "Compare FILES line by line, with Myers' O(ND) algorithm in linear space. FILES are 'FILE1 FILE2', 'DIR1 DIR2', 'DIR FILE' or 'FILE DIR'. Exit 0 if inputs are the same, 1 if different, 2 if trouble. Times print in UTC.",
  usageStatus: 2,
  usageHint: "diff: Try 'diff --help' for more information.\n",
  options: [
    { key: "q", short: "q", long: "brief", help: "report only when files differ" },
    { key: "s", short: "s", long: "report-identical-files", help: "report when two files are the same" },
    { key: "u", short: "u", help: "output 3 lines of unified context" },
    {
      key: "U",
      short: "U",
      long: "unified",
      arg: "required",
      value: "NUM",
      help: "output NUM (default 3) lines of unified context"
    },
    {
      key: "label",
      long: "label",
      arg: "required",
      value: "LABEL",
      help: "use LABEL instead of file name and timestamp (can be repeated)"
    },
    { key: "r", short: "r", long: "recursive", help: "recursively compare any subdirectories found" },
    { key: "N", short: "N", long: "new-file", help: "treat absent files as empty" },
    { key: "i", short: "i", long: "ignore-case", help: "ignore case differences in file contents (ASCII)" },
    { key: "b", short: "b", long: "ignore-space-change", help: "ignore changes in the amount of white space" },
    { key: "w", short: "w", long: "ignore-all-space", help: "ignore all white space" },
    { key: "B", short: "B", long: "ignore-blank-lines", help: "ignore changes where lines are all blank" },
    { key: "a", short: "a", long: "text", help: "treat all files as text" }
  ],
  main(run) {
    const { options: given, operands } = run;
    if (operands.length < 2) return run.usage(`missing operand after '${operands.at(-1) ?? "diff"}'`);
    if (operands.length > 2) return run.usage(`extra operand '${operands[2] as string}'`);
    const contextKey = given.last("u", "U");
    let unifiedContext: number | undefined;
    if (contextKey === "u") unifiedContext = 3;
    else if (contextKey === "U") {
      const value = given.value("U") ?? "";
      if (!/^\d+$/.test(value)) return run.usage(`invalid context length '${value}'`);
      unifiedContext = Number(value);
    }
    const icase = given.has("i");
    const allSpace = given.has("w");
    const spaceChange = given.has("b");
    const key = (line: string) => {
      let text = line;
      if (icase) text = text.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) | 32));
      if (allSpace) {
        const newline = text.endsWith("\n");
        text = text.replace(/[ \t\v\f\r\n]+/g, "") + (newline ? "\n" : "");
      } else if (spaceChange) {
        const newline = text.endsWith("\n");
        text =
          text
            .replace(/\n$/, "")
            .replace(/[ \t\v\f\r]+$/, "")
            .replace(/[ \t\v\f\r]+/g, " ") + (newline ? "\n" : "");
      }
      return text;
    };
    const args = run.context.argv.slice(1);
    const switches = args
      .filter(
        (arg, index) => arg.startsWith("-") && arg !== "-" && !(index >= args.length - 2 && operands.includes(arg))
      )
      .join(" ");
    const options: Options = {
      unified: unifiedContext,
      brief: given.has("q"),
      identical: given.has("s"),
      recursive: given.has("r"),
      newFile: given.has("N"),
      text: given.has("a"),
      labels: given.values("label"),
      key,
      ignoreBlank: given.has("B"),
      switches
    };

    const load = (path: string, label: string | undefined, absent: boolean): Text | undefined => {
      let data = "";
      let stat: Stat | undefined;
      if (!absent) {
        let fd: number;
        try {
          fd = openInput(run.sys, path);
        } catch (error) {
          run.error(`${path}: ${strerror(error)}`, 2);
          return undefined;
        }
        try {
          stat = path === "-" ? undefined : run.sys.fstat(fd);
          data = bin(readAll(run.sys, fd));
        } catch (error) {
          run.error(`${path}: ${strerror(error)}`, 2);
          return undefined;
        } finally {
          closeInput(run.sys, fd);
        }
      }
      const head = data.slice(0, 65_536);
      return {
        name: path,
        label: label ?? `${path}\t${timestamp(absent ? ({ st_mtime: 0, st_mtime_nsec: 0 } as Stat) : stat)}`,
        lines: splitLines(data),
        binary: head.includes("\0"),
        data,
        stat
      };
    };

    /** Compares two paths, recursing into directories with -r; the worst status seen. */
    const comparePaths = (left: string, right: string, top: boolean, header = !top): number => {
      const leftStat = left === "-" ? run.sys.fstat(0) : statOf(run, left);
      const rightStat = right === "-" ? run.sys.fstat(0) : statOf(run, right);
      const leftMissing = !("st_mode" in leftStat);
      const rightMissing = !("st_mode" in rightStat);
      if ((leftMissing || rightMissing) && !(options.newFile && !(leftMissing && rightMissing))) {
        const [missing, stat] = leftMissing ? [left, leftStat] : [right, rightStat];
        run.error(`${missing}: ${"errno" in stat ? errnoText(stat.errno) : ""}`, 2);
        return 2;
      }
      if (
        !leftMissing &&
        !rightMissing &&
        (leftStat as Stat).st_dev === (rightStat as Stat).st_dev &&
        (leftStat as Stat).st_ino === (rightStat as Stat).st_ino
      ) {
        if (options.identical) run.out.bin(`Files ${left} and ${right} are identical\n`);
        return 0;
      }
      if (!leftMissing && !rightMissing && left !== "-" && right !== "-") {
        const leftDir = isDir(leftStat as Stat);
        const rightDir = isDir(rightStat as Stat);
        if (leftDir && rightDir) return compareDirs(left, right);
        if (leftDir !== rightDir && top) {
          return leftDir
            ? comparePaths(`${left.replace(/\/+$/, "")}/${baseName(right)}`, right, false, false)
            : comparePaths(left, `${right.replace(/\/+$/, "")}/${baseName(left)}`, false, false);
        }
        if (leftDir !== rightDir) {
          run.out.bin(
            `File ${leftDir ? left : right} is a directory while file ${leftDir ? right : left} is a regular file\n`
          );
          return 1;
        }
      }
      const a = load(left, options.labels[0], leftMissing);
      const b = load(right, options.labels[1], rightMissing);
      if (a === undefined || b === undefined) return 2;
      return diffFiles(
        run,
        options,
        a,
        b,
        header ? `diff ${options.switches} ${left} ${right}\n`.replace("diff  ", "diff ") : undefined
      );
    };

    const compareDirs = (left: string, right: string): number => {
      let leftNames: string[];
      let rightNames: string[];
      try {
        leftNames = readDir(run.sys, left).map((entry) => entry.name);
        rightNames = readDir(run.sys, right).map((entry) => entry.name);
      } catch (error) {
        run.error(`${left}: ${strerror(error)}`, 2);
        return 2;
      }
      const names = [...new Set([...leftNames, ...rightNames])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
      let status = 0;
      for (const name of names) {
        const leftPath = `${left.replace(/\/+$/, "")}/${name}`;
        const rightPath = `${right.replace(/\/+$/, "")}/${name}`;
        const inLeft = leftNames.includes(name);
        const inRight = rightNames.includes(name);
        if (!inLeft || !inRight) {
          const present = inLeft ? leftPath : rightPath;
          const presentStat = statOf(run, present);
          if (options.newFile && "st_mode" in presentStat && !isDir(presentStat)) {
            status = Math.max(status, comparePaths(leftPath, rightPath, false));
            continue;
          }
          run.out.bin(`Only in ${inLeft ? left : right}: ${name}\n`);
          status = Math.max(status, 1);
          continue;
        }
        const leftStat = statOf(run, leftPath);
        const rightStat = statOf(run, rightPath);
        if ("st_mode" in leftStat && "st_mode" in rightStat && isDir(leftStat) && isDir(rightStat)) {
          if (options.recursive) status = Math.max(status, compareDirs(leftPath, rightPath));
          else run.out.bin(`Common subdirectories: ${leftPath} and ${rightPath}\n`);
          continue;
        }
        status = Math.max(status, comparePaths(leftPath, rightPath, false));
      }
      return status;
    };

    return comparePaths(operands[0] as string, operands[1] as string, true);
  }
});

function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}
