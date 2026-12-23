import { text } from "./lib/bytes.ts";
import { quote } from "./lib/errors.ts";
import { openInput, readAll } from "./lib/io.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const MASK_BYTES = 128;

function bits(mask: Uint8Array): number {
  let count = 0;
  for (let byte of mask) {
    for (; byte !== 0; byte &= byte - 1) count += 1;
  }
  return count;
}

/** Processors installed: the `processor` lines of `/proc/cpuinfo`. */
function installed(run: Run): number {
  const fd = openInput(run.sys, "/proc/cpuinfo");
  try {
    return text(readAll(run.sys, fd))
      .split("\n")
      .filter((line) => /^processor\s*:/.test(line)).length;
  } finally {
    run.sys.close(fd);
  }
}

/** A positive count from an OpenMP variable (its first comma-separated value), as GNU nproc honors them. */
function openmp(value: string | undefined): number | undefined {
  const first = value?.split(",")[0]?.trim();
  return first !== undefined && /^\d+$/.test(first) && Number(first) > 0 ? Number(first) : undefined;
}

export default utility({
  name: "nproc",
  usage: "[OPTION]...",
  summary:
    "Print the number of processing units available to the current process (its CPU affinity), which may be less than the number installed. OMP_NUM_THREADS and OMP_THREAD_LIMIT apply as in GNU nproc.",
  options: [
    { key: "all", long: "all", help: "print the number of installed processors" },
    { key: "ignore", long: "ignore", arg: "required", value: "N", help: "if possible, exclude N processing units" }
  ],
  main(run) {
    const [extra] = run.operands;
    if (extra !== undefined) run.usage(`extra operand ${quote(extra)}`);
    const ignoreText = run.options.value("ignore");
    if (ignoreText !== undefined && !/^\d+$/.test(ignoreText)) run.fail(`invalid number: ${quote(ignoreText)}`);
    const ignore = Number(ignoreText ?? 0);
    let count: number;
    if (run.options.has("all")) count = installed(run);
    else {
      count = openmp(run.env["OMP_NUM_THREADS"]) ?? bits(run.sys.sched_getaffinity(0, MASK_BYTES));
      const limit = openmp(run.env["OMP_THREAD_LIMIT"]);
      if (limit !== undefined) count = Math.min(count, limit);
    }
    run.out.text(`${Math.max(1, count - ignore)}\n`);
    return 0;
  }
});
