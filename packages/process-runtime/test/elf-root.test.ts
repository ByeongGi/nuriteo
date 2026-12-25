/**
 * A distribution's root file system at `/`: packages of Alpine Linux for riscv64, as Alpine
 * built them, unpacked by root where they belong (`/bin`, `/lib`, `/usr`), and then used by
 * a user with no path given to anything.
 *
 * - The dynamic linker is at `/lib/ld-musl-riscv64.so.1`, where every program names it.
 * - busybox makes its own links as root, and its shell runs a pipeline of its tools.
 * - gcc compiles and links a C program, finding `cc1`, `as`, `ld`, the headers, `crt1.o` and
 *   libc by itself; make runs it from a Makefile; the result runs.
 *
 * Needs `pnpm build:elf-fixtures`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";

import { ERRNO, SYSCALL_FLAGS } from "../../protocol/src/syscall-abi.ts";
import { requireElfFixtures } from "../../../tests/fixtures/elf/build.ts";
import { alpineRoot, GCC_ROOT, type RootEntry } from "../../../tooling/elf/toolchain.ts";
import { compileEmulator } from "../../browser-host/src/kernel/cpu-emulator.ts";
import { asRoot, bootMachine, drain, shutdown, spawn, wait, type Machine } from "./harness.ts";

const { at: AT, open: O } = SYSCALL_FLAGS;
const encoder = new TextEncoder();
const ENV = ["PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/home/user", "TMPDIR=/tmp"];

/** What gcc does not need to compile C: the link-time optimizer, plugin headers, and manual pages. */
const LEFT_OUT = /(^|\/)(lto1|lto-dump)$|\/plugin\/|^usr\/share\//u;

const HELLO = `#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

struct point { double x, y; };

static int by_x(const void *a, const void *b) {
  const struct point *p = a, *q = b;
  return (p->x > q->x) - (p->x < q->x);
}

int main(int argc, char **argv) {
  struct point points[4] = {{3, 4}, {1, 1}, {2, 0}, {0, 2}};
  qsort(points, 4, sizeof points[0], by_x);
  double total = 0;
  for (int index = 0; index < 4; index += 1) total += hypot(points[index].x, points[index].y);
  char *copy = strdup(argc > 1 ? argv[1] : "nobody");
  printf("hello %s, %.3f from %s\\n", copy, total, __VERSION__);
  free(copy);
  return 0;
}
`;

const MAKEFILE = `CFLAGS = -O2 -Wall
hello: hello.o
\t$(CC) -o $@ $^ -lm
clean:
\trm -f hello hello.o
`;

function errnoOf(error: unknown): number | undefined {
  return (error as { errno?: number }).errno;
}

/** Makes each entry at `/` as the shell, which must be root; what holds a name already gives way to the package's. */
async function install(shell: Machine["shell"], entries: readonly RootEntry[]): Promise<void> {
  const replacing = async (path: string, make: () => Promise<unknown>): Promise<void> => {
    try {
      await make();
    } catch (error) {
      if (errnoOf(error) !== ERRNO.EEXIST) throw error;
      await shell.unlinkat(AT.AT_FDCWD, path, 0);
      await make();
    }
  };
  for (const entry of entries) {
    const path = `/${entry.path}`;
    if (entry.kind === "dir") {
      await shell.mkdirat(AT.AT_FDCWD, path, entry.mode).catch((error: unknown) => {
        if (errnoOf(error) !== ERRNO.EEXIST) throw error;
      });
    } else if (entry.kind === "symlink") {
      await replacing(path, () => shell.symlinkat(entry.target, AT.AT_FDCWD, path));
    } else if (entry.kind === "link") {
      await replacing(path, () => shell.linkat(AT.AT_FDCWD, `/${entry.target}`, AT.AT_FDCWD, path, 0));
    } else {
      const flags = O.O_WRONLY | O.O_CREAT | O.O_EXCL | O.O_CLOEXEC;
      let fd = -1;
      await replacing(path, async () => {
        fd = await shell.openat(AT.AT_FDCWD, path, flags, entry.mode);
      });
      for (let rest = entry.bytes; rest.byteLength > 0;)
        rest = rest.subarray(await shell.write(fd, rest.subarray(0, 1 << 19)));
      await shell.fchmod(fd, entry.mode);
      await shell.close(fd);
    }
  }
}

const fixtures = requireElfFixtures();
const rv64 = await compileEmulator(fs.readFileSync(fixtures.emulator));
// No built-in programs: every program of this machine is the distribution's.
const machine = await bootMachine(undefined, [], { rv64 });

/** Runs `argv` with the root's PATH and returns what it printed; it must exit 0. */
async function run(as: Machine, argv: readonly string[], path: string): Promise<string> {
  const child = await spawn(as, argv, { path, env: ENV });
  const output = await drain(as, child.stdoutFd);
  assert.deepEqual(await wait(as, child.pid), { kind: "exited", code: 0 }, `${argv.join(" ")}\n${output}`);
  return output;
}

try {
  const root = await asRoot(machine);
  const entries = alpineRoot().filter((entry) => !LEFT_OUT.test(entry.path));
  let started = performance.now();
  await install(root.shell, entries);
  const size = entries.reduce((sum, entry) => sum + (entry.kind === "file" ? entry.bytes.byteLength : 0), 0);
  console.log(
    `  ok root unpacked ${entries.length} entries of ${GCC_ROOT.length} Alpine packages at / (${Math.round(size / 1e6)} MB, ${Math.round(performance.now() - started)} ms)`
  );

  // Alpine's busybox takes its own path from its first argument.
  await run(root, ["/bin/busybox", "--install", "-s"], "/bin/busybox");
  const { shell } = machine;
  await shell.chdir("/workspace");
  assert.equal(
    await run(
      machine,
      ["sh", "-c", "id -u; ls /bin | wc -l; echo three two one | tr ' ' '\\n' | sort | head -n 1; readlink /bin/sh"],
      "/bin/sh"
    ),
    "1000\n82\none\n/bin/busybox\n"
  );
  console.log("  ok busybox made its links as root; a user's shell runs a pipeline of them");

  for (const [name, content] of [
    ["hello.c", HELLO],
    ["Makefile", MAKEFILE]
  ] as const) {
    const fd = await shell.openat(AT.AT_FDCWD, name, O.O_WRONLY | O.O_CREAT | O.O_TRUNC | O.O_CLOEXEC, 0o644);
    await shell.write(fd, encoder.encode(content));
    await shell.close(fd);
  }
  started = performance.now();
  const built = await run(machine, ["sh", "-c", "gcc -O1 hello.c -o direct -lm && ./direct gcc"], "/bin/sh");
  assert.equal(built, "hello gcc, 10.414 from 13.2.1 20240309\n");
  console.log(
    `  ok gcc compiles, assembles and links a C program, and it runs (${Math.round(performance.now() - started)} ms)`
  );

  started = performance.now();
  assert.equal(
    await run(machine, ["sh", "-c", "make && ./hello make && make && make clean && ls"], "/bin/sh"),
    [
      "cc -O2 -Wall   -c -o hello.o hello.c",
      "cc -o hello hello.o -lm",
      "hello make, 10.414 from 13.2.1 20240309",
      "make: 'hello' is up to date.",
      "rm -f hello hello.o",
      "Makefile",
      "direct",
      "hello.c",
      ""
    ].join("\n")
  );
  console.log(
    `  ok make builds it from a Makefile, knows when it is up to date, and cleans (${Math.round(performance.now() - started)} ms)`
  );
} finally {
  await shutdown(machine);
}
console.log("a distribution's root file system at /: busybox, gcc and make of Alpine Linux as packaged");
