import type { Statfs } from "../../../protocol/src/sys/index.ts";
import { SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { quotef, strerror } from "./lib/errors.ts";
import { canonicalize, humanSize, isDir, joinPath, readDir, tryStat } from "./lib/fs.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { magic: MAGIC } = SYSCALL_FLAGS;

const TYPES: Readonly<Record<number, string>> = {
  [MAGIC.TMPFS_MAGIC]: "tmpfs",
  [MAGIC.PROC_SUPER_MAGIC]: "proc",
  [MAGIC.PIPEFS_MAGIC]: "pipefs",
  [MAGIC.SOCKFS_MAGIC]: "sockfs",
  [MAGIC.ANON_INODE_FS_MAGIC]: "anon_inodefs",
  0x1cd1: "devpts",
  0x62656572: "sysfs",
  0xef53: "ext4"
};

/** The directory `path` is mounted on: the highest ancestor still on the same device. */
function mountPoint(run: Run, path: string): string {
  const here = run.sys.getcwd(4096);
  let current = canonicalize(run.sys, path, "all", here);
  const device = tryStat(run.sys, current, true)?.st_dev;
  while (current !== "/") {
    const parent = current.slice(0, current.lastIndexOf("/")) || "/";
    if (tryStat(run.sys, parent, true)?.st_dev !== device) break;
    current = parent;
  }
  return current;
}

/** Every mount point the kernel shows: `/`, and directories under `/` or one level below whose device differs from their parent's. */
function mountPoints(run: Run): string[] {
  const found = ["/"];
  const scan = (dir: string, depth: number) => {
    const parent = tryStat(run.sys, dir, true);
    let names: string[] = [];
    try {
      names = readDir(run.sys, dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const path = joinPath(dir, name);
      const stat = tryStat(run.sys, path, false);
      if (stat === undefined || !isDir(stat)) continue;
      if (stat.st_dev !== parent?.st_dev) found.push(path);
      if (depth > 0) scan(path, depth - 1);
    }
  };
  scan("/", 1);
  return found;
}

type Row = readonly string[];

export default utility({
  name: "df",
  usage: "[OPTION]... [FILE]...",
  summary:
    "Show information about the file system on which each FILE resides, or all file systems with storage by default. Mount points are found by device changes, as the kernel has no mount table.",
  options: [
    { key: "h", short: "h", long: "human-readable", help: "print sizes in powers of 1024 (e.g., 1023M)" },
    { key: "k", short: "k", help: "like --block-size=1K" },
    { key: "P", short: "P", long: "portability", help: "use the POSIX output format" },
    { key: "T", short: "T", long: "print-type", help: "print file system type" }
  ],
  main(run) {
    const { options, sys } = run;
    const human = options.last("h", "k") === "h";
    const posix = options.has("P");
    const typed = options.has("T");
    const targets: string[] = [];
    if (run.operands.length === 0) targets.push(...mountPoints(run));
    for (const operand of run.operands) {
      try {
        targets.push(mountPoint(run, operand));
      } catch (error) {
        run.error(`${quotef(operand)}: ${strerror(error)}`);
      }
    }
    const header: Row = [
      "Filesystem",
      ...(typed ? ["Type"] : []),
      human ? "Size" : posix ? "1024-blocks" : "1K-blocks",
      "Used",
      human ? "Avail" : "Available",
      posix ? "Capacity" : "Use%",
      "Mounted on"
    ];
    const rows: Row[] = [];
    for (const target of targets) {
      let fs: Statfs;
      try {
        fs = sys.statfs(target);
      } catch (error) {
        run.error(`${quotef(target)}: ${strerror(error)}`);
        continue;
      }
      if (run.operands.length === 0 && fs.f_blocks === 0n) continue;
      const unit = fs.f_frsize || fs.f_bsize;
      const total = Number(fs.f_blocks) * unit;
      const used = (Number(fs.f_blocks) - Number(fs.f_bfree)) * unit;
      const avail = Number(fs.f_bavail) * unit;
      const size = (bytes: number) => (human ? humanSize(bytes) : String(Math.ceil(bytes / 1024)));
      const percent = used + avail === 0 ? "-" : `${Math.ceil((used * 100) / (used + avail))}%`;
      const type = TYPES[fs.f_type] ?? "unknown";
      rows.push([type, ...(typed ? [type] : []), size(total), size(used), size(avail), percent, target]);
    }
    if (rows.length === 0 && run.status !== 0) return 1;
    const all = [header, ...rows];
    const widths = header.map((_, column) => Math.max(...all.map((row) => (row[column] as string).length)));
    const last = header.length - 1;
    const leftAligned = (column: number) => column === 0 || (typed && column === 1);
    for (const row of all) {
      const cells = row.map((cell, column) => {
        if (column === last) return cell;
        const width = Math.max(widths[column] as number, column === 0 ? 14 : 0);
        return leftAligned(column) ? cell.padEnd(width) : cell.padStart(width);
      });
      run.out.text(`${cells.join(" ")}\n`);
    }
    return 0;
  }
});
