import { ERRNO, SYSCALL_FLAGS } from "../../../../protocol/src/syscall-abi.ts";
import type { Sys } from "../../../../protocol/src/sys/index.ts";
import { bin, binText } from "./bytes.ts";
import { errnoOf } from "./errors.ts";
import { readAll } from "./io.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;

/** Linux `USER_HZ`, the unit of the times in `/proc/<pid>/stat`. */
export const TICKS = 100;

/** What `/proc/<pid>/stat`, `cmdline` and the directory's owner tell about one process. */
export type ProcessInfo = {
  readonly pid: number;
  readonly comm: string;
  readonly state: string;
  readonly ppid: number;
  readonly pgid: number;
  readonly sid: number;
  /** The controlling terminal's device number; 0 for none. */
  readonly tty: number;
  /** The terminal's foreground process group; -1 for none. */
  readonly tpgid: number;
  /** User plus system time, in ticks. */
  readonly ticks: number;
  /** Ticks after boot when the process started. */
  readonly start: number;
  readonly args: readonly string[];
  readonly uid: number;
};

function readText(sys: Sys, path: string): string {
  const fd = sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_CLOEXEC, 0);
  try {
    return bin(readAll(sys, fd));
  } finally {
    sys.close(fd);
  }
}

/** The process `pid`, or undefined when it ended while being read. */
export function readProcess(sys: Sys, pid: number): ProcessInfo | undefined {
  try {
    const stat = readText(sys, `/proc/${pid}/stat`);
    const close = stat.lastIndexOf(")");
    const fields = stat
      .slice(close + 2)
      .trim()
      .split(" ");
    const field = (index: number) => Number(fields[index - 3] ?? 0);
    const cmdline = readText(sys, `/proc/${pid}/cmdline`);
    return {
      pid,
      comm: binText(stat.slice(stat.indexOf("(") + 1, close)),
      state: fields[0] ?? "?",
      ppid: field(4),
      pgid: field(5),
      sid: field(6),
      tty: field(7),
      tpgid: field(8),
      ticks: field(14) + field(15),
      start: field(22),
      args: cmdline === "" ? [] : cmdline.replace(/\0$/, "").split("\0").map(binText),
      uid: sys.newfstatat(AT.AT_FDCWD, `/proc/${pid}`, 0).st_uid
    };
  } catch (error) {
    const errno = errnoOf(error);
    if (errno === ERRNO.ENOENT || errno === ERRNO.ESRCH) return undefined;
    throw error;
  }
}

/** Every process in `/proc`, by pid. */
export function readProcesses(sys: Sys): ProcessInfo[] {
  const dir = sys.openat(AT.AT_FDCWD, "/proc", O.O_RDONLY | O.O_DIRECTORY | O.O_CLOEXEC, 0);
  const pids: number[] = [];
  try {
    for (let entries = sys.getdents64(dir, 65_536); entries.length > 0; entries = sys.getdents64(dir, 65_536)) {
      for (const entry of entries) if (/^\d+$/.test(entry.d_name)) pids.push(Number(entry.d_name));
    }
  } finally {
    sys.close(dir);
  }
  return pids
    .sort((a, b) => a - b)
    .map((pid) => readProcess(sys, pid))
    .filter((info) => info !== undefined);
}

/** The boot time in seconds since the epoch, from `btime` in `/proc/stat`. */
export function bootTime(sys: Sys): number {
  return Number(/^btime (\d+)$/m.exec(readText(sys, "/proc/stat"))?.[1] ?? 0);
}
