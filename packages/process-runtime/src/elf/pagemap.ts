/**
 * `PAGEMAP_SCAN` of `/proc/<pid>/pagemap`: the pages of a range that are, or are not, in memory,
 * of a file or written since they were protected, and protects those again in the same call. What
 * was written is known where a userfaultfd has the range without being told of each write
 * (`UFFD_FEATURE_WP_ASYNC`, elf/userfault.ts): a protected page loses its guard at the first.
 */
import { ERRNO } from "../../../protocol/src/syscall-abi.ts";
import { presence } from "./host.ts";
import type { ElfHost } from "./host.ts";
import { PAGE, pageUp } from "./page.ts";
import { GUARD, KIND, RIGHT } from "./rights.ts";
import { findsWrites, isOwnPagemap, settle } from "./userfault.ts";
import { inWindow, WINDOW, WINDOW_SIZE } from "./window.ts";

export const PAGEMAP_SCAN = 0xc060_6610;

/** `struct pm_scan_arg`, in words of eight bytes. */
const ARG = {
  size: 0,
  flags: 1,
  start: 2,
  end: 3,
  walkEnd: 4,
  vector: 5,
  vectorLength: 6,
  most: 7,
  inverted: 8,
  all: 9,
  any: 10,
  told: 11,
  words: 12
} as const;
/** `struct page_region`. */
const REGION = 24;
const FLAG = { protect: 1n, check: 2n, every: 3n } as const;
/** `PAGE_IS_*`, of which the last is `PAGE_IS_SOFT_DIRTY`. */
const IS = { protectable: 1n, written: 2n, file: 4n, present: 8n, every: 255n } as const;

type Region = { start: number; end: number; readonly is: bigint };

/** What is mapped from `start` to `end`, in the process's own memory and in what processes share. */
function mappings(host: ElfHost, start: number, end: number): (readonly [number, number])[] {
  const own = host.space.mapped.map(([from, to]) => [from, to] as const);
  const far = host.window.kinds
    .filter(([, , kind]) => (kind & KIND.held) !== 0)
    .map(([from, to]) => [WINDOW + from, WINDOW + to] as const);
  return [...own, ...far]
    .map(([from, to]) => [Math.max(from, start), Math.min(to, end)] as const)
    .filter(([from, to]) => from < to);
}

export function scanPages(host: ElfHost, fd: number, at: number): number {
  const own = isOwnPagemap(host, fd);
  if (own < 0) return own;
  const fields = host.fields(at, ARG.words * 8, RIGHT.write);
  const word = (index: number): bigint => fields.getBigUint64(index * 8, true);
  const flags = word(ARG.flags);
  const [inverted, all, any, told] = [word(ARG.inverted), word(ARG.all), word(ARG.any), word(ARG.told)];
  if (word(ARG.size) !== BigInt(ARG.words * 8) || (flags & ~FLAG.every) !== 0n) return -ERRNO.EINVAL;
  if (((inverted | all | any | told) & ~IS.every) !== 0n) return -ERRNO.EINVAL;
  const [start, end] = [Number(word(ARG.start)), pageUp(Number(word(ARG.end)))];
  if (start % PAGE !== 0) return -ERRNO.EINVAL;
  if (start > end || end > WINDOW + WINDOW_SIZE) return -ERRNO.EFAULT;
  const room = Number(word(ARG.vectorLength));
  const vector = word(ARG.vector) === 0n ? 0 : host.address(word(ARG.vector));
  if (vector === 0 && room > 0) return -ERRNO.EINVAL;
  const most = word(ARG.most) === 0n ? Infinity : Number(word(ARG.most));
  const protects = (flags & FLAG.protect) !== 0n;

  const wanted = (is: bigint): boolean => {
    const has = is ^ inverted;
    return (has & all) === all && (any === 0n || (has & any) !== 0n);
  };
  const regions: Region[] = [];
  let found = 0;
  /** Takes note of a page, or returns false when there is no more room. */
  const tell = (page: number, is: bigint): boolean => {
    if (vector === 0) return true;
    const last = regions.at(-1);
    const joins = last !== undefined && last.end === page && last.is === (is & told);
    if (found >= most || (!joins && regions.length >= room)) return false;
    if (joins) last.end = page + PAGE;
    else regions.push({ start: page, end: page + PAGE, is: is & told });
    found += 1;
    return true;
  };

  let stopped = end;
  for (const [from, to] of mappings(host, start, end)) {
    const finds = findsWrites(host, from, to - from);
    if (!finds && (flags & FLAG.check) !== 0n) return -ERRNO.EPERM;
    if (!finds && protects) continue;
    const [table, memory] = inWindow(from)
      ? [host.machine.windowRights, host.window]
      : [host.machine.rights, host.space];
    const first = (inWindow(from) ? from - WINDOW : from) / PAGE;
    const guards = table.guardRuns(first, first + (to - from) / PAGE);
    if (protects) {
      // First, so that no write is between what is told of a page and its guard.
      memory.guard(from, to - from, GUARD.protected, true);
      settle(host);
    }
    const held = presence(host, from, to);
    for (const [low, high, guard] of guards) {
      for (let index = low; index < high; index += 1) {
        const page = from + (index - first) * PAGE;
        const there = (guard & GUARD.absent) === 0 ? held(page) : undefined;
        const clean = (guard & GUARD.protected) !== 0;
        const is =
          (finds ? IS.protectable : 0n) |
          (there === undefined ? 0n : IS.present | (clean ? 0n : IS.written)) |
          (there === "file" || (there !== undefined && inWindow(page)) ? IS.file : 0n);
        const matches = stopped === end && wanted(is);
        if (matches && !tell(page, is)) stopped = page;
        if (protects && !clean && (!matches || stopped !== end)) memory.guard(page, PAGE, GUARD.protected, false);
      }
    }
    if (stopped !== end) break;
  }
  const out = host.fields(at, ARG.words * 8, RIGHT.write);
  out.setBigUint64(ARG.walkEnd * 8, BigInt(stopped), true);
  for (const [index, { start: low, end: high, is }] of regions.entries()) {
    const region = host.fields(vector + index * REGION, REGION, RIGHT.write);
    for (const [place, value] of [BigInt(low), BigInt(high), is].entries()) region.setBigUint64(place * 8, value, true);
  }
  return regions.length;
}
